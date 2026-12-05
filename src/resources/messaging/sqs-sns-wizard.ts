import ora from 'ora';
import type { AppContext } from '../../cli/app.js';
import { showSuccess, showTable } from '../../cli/display.js';
import { promptConfirm, promptSelect, promptText } from '../../cli/prompts.js';
import { SqsSnsManager } from './sqs-sns-manager.js';

export async function runMessagingWizard(ctx: AppContext): Promise<void> {
  const mgr = new SqsSnsManager(ctx.clients.sqs(), ctx.clients.sns());

  while (true) {
    const action = await promptSelect({
      message: 'Amazon SQS & SNS Messaging:',
      options: [
        { value: 'list-sqs', label: 'Discover & List SQS Queues (with Message Counts & DLQ)' },
        { value: 'create-sqs', label: 'Create SQS Queue (Standard / FIFO + optional DLQ)' },
        { value: 'send-sqs', label: 'Send Test Message to SQS Queue' },
        { value: 'purge-sqs', label: 'Purge SQS Queue (DESTRUCTIVE)' },
        { value: 'delete-sqs', label: 'Delete SQS Queue (DESTRUCTIVE)' },
        { value: 'list-sns', label: 'Discover SNS Topics & Subscriptions' },
        { value: 'create-sns', label: 'Create SNS Topic' },
        {
          value: 'subscribe-sns',
          label: 'Subscribe Endpoint (SQS / Email / HTTPS / Lambda) to SNS',
        },
        { value: 'publish-sns', label: 'Publish Test Message to SNS Topic' },
        { value: 'delete-sns', label: 'Delete SNS Topic (DESTRUCTIVE)' },
        { value: 'back', label: 'Back' },
      ],
    });

    if (action === 'back') return;

    if (action === 'list-sqs') {
      const spinner = ora('Fetching SQS queues...').start();
      const queues = await mgr.listQueues();
      spinner.stop();
      showTable(
        'SQS Queues',
        ['Name', 'Type', 'Available', 'In-Flight', 'DLQ'],
        queues.map((q) => [
          q.name,
          q.isFifo ? 'FIFO' : 'Standard',
          q.messagesAvailable,
          q.messagesInFlight,
          q.hasDeadLetterQueue ? 'Yes' : 'No',
        ]),
      );
      continue;
    }

    if (action === 'create-sqs') {
      const name = await promptText({ message: 'Queue name:' });
      const fifo = await promptConfirm('FIFO queue (exact-once ordering)?', false);
      const dlq = await promptConfirm(
        'Create & attach Dead-Letter Queue (DLQ) — recommended?',
        true,
      );
      const res = await ctx.executor.execute({
        operation: 'CreateSqsQueue',
        resourceType: 'sqs',
        resourceId: name,
        fn: () => mgr.createQueue({ name, fifo, createDeadLetterQueue: dlq }),
      });
      showSuccess(`Queue created: ${res.queueUrl}${res.dlqUrl ? ` (DLQ: ${res.dlqUrl})` : ''}`);
      continue;
    }

    if (action === 'send-sqs') {
      const queues = await mgr.listQueues();
      if (queues.length === 0) continue;
      const qUrl = await promptSelect({
        message: 'Select queue:',
        options: queues.map((q) => ({ value: q.url, label: q.name })),
      });
      const q = queues.find((x) => x.url === qUrl)!;
      const body = await promptText({ message: 'Message body:', defaultValue: '{"event":"test"}' });
      const groupId = q.isFifo
        ? await promptText({ message: 'FIFO MessageGroupId:', defaultValue: 'default' })
        : undefined;
      const msgId = await ctx.executor.execute({
        operation: 'SendSqsMessage',
        resourceType: 'sqs',
        resourceId: q.name,
        fn: () => mgr.sendMessage(qUrl, body, groupId),
      });
      showSuccess(`Sent message ID: ${msgId}`);
      continue;
    }

    if (action === 'purge-sqs') {
      const queues = await mgr.listQueues();
      if (queues.length === 0) continue;
      const qUrl = await promptSelect({
        message: 'Select queue to purge:',
        options: queues.map((q) => ({
          value: q.url,
          label: `${q.name} (~${q.messagesAvailable} msgs)`,
        })),
      });
      await ctx.safety.confirmDestructive({
        actionLabel: 'Purge SQS Queue',
        resourceType: 'sqs',
        resourceId: qUrl,
        consequences: ['Deletes ALL messages currently in the SQS queue permanently.'],
      });
      await ctx.executor.execute({
        operation: 'PurgeSqsQueue',
        resourceType: 'sqs',
        resourceId: qUrl,
        fn: () => mgr.purgeQueue(qUrl),
      });
      showSuccess('SQS queue purged.');
      continue;
    }

    if (action === 'delete-sqs') {
      const queues = await mgr.listQueues();
      if (queues.length === 0) continue;
      const qUrl = await promptSelect({
        message: 'Select queue to delete:',
        options: queues.map((q) => ({ value: q.url, label: q.name })),
      });
      await ctx.safety.confirmDestructive({
        actionLabel: 'Delete SQS Queue',
        resourceType: 'sqs',
        resourceId: qUrl,
        consequences: ['Deletes the SQS queue and all queued messages.'],
      });
      await ctx.executor.execute({
        operation: 'DeleteSqsQueue',
        resourceType: 'sqs',
        resourceId: qUrl,
        fn: () => mgr.deleteQueue(qUrl),
      });
      showSuccess('SQS queue deleted.');
      continue;
    }

    if (action === 'list-sns') {
      const topics = await mgr.listTopics();
      showTable(
        'SNS Topics',
        ['Name', 'Topic ARN'],
        topics.map((t) => [t.TopicArn?.split(':').pop(), t.TopicArn]),
      );
      if (topics.length > 0 && (await promptConfirm('Inspect subscriptions for a topic?', false))) {
        const topicArn = await promptSelect({
          message: 'Select SNS Topic:',
          options: topics.map((t) => ({
            value: t.TopicArn ?? '',
            label: t.TopicArn?.split(':').pop() ?? '',
          })),
        });
        const subs = await mgr.listSubscriptions(topicArn);
        showTable(
          'Topic Subscriptions',
          ['Protocol', 'Endpoint', 'Subscription ARN'],
          subs.map((s) => [s.Protocol, s.Endpoint, s.SubscriptionArn]),
        );
      }
      continue;
    }

    if (action === 'create-sns') {
      const name = await promptText({ message: 'SNS Topic name:' });
      const arn = await ctx.executor.execute({
        operation: 'CreateSnsTopic',
        resourceType: 'sns',
        resourceId: name,
        fn: () => mgr.createTopic(name),
      });
      showSuccess(`SNS Topic created: ${arn}`);
      continue;
    }

    if (action === 'subscribe-sns') {
      const topics = await mgr.listTopics();
      if (topics.length === 0) continue;
      const topicArn = await promptSelect({
        message: 'Select SNS Topic:',
        options: topics.map((t) => ({
          value: t.TopicArn ?? '',
          label: t.TopicArn?.split(':').pop() ?? '',
        })),
      });
      const protocol = await promptSelect<'sqs' | 'email' | 'https' | 'lambda'>({
        message: 'Subscription protocol:',
        options: [
          { value: 'sqs', label: 'SQS Queue ARN' },
          { value: 'email', label: 'Email address' },
          { value: 'https', label: 'HTTPS webhook URL' },
          { value: 'lambda', label: 'Lambda Function ARN' },
        ],
      });
      const endpoint = await promptText({ message: 'Target endpoint (ARN, email, or HTTPS URL):' });
      const subArn = await ctx.executor.execute({
        operation: 'SubscribeSnsTopic',
        resourceType: 'sns',
        resourceId: topicArn,
        fn: () => mgr.subscribe({ topicArn, protocol, endpoint }),
      });
      showSuccess(`Subscription created: ${subArn}`);
      continue;
    }

    if (action === 'publish-sns') {
      const topics = await mgr.listTopics();
      if (topics.length === 0) continue;
      const topicArn = await promptSelect({
        message: 'Select SNS Topic:',
        options: topics.map((t) => ({
          value: t.TopicArn ?? '',
          label: t.TopicArn?.split(':').pop() ?? '',
        })),
      });
      const subject = await promptText({
        message: 'Subject (optional):',
        defaultValue: 'Test Notification',
      });
      const message = await promptText({
        message: 'Message body:',
        defaultValue: '{"status":"ok"}',
      });
      const msgId = await ctx.executor.execute({
        operation: 'PublishSnsMessage',
        resourceType: 'sns',
        resourceId: topicArn,
        fn: () => mgr.publish(topicArn, subject, message),
      });
      showSuccess(`Published message ID: ${msgId}`);
      continue;
    }

    if (action === 'delete-sns') {
      const topics = await mgr.listTopics();
      if (topics.length === 0) continue;
      const topicArn = await promptSelect({
        message: 'Select SNS Topic to delete:',
        options: topics.map((t) => ({
          value: t.TopicArn ?? '',
          label: t.TopicArn?.split(':').pop() ?? '',
        })),
      });
      await ctx.safety.confirmDestructive({
        actionLabel: 'Delete SNS Topic',
        resourceType: 'sns',
        resourceId: topicArn,
        consequences: ['Deletes the SNS topic and detaches all subscriptions.'],
      });
      await ctx.executor.execute({
        operation: 'DeleteSnsTopic',
        resourceType: 'sns',
        resourceId: topicArn,
        fn: () => mgr.deleteTopic(topicArn),
      });
      showSuccess('SNS topic deleted.');
    }
  }
}
