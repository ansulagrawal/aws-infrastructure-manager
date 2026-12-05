import { describe, expect, it, vi } from 'vitest';
import { EcrManager } from '../../src/resources/ecr/ecr-manager.js';
import { EcsManager, validateFargateCpuMemory } from '../../src/resources/ecs/ecs-manager.js';

describe('Phase 7 ECR & ECS Fargate', () => {
  it('validates Fargate CPU and memory combinations strictly', () => {
    expect(() => validateFargateCpuMemory(512, 1024)).not.toThrow();
    expect(() => validateFargateCpuMemory(512, 512)).toThrow(/Invalid Fargate memory/);
    expect(() => validateFargateCpuMemory(333, 1024)).toThrow(/Invalid Fargate CPU/);
  });

  it('registers Fargate task definitions using Secrets Manager references without plaintext secrets', async () => {
    let capturedInput: Record<string, unknown> | undefined;
    const mockEcs = {
      send: vi.fn(
        async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
          if (cmd.constructor.name === 'RegisterTaskDefinitionCommand') {
            capturedInput = cmd.input;
            return {
              taskDefinition: {
                taskDefinitionArn: 'arn:aws:ecs:ap-south-1:123456789012:task-definition/acme-api:1',
              },
            };
          }
          return {};
        },
      ),
    };
    const mockLogs = {
      send: vi.fn(async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'DescribeLogGroupsCommand') return { logGroups: [] };
        return {};
      }),
    };

    const ecsMgr = new EcsManager(mockEcs as never, mockLogs as never);
    const td = await ecsMgr.registerTaskDefinition({
      family: 'acme-api',
      cpu: 512,
      memoryMb: 1024,
      architecture: 'X86_64',
      executionRoleArn: 'arn:aws:iam::123456789012:role/ecsTaskExecutionRole',
      logGroupName: '/ecs/acme-api',
      logRegion: 'ap-south-1',
      containers: [
        {
          name: 'acme-api',
          image: '123456789012.dkr.ecr.ap-south-1.amazonaws.com/acme-api:latest',
          portMappings: [{ containerPort: 3000 }],
          environment: { NODE_ENV: 'production' },
          secrets: {
            DATABASE_URL: 'arn:aws:secretsmanager:ap-south-1:123456789012:secret:prod/db-xyz',
          },
        },
      ],
    });

    expect(td.taskDefinitionArn).toContain('acme-api:1');
    const containers = capturedInput?.['containerDefinitions'] as Array<Record<string, unknown>>;
    expect(containers[0]?.['secrets']).toEqual([
      {
        name: 'DATABASE_URL',
        valueFrom: 'arn:aws:secretsmanager:ap-south-1:123456789012:secret:prod/db-xyz',
      },
    ]);
  });

  it('creates ECR repositories with scanning and lifecycle policies', async () => {
    const commands: string[] = [];
    const mockEcr = {
      send: vi.fn(async (cmd: { constructor: { name: string } }) => {
        commands.push(cmd.constructor.name);
        if (cmd.constructor.name === 'CreateRepositoryCommand') {
          return {
            repository: {
              repositoryName: 'acme-api',
              repositoryUri: '123456789012.dkr.ecr.ap-south-1.amazonaws.com/acme-api',
            },
          };
        }
        return {};
      }),
    };

    const ecrMgr = new EcrManager(mockEcr as never);
    const repo = await ecrMgr.createRepository({
      repositoryName: 'acme-api',
      scanOnPush: true,
      imageTagMutability: 'IMMUTABLE',
      encryptionType: 'AES256',
      keepLastTaggedCount: 20,
    });

    expect(repo.repositoryUri).toContain('acme-api');
    expect(commands).toContain('CreateRepositoryCommand');
    expect(commands).toContain('PutLifecyclePolicyCommand');
  });
});
