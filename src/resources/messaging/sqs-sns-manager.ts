import {
  CreateTopicCommand,
  DeleteTopicCommand,
  ListSubscriptionsByTopicCommand,
  ListTopicsCommand,
  PublishCommand,
  type SNSClient,
  SubscribeCommand,
  type Subscription,
  type Topic,
} from '@aws-sdk/client-sns';
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  ListQueuesCommand,
  PurgeQueueCommand,
  SendMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { classifyAwsError, ValidationError } from '../../utils/errors.js';

export interface QueueSummary {
  url: string;
  name: string;
  arn: string;
  messagesAvailable: number;
  messagesInFlight: number;
  isFifo: boolean;
  hasDeadLetterQueue: boolean;
}

export class SqsSnsManager {
  constructor(
    private readonly sqs: SQSClient,
    private readonly sns: SNSClient,
  ) {}

  public async listQueues(): Promise<QueueSummary[]> {
    try {
      const res = await this.sqs.send(new ListQueuesCommand({ MaxResults: 100 }));
      const urls = res.QueueUrls ?? [];
      return await Promise.all(
        urls.map(async (url) => {
          const attrsRes = await this.sqs.send(
            new GetQueueAttributesCommand({
              QueueUrl: url,
              AttributeNames: [
                'QueueArn',
                'ApproximateNumberOfMessages',
                'ApproximateNumberOfMessagesNotVisible',
                'FifoQueue',
                'RedrivePolicy',
              ],
            }),
          );
          const a = attrsRes.Attributes ?? {};
          return {
            url,
            name: url.split('/').pop() ?? url,
            arn: a['QueueArn'] ?? '',
            messagesAvailable: Number(a['ApproximateNumberOfMessages'] ?? 0),
            messagesInFlight: Number(a['ApproximateNumberOfMessagesNotVisible'] ?? 0),
            isFifo: a['FifoQueue'] === 'true',
            hasDeadLetterQueue: Boolean(a['RedrivePolicy']),
          };
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, 'List SQS queues');
    }
  }

  public async createQueue(options: {
    name: string;
    fifo: boolean;
    createDeadLetterQueue: boolean;
    maxReceiveCount?: number;
    visibilityTimeoutSeconds?: number;
  }): Promise<{ queueUrl: string; dlqUrl?: string }> {
    const queueName =
      options.fifo && !options.name.endsWith('.fifo') ? `${options.name}.fifo` : options.name;
    if (options.fifo && !queueName.endsWith('.fifo')) {
      throw new ValidationError('FIFO queue name must end with .fifo');
    }

    try {
      let dlqUrl: string | undefined;
      let redrivePolicy: string | undefined;

      if (options.createDeadLetterQueue) {
        const dlqName = options.fifo
          ? `${queueName.replace(/\.fifo$/, '')}-dlq.fifo`
          : `${queueName}-dlq`;
        const dlqRes = await this.sqs.send(
          new CreateQueueCommand({
            QueueName: dlqName,
            Attributes: options.fifo
              ? { FifoQueue: 'true', ContentBasedDeduplication: 'true' }
              : undefined,
            tags: { ManagedBy: 'aws-infrastructure-manager' },
          }),
        );
        dlqUrl = dlqRes.QueueUrl;
        if (dlqUrl) {
          const dlqAttrs = await this.sqs.send(
            new GetQueueAttributesCommand({ QueueUrl: dlqUrl, AttributeNames: ['QueueArn'] }),
          );
          const dlqArn = dlqAttrs.Attributes?.['QueueArn'];
          if (dlqArn) {
            redrivePolicy = JSON.stringify({
              deadLetterTargetArn: dlqArn,
              maxReceiveCount: options.maxReceiveCount ?? 5,
            });
          }
        }
      }

      const attrs: Record<string, string> = {
        VisibilityTimeout: String(options.visibilityTimeoutSeconds ?? 30),
        SqsManagedSseEnabled: 'true',
      };
      if (options.fifo) {
        attrs['FifoQueue'] = 'true';
        attrs['ContentBasedDeduplication'] = 'true';
      }
      if (redrivePolicy) {
        attrs['RedrivePolicy'] = redrivePolicy;
      }

      const qRes = await this.sqs.send(
        new CreateQueueCommand({
          QueueName: queueName,
          Attributes: attrs,
          tags: { ManagedBy: 'aws-infrastructure-manager' },
        }),
      );
      return { queueUrl: qRes.QueueUrl ?? '', dlqUrl };
    } catch (error) {
      throw classifyAwsError(error, `Create SQS queue ${queueName}`);
    }
  }

  public async sendMessage(
    queueUrl: string,
    body: string,
    messageGroupId?: string,
  ): Promise<string> {
    try {
      const res = await this.sqs.send(
        new SendMessageCommand({
          QueueUrl: queueUrl,
          MessageBody: body,
          MessageGroupId: messageGroupId,
        }),
      );
      return res.MessageId ?? '';
    } catch (error) {
      throw classifyAwsError(error, 'Send SQS message');
    }
  }

  public async purgeQueue(queueUrl: string): Promise<void> {
    try {
      await this.sqs.send(new PurgeQueueCommand({ QueueUrl: queueUrl }));
    } catch (error) {
      throw classifyAwsError(error, `Purge SQS queue ${queueUrl}`);
    }
  }

  public async deleteQueue(queueUrl: string): Promise<void> {
    try {
      await this.sqs.send(new DeleteQueueCommand({ QueueUrl: queueUrl }));
    } catch (error) {
      throw classifyAwsError(error, `Delete SQS queue ${queueUrl}`);
    }
  }

  public async listTopics(): Promise<Topic[]> {
    try {
      const res = await this.sns.send(new ListTopicsCommand({}));
      return res.Topics ?? [];
    } catch (error) {
      throw classifyAwsError(error, 'List SNS topics');
    }
  }

  public async createTopic(name: string): Promise<string> {
    try {
      const res = await this.sns.send(
        new CreateTopicCommand({
          Name: name,
          Tags: [{ Key: 'ManagedBy', Value: 'aws-infrastructure-manager' }],
        }),
      );
      return res.TopicArn ?? '';
    } catch (error) {
      throw classifyAwsError(error, `Create SNS topic ${name}`);
    }
  }

  public async listSubscriptions(topicArn: string): Promise<Subscription[]> {
    try {
      const res = await this.sns.send(new ListSubscriptionsByTopicCommand({ TopicArn: topicArn }));
      return res.Subscriptions ?? [];
    } catch (error) {
      throw classifyAwsError(error, `List SNS subscriptions for ${topicArn}`);
    }
  }

  public async subscribe(options: {
    topicArn: string;
    protocol: 'sqs' | 'email' | 'https' | 'lambda';
    endpoint: string;
  }): Promise<string> {
    try {
      const res = await this.sns.send(
        new SubscribeCommand({
          TopicArn: options.topicArn,
          Protocol: options.protocol,
          Endpoint: options.endpoint,
        }),
      );
      return res.SubscriptionArn ?? 'pending confirmation';
    } catch (error) {
      throw classifyAwsError(error, `Subscribe ${options.protocol} to ${options.topicArn}`);
    }
  }

  public async publish(topicArn: string, subject: string, message: string): Promise<string> {
    try {
      const res = await this.sns.send(
        new PublishCommand({
          TopicArn: topicArn,
          Subject: subject || undefined,
          Message: message,
        }),
      );
      return res.MessageId ?? '';
    } catch (error) {
      throw classifyAwsError(error, `Publish to SNS topic ${topicArn}`);
    }
  }

  public async deleteTopic(topicArn: string): Promise<void> {
    try {
      await this.sns.send(new DeleteTopicCommand({ TopicArn: topicArn }));
    } catch (error) {
      throw classifyAwsError(error, `Delete SNS topic ${topicArn}`);
    }
  }
}
