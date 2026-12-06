import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AwsClientFactory } from '../../src/aws/clients/client-factory.js';
import {
  getAwsRequestHandlerConfig,
  sharedAwsHttpAgent,
  sharedAwsHttpsAgent,
} from '../../src/aws/clients/http-agent.js';
import { BlueprintManager } from '../../src/config/blueprint-manager.js';
import { ConfigManager } from '../../src/config/config-manager.js';
import { resolveOrgDefaults } from '../../src/config/org-defaults.js';
import { AwsSession } from '../../src/core/aws-session.js';
import { AppLogger } from '../../src/core/logger.js';
import { createDashboardRouteHandler } from '../../src/dashboard/server.js';
import { renderDashboardHtml } from '../../src/dashboard/ui.js';
import { renderDashboardClientScript } from '../../src/dashboard/ui-app.js';
import { getBuiltinBlueGreenPresets } from '../../src/deployments/bluegreen-ec2/bluegreen-ec2-orchestrator.js';
import { getBuiltinReactFrontendPresets } from '../../src/deployments/react-frontend/react-s3-cloudfront-orchestrator.js';

describe('Step Complete/Total Logging, Live Server Logs & Anytime Reconfiguration', () => {
  let tempDir: string;
  let cfg: ConfigManager;
  let session: AwsSession;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'aws-mgr-steps-'));
    cfg = new ConfigManager(tempDir);
    const activeState = {
      accountId: '123456789012',
      arn: 'arn:aws:iam::123456789012:user/operator',
      region: 'ap-south-1',
      authMethod: 'named-profile' as const,
      credentials: async () => ({ accessKeyId: 'test', secretAccessKey: 'test' }),
    };
    session = {
      requireActive: () => activeState,
      regionManager: { listAvailableRegions: async () => ['ap-south-1', 'us-east-1'] },
    } as unknown as AwsSession;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('logs complete/total after each step on success and failure in both server logs and job store', async () => {
    const logger = new AppLogger(cfg, 'info', { consoleLogging: false });

    const okTracker = logger.jobs.createTracker({
      jobId: 'job-ok-1',
      title: 'Success Job',
      category: 'test',
      stepNames: ['Step One', 'Step Two', 'Step Three'],
    });
    await okTracker.runStep(
      'Step One',
      async () => 'a',
      () => 'done-a',
    );
    await okTracker.runStep(
      'Step Two',
      async () => 'b',
      () => 'done-b',
    );
    await okTracker.runStep(
      'Step Three',
      async () => 'c',
      () => 'done-c',
    );
    const doneSnap = okTracker.completeJob('all finished');

    expect(doneSnap.status).toBe('completed');
    expect(doneSnap.completedCount).toBe(3);
    expect(doneSnap.failedCount).toBe(0);
    expect(doneSnap.totalSteps).toBe(3);
    expect(doneSnap.summaryText).toBe('3/3 completed');

    const logs = logger.getRecentLogs({ limit: 50 }).entries.map((e) => e.message);
    expect(logs.some((m) => m.includes('[STEP 1/3 DONE]') && m.includes('1/3 completed'))).toBe(
      true,
    );
    expect(logs.some((m) => m.includes('[STEP 2/3 DONE]') && m.includes('2/3 completed'))).toBe(
      true,
    );
    expect(logs.some((m) => m.includes('[STEP 3/3 DONE]') && m.includes('3/3 completed'))).toBe(
      true,
    );
    expect(
      logs.some((m) => m.includes('[JOB DONE]') && m.includes('3/3 completed, 0/3 failed')),
    ).toBe(true);

    // Failure on step 2 of 3
    const failTracker = logger.jobs.createTracker({
      jobId: 'job-fail-1',
      title: 'Failure Job',
      category: 'test',
      stepNames: ['Init', 'Explode', 'Aftermath'],
    });
    await failTracker.runStep('Init', async () => 'ok');
    await expect(
      failTracker.runStep('Explode', async () => {
        throw new Error('boom from aws');
      }),
    ).rejects.toThrow();

    const failSnap = logger.jobs.getJob('job-fail-1')!;
    expect(failSnap.status).toBe('failed');
    expect(failSnap.completedCount).toBe(1);
    expect(failSnap.failedCount).toBe(1);
    expect(failSnap.totalSteps).toBe(3);
    expect(failSnap.summaryText).toBe('1/3 completed, 1/3 failed');
    expect(failSnap.steps[1]?.status).toBe('failed');
    expect(failSnap.steps[2]?.status).toBe('skipped');

    const failLogs = logger.getRecentLogs({ level: 'error', limit: 20 }).entries;
    expect(
      failLogs.some(
        (e) =>
          e.message.includes('[STEP 2/3 FAILED]') &&
          e.message.includes('1/3 completed, 1/3 failed'),
      ),
    ).toBe(true);
  });

  it('allows updating logging level, console streaming, and service defaults dynamically at any time via /api/settings', async () => {
    const logger = new AppLogger(cfg, 'info', { consoleLogging: true });
    const handler = createDashboardRouteHandler({
      session,
      clients: new AwsClientFactory(session, {}),
      configManager: cfg,
      blueprintManager: new BlueprintManager(cfg),
      logger,
    });

    const res = await handler(
      'POST',
      '/api/settings',
      JSON.stringify({
        logLevel: 'debug',
        consoleLogging: false,
        blueGreenDefaults: { containerPort: 8000, healthCheckPath: '/healthz' },
        reactFrontendDefaults: { certificateMode: 'existing-us-east-1', spaRoutingFallback: true },
      }),
    );
    expect(res.statusCode).toBe(200);
    expect(logger.getLevel()).toBe('debug');
    expect(logger.isConsoleLogging()).toBe(false);

    const parsed = JSON.parse(res.body) as {
      settings: {
        logLevel: string;
        consoleLogging: boolean;
        blueGreenDefaults: { containerPort: number; healthCheckPath: string };
        reactFrontendDefaults: { certificateMode: string };
      };
    };
    expect(parsed.settings.blueGreenDefaults.containerPort).toBe(8000);
    expect(parsed.settings.blueGreenDefaults.healthCheckPath).toBe('/healthz');
    expect(parsed.settings.reactFrontendDefaults.certificateMode).toBe('existing-us-east-1');

    const logsRes = await handler('GET', '/api/server-logs', '');
    expect(logsRes.statusCode).toBe(200);
    const logsData = JSON.parse(logsRes.body) as { entries: Array<{ message: string }> };
    expect(logsData.entries.some((e) => e.message.includes('Runtime settings updated'))).toBe(true);
  });

  it('supports reconfiguring CloudFront domain/cert and Blue/Green routing anytime and streams step progress via /api/jobs/:id', async () => {
    const mockCf = {
      send: vi.fn(
        async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
          const name = cmd.constructor.name;
          if (name === 'GetDistributionConfigCommand') {
            return {
              ETag: 'E123TAG',
              DistributionConfig: {
                CallerReference: 'ref-1',
                Comment: 'old',
                Enabled: true,
                DefaultRootObject: 'index.html',
                Origins: { Quantity: 1, Items: [] },
                DefaultCacheBehavior: {
                  TargetOriginId: 'orig-1',
                  ViewerProtocolPolicy: 'redirect-to-https',
                },
              },
            };
          }
          if (name === 'UpdateDistributionCommand') {
            return {
              Distribution: {
                Id: cmd.input['Id'],
                DomainName: 'd111111abcdef8.cloudfront.net',
              },
            };
          }
          return {};
        },
      ),
    };

    const mockAcm = {
      send: vi.fn(async () => ({
        Certificate: {
          CertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/issued-99',
          DomainName: 'app.example.com',
          Status: 'ISSUED',
          Type: 'AMAZON_ISSUED',
        },
      })),
    };

    const mockElbv2 = {
      send: vi.fn(
        async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
          const name = cmd.constructor.name;
          if (name === 'ModifyTargetGroupCommand')
            return { TargetGroups: [{ TargetGroupArn: cmd.input['TargetGroupArn'] }] };
          if (name === 'RegisterTargetsCommand') return {};
          if (name === 'ModifyRuleCommand') return { Rules: [{ RuleArn: cmd.input['RuleArn'] }] };
          if (name === 'DescribeLoadBalancersCommand') {
            return {
              LoadBalancers: [
                {
                  LoadBalancerArn: 'arn:alb/shared-app-lb',
                  DNSName: 'shared-app-lb.elb.amazonaws.com',
                  CanonicalHostedZoneId: 'ZP1',
                },
              ],
            };
          }
          if (name === 'DescribeListenersCommand') return { Listeners: [] };
          if (name === 'DescribeLoadBalancerAttributesCommand') return { Attributes: [] };
          return {};
        },
      ),
    };

    const mockR53 = {
      send: vi.fn(async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'ListHostedZonesCommand') {
          return { HostedZones: [{ Id: '/hostedzone/ZEXAMPLE1', Name: 'example.com.' }] };
        }
        return { ChangeInfo: { Id: '/change/1', Status: 'PENDING' } };
      }),
    };

    const mockS3 = {
      send: vi.fn(async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'GetBucketPolicyCommand') {
          const err = new Error('NoSuchBucketPolicy');
          err.name = 'NoSuchBucketPolicy';
          throw err;
        }
        return {};
      }),
    };

    const logger = new AppLogger(cfg, 'info', { consoleLogging: false });
    const clients = new AwsClientFactory(session, {
      cloudFront: mockCf as never,
      acm: mockAcm as never,
      elbv2: mockElbv2 as never,
      route53: mockR53 as never,
      s3: mockS3 as never,
    });

    const handler = createDashboardRouteHandler({
      session,
      clients,
      configManager: cfg,
      blueprintManager: new BlueprintManager(cfg),
      logger,
    });

    const cfUpdateRes = await handler(
      'POST',
      '/api/react-frontend/update-distribution',
      JSON.stringify({
        jobId: 'job-cf-reconf',
        appName: 'acme-web-app',
        region: 'ap-south-1',
        distributionId: 'E12345CF',
        s3BucketName: 'acme-web-app-prod',
        spaRoutingFallback: true,
        domain: {
          enabled: true,
          hostname: 'app.example.com',
          certificateMode: 'existing-us-east-1',
          existingAcmCertArn: 'arn:aws:acm:us-east-1:123456789012:certificate/issued-99',
          route53HostedZoneId: '/hostedzone/ZEXAMPLE1',
        },
      }),
    );
    expect(cfUpdateRes.statusCode).toBe(200);

    const cfJobRes = await handler('GET', '/api/jobs/job-cf-reconf', '');
    expect(cfJobRes.statusCode).toBe(200);
    const cfJob = JSON.parse(cfJobRes.body).job as {
      completedCount: number;
      totalSteps: number;
      failedCount: number;
    };
    expect(cfJob.completedCount).toBe(3);
    expect(cfJob.totalSteps).toBe(3);
    expect(cfJob.failedCount).toBe(0);

    const bgReconfRes = await handler(
      'POST',
      '/api/bluegreen/reconfigure',
      JSON.stringify({
        jobId: 'job-bg-reconf',
        appName: 'acme-core-api',
        domainName: 'api.example.com',
        region: 'ap-south-1',
        albArn: 'arn:alb/shared-app-lb',
        route53HostedZoneId: '/hostedzone/ZEXAMPLE1',
        ec2InstanceId: 'i-1234',
        blueTargetGroupArn: 'arn:tg/blue',
        greenTargetGroupArn: 'arn:tg/green',
        listenerRuleArn: 'arn:rule/1',
        blueWeight: 0,
        greenWeight: 100,
        healthCheckPath: '/healthz',
      }),
    );
    expect(bgReconfRes.statusCode).toBe(200);
    const bgJob = JSON.parse(bgReconfRes.body).job as {
      completedCount: number;
      totalSteps: number;
    };
    expect(bgJob.completedCount).toBe(3);
    expect(bgJob.totalSteps).toBe(3);
  });

  it('renders persistent bottom logs drawer, live SSE client script, and configurable handlers cleanly', () => {
    const html = renderDashboardHtml();
    expect(html).toContain('id="live-log-drawer"');
    expect(html).toContain('id="toggle-logs-btn"');
    expect(html).toContain('id="drawer-log-lines"');

    const js = renderDashboardClientScript();
    expect(() => new Function(js)).not.toThrow();
    expect(js).toContain('viewServerLogsAndJobs');
    expect(js).toContain('connectLiveLogStream');
    expect(js).toContain('reconfigureBgUi');
    expect(js).toContain('updateRfDistributionUi');
    expect(js).toContain('saveAllSettingsUi');
    expect(js).toContain('connectProfileFromOverview');
  });

  it('serves overview, regions, profiles, and settings cleanly before AWS login (deferred browser auth)', async () => {
    const unauthSession = new AwsSession();
    unauthSession.regionManager.setRegion('ap-south-1');
    const handler = createDashboardRouteHandler({
      session: unauthSession,
      clients: new AwsClientFactory(unauthSession, {}),
      configManager: cfg,
      blueprintManager: new BlueprintManager(cfg),
      logger: new AppLogger(cfg, 'info', { consoleLogging: false }),
    });

    const healthRes = await handler('GET', '/api/health', '');
    expect(healthRes.statusCode).toBe(200);
    expect(JSON.parse(healthRes.body)).toMatchObject({
      ok: true,
      authenticated: false,
      region: 'ap-south-1',
    });

    const overviewRes = await handler('GET', '/api/overview', '');
    expect(overviewRes.statusCode).toBe(200);
    const ov = JSON.parse(overviewRes.body) as {
      authenticated: boolean;
      session: { accountId: string };
    };
    expect(ov.authenticated).toBe(false);
    expect(ov.session.accountId).toBe('NOT_CONNECTED');

    const regRes = await handler('GET', '/api/regions', '');
    expect(regRes.statusCode).toBe(200);
    expect(Array.isArray(JSON.parse(regRes.body).regions)).toBe(true);
  });

  it('resolves company/org defaults from env with fallback to acme and builds dynamic presets', () => {
    const envKeys = [
      'AWS_INFRA_COMPANY_NAME',
      'COMPANY_NAME',
      'AWS_INFRA_ORG_NAME',
      'ORG_NAME',
      'AWS_INFRA_COMPANY_SLUG',
      'COMPANY_SLUG',
      'AWS_INFRA_GITHUB_ORG',
      'GITHUB_ORG',
      'AWS_INFRA_BASE_DOMAIN',
      'BASE_DOMAIN',
      'AWS_INFRA_SHARED_ALB',
      'SHARED_ALB_NAME',
    ];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

    try {
      for (const k of envKeys) delete process.env[k];

      const fallback = resolveOrgDefaults();
      expect(fallback.companySlug).toBe('acme');
      expect(fallback.githubOrg).toBe('acme-corp');
      expect(fallback.baseDomain).toBe('example.com');

      process.env['AWS_INFRA_COMPANY_NAME'] = 'Northwind Labs';
      process.env['AWS_INFRA_GITHUB_ORG'] = 'northwind-org';
      process.env['AWS_INFRA_BASE_DOMAIN'] = 'northwind.example.org';
      process.env['AWS_INFRA_SHARED_ALB'] = 'northwind-edge-lb';

      const fromEnv = resolveOrgDefaults();
      expect(fromEnv.companySlug).toBe('northwind-labs');
      expect(fromEnv.githubOrg).toBe('northwind-org');
      expect(fromEnv.baseDomain).toBe('northwind.example.org');
      expect(fromEnv.sharedAlbName).toBe('northwind-edge-lb');

      const bgPresets = getBuiltinBlueGreenPresets();
      expect(bgPresets[0]?.defaults.appName).toBe('northwind-labs-crm-api');
      expect(bgPresets[0]?.defaults.domainName).toBe('crm.api.northwind.example.org');
      expect(bgPresets[0]?.defaults.preferredAlbName).toBe('northwind-edge-lb');

      const rfPresets = getBuiltinReactFrontendPresets();
      expect(rfPresets[0]?.defaults.repoUrlOrSlug).toBe('northwind-org/northwind-labs-web-app');
    } finally {
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }
  });

  it('uses shared non-keepalive HTTP/HTTPS agents and hardens globalAgent to prevent TLSSocket MaxListeners warnings', async () => {
    expect((sharedAwsHttpAgent as unknown as { keepAlive: boolean }).keepAlive).toBe(false);
    expect((sharedAwsHttpsAgent as unknown as { keepAlive: boolean }).keepAlive).toBe(false);
    expect((http.globalAgent as unknown as { keepAlive: boolean }).keepAlive).toBe(false);
    expect((https.globalAgent as unknown as { keepAlive: boolean }).keepAlive).toBe(false);
    expect(getAwsRequestHandlerConfig().httpAgent).toBe(sharedAwsHttpAgent);
    expect(getAwsRequestHandlerConfig().httpsAgent).toBe(sharedAwsHttpsAgent);

    const clients = new AwsClientFactory(session);
    const sts = clients.sts();
    const handler = sts.config.requestHandler as {
      configProvider?: Promise<{
        httpAgent?: unknown;
        httpAgentProvider?: () => Promise<unknown>;
        httpsAgent?: unknown;
      }>;
    };
    const resolved = await handler.configProvider;
    const resolvedHttpAgent = resolved?.httpAgent ?? (await resolved?.httpAgentProvider?.());
    expect(resolvedHttpAgent).toBe(sharedAwsHttpAgent);
    expect(resolved?.httpsAgent).toBe(sharedAwsHttpsAgent);
    expect(sharedAwsHttpsAgent.getMaxListeners()).toBe(50);
    expect(https.globalAgent.getMaxListeners()).toBe(50);
  });
});
