import { describe, expect, it, vi } from 'vitest';
import { CloudFrontManager } from '../../src/resources/cloudfront/cloudfront-manager.js';
import { CloudWatchLogsManager } from '../../src/resources/cloudwatch/logs-manager.js';
import { EcsManager } from '../../src/resources/ecs/ecs-manager.js';
import { LambdaManager } from '../../src/resources/lambda/lambda-manager.js';
import { SqsSnsManager } from '../../src/resources/messaging/sqs-sns-manager.js';
import { SecretsAndSsmManager } from '../../src/resources/secrets-ssm/secrets-ssm-manager.js';

describe('Frequently Used AWS Operational Services', () => {
  it('queries CloudWatch Logs and sets retention policies', async () => {
    const mockLogs = {
      send: vi.fn(async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'FilterLogEventsCommand') {
          return {
            events: [{ eventId: 'e1', timestamp: 1700000000000, message: 'ERROR timeout\n' }],
          };
        }
        return {};
      }),
    };
    const mgr = new CloudWatchLogsManager(mockLogs as never);
    const events = await mgr.queryLogs({ logGroupName: '/ecs/api', filterPattern: 'ERROR' });
    expect(events).toHaveLength(1);
    await mgr.setRetention('/ecs/api', 30);
    expect(mockLogs.send).toHaveBeenCalledTimes(2);
  });

  it('manages Secrets Manager and SSM Parameter Store SecureStrings', async () => {
    const mockSecrets = {
      send: vi.fn(async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'CreateSecretCommand') {
          return {
            ARN: 'arn:aws:secretsmanager:ap-south-1:123456789012:secret:app/key',
            Name: 'app/key',
          };
        }
        return {};
      }),
    };
    const mockSsm = {
      send: vi.fn(async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'PutParameterCommand') return { Version: 3 };
        if (cmd.constructor.name === 'GetParameterCommand') {
          return { Parameter: { Value: 'dec-val', Type: 'SecureString' } };
        }
        return {};
      }),
    };

    const mgr = new SecretsAndSsmManager(mockSecrets as never, mockSsm as never);
    const created = await mgr.createSecret({ name: 'app/key', secretString: 'secret' });
    expect(created.arn).toContain('secretsmanager');

    const ver = await mgr.putParameter({
      name: '/prod/api/KEY',
      value: 'abc',
      type: 'SecureString',
    });
    expect(ver).toBe(3);
    const got = await mgr.getParameterValue('/prod/api/KEY', true);
    expect(got.value).toBe('dec-val');
  });

  it('updates Lambda configuration merging existing env vars and decodes invoke tail logs', async () => {
    let updatedEnv: Record<string, string> | undefined;
    const mockLambda = {
      send: vi.fn(
        async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
          if (cmd.constructor.name === 'GetFunctionConfigurationCommand') {
            return { Environment: { Variables: { EXISTING: '1' } } };
          }
          if (cmd.constructor.name === 'UpdateFunctionConfigurationCommand') {
            updatedEnv = (cmd.input['Environment'] as { Variables: Record<string, string> })
              ?.Variables;
            return { FunctionName: 'worker' };
          }
          if (cmd.constructor.name === 'InvokeCommand') {
            return {
              StatusCode: 200,
              Payload: Buffer.from('{"ok":true}'),
              LogResult: Buffer.from('START RequestId').toString('base64'),
            };
          }
          return {};
        },
      ),
    };

    const mgr = new LambdaManager(mockLambda as never);
    await mgr.updateConfiguration({
      functionName: 'worker',
      memorySize: 512,
      environmentVariables: { NEW_VAR: '2' },
    });
    expect(updatedEnv).toEqual({ EXISTING: '1', NEW_VAR: '2' });

    const inv = await mgr.invokeTest('worker', '{"ping":true}');
    expect(inv.payload).toBe('{"ok":true}');
    expect(inv.logTail).toBe('START RequestId');
  });

  it('creates SQS queues with DLQ RedrivePolicy and manages SNS subscriptions', async () => {
    let mainQueueAttrs: Record<string, string> | undefined;
    const mockSqs = {
      send: vi.fn(
        async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
          if (cmd.constructor.name === 'CreateQueueCommand') {
            const name = cmd.input['QueueName'] as string;
            if (!name.includes('dlq')) {
              mainQueueAttrs = cmd.input['Attributes'] as Record<string, string>;
            }
            return { QueueUrl: `https://sqs.ap-south-1.amazonaws.com/123456789012/${name}` };
          }
          if (cmd.constructor.name === 'GetQueueAttributesCommand') {
            return {
              Attributes: { QueueArn: 'arn:aws:sqs:ap-south-1:123456789012:jobs-dlq.fifo' },
            };
          }
          return {};
        },
      ),
    };
    const mockSns = {
      send: vi.fn(async () => ({
        SubscriptionArn: 'arn:aws:sns:ap-south-1:123456789012:alerts:sub1',
      })),
    };

    const mgr = new SqsSnsManager(mockSqs as never, mockSns as never);
    const created = await mgr.createQueue({
      name: 'jobs',
      fifo: true,
      createDeadLetterQueue: true,
    });
    expect(created.queueUrl).toContain('jobs.fifo');
    expect(created.dlqUrl).toContain('jobs-dlq.fifo');
    expect(mainQueueAttrs?.['RedrivePolicy']).toContain('jobs-dlq.fifo');

    const sub = await mgr.subscribe({
      topicArn: 'arn:aws:sns:ap-south-1:123456789012:alerts',
      protocol: 'sqs',
      endpoint: 'arn:aws:sqs:ap-south-1:123456789012:jobs.fifo',
    });
    expect(sub).toContain('sub1');
  });

  it('normalizes CloudFront invalidation paths and inspects stopped ECS tasks', async () => {
    let invalidationPaths: string[] | undefined;
    const mockCf = {
      send: vi.fn(async (cmd: { input: { InvalidationBatch: { Paths: { Items: string[] } } } }) => {
        invalidationPaths = cmd.input.InvalidationBatch.Paths.Items;
        return { Invalidation: { Id: 'INV123', Status: 'InProgress' } };
      }),
    };
    const cfMgr = new CloudFrontManager(mockCf as never);
    const inv = await cfMgr.createInvalidation('E123456', ['index.html', '/assets/*']);
    expect(inv.invalidationId).toBe('INV123');
    expect(invalidationPaths).toEqual(['/index.html', '/assets/*']);

    const mockEcs = {
      send: vi.fn(async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'ListTasksCommand') return { taskArns: ['arn:task/1'] };
        if (cmd.constructor.name === 'DescribeTasksCommand') {
          return {
            tasks: [
              {
                taskArn: 'arn:task/1',
                stopCode: 'EssentialContainerExited',
                stoppedReason: 'OutOfMemoryError',
                containers: [{ exitCode: 137 }],
              },
            ],
          };
        }
        return {};
      }),
    };
    const ecsMgr = new EcsManager(mockEcs as never);
    const stopped = await ecsMgr.listServiceTasks('prod', 'api', 'STOPPED');
    expect(stopped[0]?.stoppedReason).toBe('OutOfMemoryError');
    expect(stopped[0]?.containers?.[0]?.exitCode).toBe(137);
  });
});
