import { describe, expect, it, vi } from 'vitest';
import { CostEstimator } from '../../src/aws/providers/cost-estimator.js';
import { applicationBlueprintSchema } from '../../src/config/schemas/index.js';
import { RdsEcsConnector } from '../../src/deployments/rds-ecs-connector.js';
import { parseCliArgs } from '../../src/index.js';
import { SecurityGroupManager } from '../../src/networking/security-group-manager.js';
import { EcsManager } from '../../src/resources/ecs/ecs-manager.js';
import { IamManager } from '../../src/resources/iam/iam-manager.js';
import { RdsManager } from '../../src/resources/rds/rds-manager.js';

describe('Enhancements: CostEstimator, RDS+ECS Connector & CLI Flags', () => {
  it('parses CLI flags cleanly', () => {
    const flags = parseCliArgs([
      '--profile',
      'production',
      '--region',
      'ap-south-1',
      '--validate-blueprint',
      'blueprints/acme-api.yaml',
    ]);
    expect(flags.profile).toBe('production');
    expect(flags.region).toBe('ap-south-1');
    expect(flags.validateBlueprintPath).toBe('blueprints/acme-api.yaml');
  });

  it('estimates blueprint monthly costs from Pricing API and emits high-cost warnings', async () => {
    const mockPricing = {
      send: vi.fn(async () => ({
        PriceList: [
          JSON.stringify({
            terms: {
              OnDemand: {
                o1: { priceDimensions: { d1: { pricePerUnit: { USD: '0.05' } } } },
              },
            },
          }),
        ],
      })),
    };

    const estimator = new CostEstimator(mockPricing as never);
    const bp = applicationBlueprintSchema.parse({
      application: { name: 'acme-api', environment: 'production', region: 'ap-south-1' },
      network: {
        useExistingVpc: false,
        preset: 'highly-available',
        alb: { enabled: true, scheme: 'internet-facing' },
      },
      compute: {
        type: 'ecs-fargate',
        image: { repository: 'acme-api', tag: 'latest' },
        cpu: 512,
        memory: 1024,
        desiredCount: 4,
        containerPort: 3000,
      },
      database: {
        enabled: true,
        engine: 'postgres',
        instanceClass: 'db.t4g.medium',
        allocatedStorageGb: 500,
        multiAz: true,
      },
    });

    const report = await estimator.estimateBlueprintDeployment(bp);
    expect(report.items.length).toBe(4);
    expect(report.totalKnownMonthlyUsd).toBeGreaterThan(0);
    expect(report.costWarnings.some((w) => w.includes('Multi-AZ RDS'))).toBe(true);
    expect(report.costWarnings.some((w) => w.includes('High Fargate task count'))).toBe(true);
    expect(report.costWarnings.some((w) => w.includes('NAT Gateway'))).toBe(true);
  });

  it('validates VPC match and wires RDS SG + Secrets Manager into ECS task definition without plaintext passwords', async () => {
    const sgIngressCalls: unknown[] = [];
    const iamPutCalls: unknown[] = [];
    let registeredTaskDef: Record<string, unknown> | undefined;

    const mockRds = {
      send: vi.fn(async () => ({
        DBInstances: [
          {
            DBInstanceIdentifier: 'prod-db',
            Engine: 'postgres',
            Endpoint: { Address: 'prod-db.xyz.ap-south-1.rds.amazonaws.com', Port: 5432 },
            DBSubnetGroup: { VpcId: 'vpc-111' },
            VpcSecurityGroups: [{ VpcSecurityGroupId: 'sg-rds' }],
            MasterUserSecret: {
              SecretArn: 'arn:aws:secretsmanager:ap-south-1:123456789012:secret:prod/db-123',
            },
          },
        ],
      })),
    };

    const mockEcs = {
      send: vi.fn(
        async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
          const name = cmd.constructor.name;
          if (name === 'ListServicesCommand') return { serviceArns: ['arn:svc/api'] };
          if (name === 'DescribeServicesCommand') {
            return {
              services: [
                {
                  serviceName: 'api',
                  status: 'ACTIVE',
                  desiredCount: 2,
                  runningCount: 2,
                  taskDefinition: 'arn:td/api:1',
                  deployments: [{ status: 'PRIMARY', rolloutState: 'COMPLETED' }],
                  networkConfiguration: { awsvpcConfiguration: { securityGroups: ['sg-ecs'] } },
                },
              ],
            };
          }
          if (name === 'DescribeTaskDefinitionCommand') {
            return {
              taskDefinition: {
                family: 'api',
                cpu: '512',
                memory: '1024',
                executionRoleArn: 'arn:aws:iam::123456789012:role/ecsExecRole',
                containerDefinitions: [
                  {
                    name: 'api',
                    image: '123456789012.dkr.ecr.ap-south-1.amazonaws.com/api:v1',
                    portMappings: [{ containerPort: 3000, protocol: 'tcp' }],
                    environment: [{ name: 'NODE_ENV', value: 'production' }],
                  },
                ],
              },
            };
          }
          if (name === 'RegisterTaskDefinitionCommand') {
            registeredTaskDef = cmd.input;
            return { taskDefinition: { taskDefinitionArn: 'arn:td/api:2' } };
          }
          return { service: { serviceName: 'api' } };
        },
      ),
    };

    const mockEc2 = {
      send: vi.fn(
        async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
          if (cmd.constructor.name === 'DescribeSecurityGroupsCommand') {
            const gid = (cmd.input['GroupIds'] as string[])?.[0];
            return {
              SecurityGroups: [{ GroupId: gid, VpcId: 'vpc-111', IpPermissions: [] }],
            };
          }
          if (cmd.constructor.name === 'AuthorizeSecurityGroupIngressCommand') {
            sgIngressCalls.push(cmd.input);
          }
          return {};
        },
      ),
    };

    const mockIam = {
      send: vi.fn(
        async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
          if (cmd.constructor.name === 'GetRolePolicyCommand') {
            const err = new Error('not found');
            err.name = 'NoSuchEntity';
            throw err;
          }
          if (cmd.constructor.name === 'PutRolePolicyCommand') {
            iamPutCalls.push(cmd.input);
          }
          return {};
        },
      ),
    };

    const connector = new RdsEcsConnector(
      new RdsManager(mockRds as never),
      new EcsManager(mockEcs as never),
      new SecurityGroupManager(mockEc2 as never),
      new IamManager(mockIam as never),
    );

    const plan = await connector.prepareConnectionPlan({
      rdsIdentifier: 'prod-db',
      ecsClusterName: 'prod-cluster',
      ecsServiceName: 'api',
    });

    expect(plan.rdsPort).toBe(5432);
    expect(plan.sgRuleAlreadyPresent).toBe(false);

    const res = await connector.executeConnectionForService(plan, {
      clusterName: 'prod-cluster',
      serviceName: 'api',
      region: 'ap-south-1',
    });

    expect(res.newTaskDefinitionArn).toBe('arn:td/api:2');
    expect(sgIngressCalls).toHaveLength(1);
    expect(iamPutCalls).toHaveLength(1);

    const containers = registeredTaskDef?.['containerDefinitions'] as Array<{
      environment: Array<{ name: string; value: string }>;
      secrets: Array<{ name: string; valueFrom: string }>;
    }>;
    const envNames = containers[0]!.environment.map((e) => e.name);
    const secretNames = containers[0]!.secrets.map((s) => s.name);

    expect(envNames).toContain('DB_HOST');
    expect(envNames).toContain('DB_PORT');
    expect(envNames).not.toContain('DB_PASSWORD');
    expect(secretNames).toContain('DB_USERNAME');
    expect(secretNames).toContain('DB_PASSWORD');
  });
});
