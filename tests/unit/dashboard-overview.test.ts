import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AwsClientFactory } from '../../src/aws/clients/client-factory.js';
import { collectLiveInfrastructureOverview } from '../../src/aws/discovery/live-overview.js';
import { ConfigManager } from '../../src/config/config-manager.js';
import { AwsSession } from '../../src/core/aws-session.js';
import { createDashboardRouteHandler } from '../../src/dashboard/server.js';

describe('Live Overview & Optional Read-Only Dashboard', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'aws-mgr-dash-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function createMockEnvironment() {
    const cfg = new ConfigManager(tempDir);
    cfg.ensureInitialized();

    const session = new AwsSession();
    const state = {
      accountId: '123456789012',
      arn: 'arn:aws:iam::123456789012:user/devops',
      userId: 'AIDA123',
      region: 'ap-south-1',
      profileName: 'production',
      authMethod: 'named-profile' as const,
      credentials: async () => ({ accessKeyId: 'a', secretAccessKey: 'b' }),
    };

    const mockEc2 = {
      send: vi.fn(async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'DescribeInstancesCommand') {
          return {
            Reservations: [
              {
                Instances: [
                  {
                    InstanceId: 'i-01',
                    InstanceType: 't3.micro',
                    State: { Name: 'running' },
                    PrivateIpAddress: '10.0.1.10',
                    Placement: { AvailabilityZone: 'ap-south-1a' },
                    Tags: [{ Key: 'Name', Value: 'web-1' }],
                  },
                ],
              },
            ],
          };
        }
        if (cmd.constructor.name === 'DescribeVpcsCommand') {
          return { Vpcs: [{ VpcId: 'vpc-1', CidrBlock: '10.0.0.0/16', IsDefault: false }] };
        }
        if (cmd.constructor.name === 'DescribeRegionsCommand') {
          return { Regions: [{ RegionName: 'ap-south-1' }, { RegionName: 'us-east-1' }] };
        }
        return {};
      }),
    };

    const mockEcs = {
      send: vi.fn(async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'ListClustersCommand')
          return { clusterArns: ['arn:cluster/prod'] };
        if (cmd.constructor.name === 'DescribeClustersCommand') {
          return { clusters: [{ clusterName: 'prod', status: 'ACTIVE', activeServicesCount: 1 }] };
        }
        if (cmd.constructor.name === 'ListServicesCommand') return { serviceArns: ['arn:svc/api'] };
        if (cmd.constructor.name === 'DescribeServicesCommand') {
          return {
            services: [
              {
                serviceName: 'acme-api',
                status: 'ACTIVE',
                launchType: 'FARGATE',
                desiredCount: 2,
                runningCount: 2,
                pendingCount: 0,
                taskDefinition: 'arn:td/acme-api:4',
              },
            ],
          };
        }
        return {};
      }),
    };

    const mockRds = { send: vi.fn(async () => ({ DBInstances: [] })) };
    const mockElbv2 = {
      send: vi.fn(async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'DescribeLoadBalancersCommand') {
          return {
            LoadBalancers: [
              {
                LoadBalancerName: 'prod-alb',
                LoadBalancerArn: 'arn:alb/prod',
                Type: 'application',
                Scheme: 'internet-facing',
                State: { Code: 'active' },
                DNSName: 'prod-alb.ap-south-1.elb.amazonaws.com',
              },
            ],
          };
        }
        if (cmd.constructor.name === 'DescribeTargetGroupsCommand') {
          return {
            TargetGroups: [
              {
                TargetGroupArn: 'arn:tg/api',
                TargetGroupName: 'api-tg',
                TargetType: 'ip',
                Port: 3000,
                LoadBalancerArns: ['arn:alb/prod'],
              },
            ],
          };
        }
        if (cmd.constructor.name === 'DescribeTargetHealthCommand') {
          return {
            TargetHealthDescriptions: [
              { TargetHealth: { State: 'healthy' } },
              { TargetHealth: { State: 'healthy' } },
            ],
          };
        }
        return {};
      }),
    };
    const mockS3 = { send: vi.fn(async () => ({ Buckets: [] })) };
    const mockCfn = { send: vi.fn(async () => ({ Stacks: [] })) };

    const mockLambda = { send: vi.fn(async () => ({ Functions: [] })) };
    const mockSqs = { send: vi.fn(async () => ({ QueueUrls: [] })) };
    const mockSns = { send: vi.fn(async () => ({ Topics: [] })) };
    const mockCf = { send: vi.fn(async () => ({ DistributionList: { Items: [] } })) };

    const mockedSession = {
      requireActive: () => state,
      setRegion: (r: string) => {
        state.region = r;
        return state;
      },
      regionManager: session.regionManager,
    } as unknown as AwsSession;

    const clients = new AwsClientFactory(mockedSession, {
      ec2: mockEc2 as never,
      ecs: mockEcs as never,
      rds: mockRds as never,
      elbv2: mockElbv2 as never,
      s3: mockS3 as never,
      cloudFormation: mockCfn as never,
      lambda: mockLambda as never,
      sqs: mockSqs as never,
      sns: mockSns as never,
      cloudFront: mockCf as never,
    });

    return { cfg, clients, mockedSession, state };
  }

  it('collects running EC2, ECS Fargate, ALB Target Health, and VPCs into LiveInfrastructureOverview', async () => {
    const { cfg, clients, state } = createMockEnvironment();
    const overview = await collectLiveInfrastructureOverview({
      sessionState: state,
      clients,
      configManager: cfg,
    });

    expect(overview.summary.runningEc2Count).toBe(1);
    expect(overview.summary.ecsServicesCount).toBe(1);
    expect(overview.summary.ecsRunningTasksCount).toBe(2);
    expect(overview.summary.albCount).toBe(1);
    expect(overview.loadBalancers[0]?.targetGroups[0]?.healthyCount).toBe(2);
  });

  it('serves read-only dashboard HTML and JSON API routes cleanly', async () => {
    const { cfg, clients, mockedSession } = createMockEnvironment();
    const handle = createDashboardRouteHandler({
      session: mockedSession,
      clients,
      configManager: cfg,
    });

    const htmlRes = await handle('GET', '/');
    expect(htmlRes.statusCode).toBe(200);
    expect(htmlRes.contentType).toContain('text/html');
    expect(htmlRes.body).toContain('AWS Infrastructure Manager');

    const healthRes = await handle('GET', '/api/health');
    expect(healthRes.statusCode).toBe(200);
    expect(JSON.parse(healthRes.body)).toEqual({
      ok: true,
      accountId: '123456789012',
      region: 'ap-south-1',
    });

    const overviewRes = await handle('GET', '/api/overview');
    expect(overviewRes.statusCode).toBe(200);
    const overview = JSON.parse(overviewRes.body) as { summary: { ecsRunningTasksCount: number } };
    expect(overview.summary.ecsRunningTasksCount).toBe(2);

    const badRegionRes = await handle(
      'POST',
      '/api/region',
      JSON.stringify({ region: 'not-a-region' }),
    );
    expect(badRegionRes.statusCode).toBe(400);

    const okRegionRes = await handle(
      'POST',
      '/api/region',
      JSON.stringify({ region: 'us-east-1' }),
    );
    expect(okRegionRes.statusCode).toBe(200);
    expect(JSON.parse(okRegionRes.body)).toEqual({ ok: true, region: 'us-east-1' });
  });
});
