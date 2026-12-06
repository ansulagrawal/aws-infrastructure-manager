import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AwsClientFactory } from '../../src/aws/clients/client-factory.js';
import { BlueprintManager } from '../../src/config/blueprint-manager.js';
import { ConfigManager } from '../../src/config/config-manager.js';
import { AwsSession } from '../../src/core/aws-session.js';
import { AppLogger } from '../../src/core/logger.js';
import { createDashboardRouteHandler } from '../../src/dashboard/server.js';
import { renderDashboardClientScript } from '../../src/dashboard/ui-app.js';

describe('Full-Fledged Local Backend API & Frontend SPA', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'aws-mgr-fullstack-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function setupTestHandler() {
    const cfg = new ConfigManager(tempDir);
    cfg.ensureInitialized();
    const bpMgr = new BlueprintManager(cfg);
    const logger = new AppLogger(cfg, 'info');

    const state = {
      accountId: '123456789012',
      arn: 'arn:aws:iam::123456789012:user/admin',
      userId: 'AIDA123',
      region: 'ap-south-1',
      profileName: 'production',
      authMethod: 'named-profile' as const,
      credentials: async () => ({ accessKeyId: 'a', secretAccessKey: 'b' }),
    };

    const mockedSession = {
      requireActive: () => state,
      verifyCurrentAccount: async () => ({
        accountId: state.accountId,
        arn: state.arn,
        userId: state.userId,
      }),
      setRegion: (r: string) => {
        state.region = r;
        return state;
      },
      regionManager: new AwsSession().regionManager,
      credentialsManager: new AwsSession().credentialsManager,
    } as unknown as AwsSession;

    const mockS3 = {
      send: vi.fn(async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'ListBucketsCommand')
          return { Buckets: [{ Name: 'demo-bucket' }] };
        if (cmd.constructor.name === 'GetBucketLocationCommand')
          return { LocationConstraint: 'ap-south-1' };
        if (cmd.constructor.name === 'ListObjectsV2Command') return { KeyCount: 0, Contents: [] };
        if (cmd.constructor.name === 'ListObjectVersionsCommand')
          return { Versions: [], DeleteMarkers: [] };
        return {};
      }),
    };

    const mockLambda = {
      send: vi.fn(async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'InvokeCommand') {
          return { StatusCode: 200, Payload: Buffer.from('{"ok":true}') };
        }
        return { Functions: [] };
      }),
    };

    const mockPricing = { send: vi.fn(async () => ({ PriceList: [] })) };

    const clients = new AwsClientFactory(mockedSession, {
      s3: mockS3 as never,
      lambda: mockLambda as never,
      pricing: mockPricing as never,
    });

    const handle = createDashboardRouteHandler({
      session: mockedSession,
      clients,
      configManager: cfg,
      blueprintManager: bpMgr,
      logger,
    });

    return { handle, cfg, mockS3 };
  }

  it('serves modular frontend SPA HTML, CSS, and JS bundles', async () => {
    const { handle } = setupTestHandler();

    const htmlRes = await handle('GET', '/');
    expect(htmlRes.statusCode).toBe(200);
    expect(htmlRes.body).toContain('/assets/styles.css');
    expect(htmlRes.body).toContain('/assets/app.js');

    const cssRes = await handle('GET', '/assets/styles.css');
    expect(cssRes.statusCode).toBe(200);
    expect(cssRes.contentType).toContain('text/css');

    const jsRes = await handle('GET', '/assets/app.js');
    expect(jsRes.statusCode).toBe(200);
    expect(jsRes.body).toContain('Safe Deletion Center');
    expect(jsRes.body).toContain('openDestructiveModal');
  });

  it('blocks destructive API calls unless active Account ID and typed confirmation match', async () => {
    const { handle, mockS3 } = setupTestHandler();

    // Missing confirmation -> 403 SAFETY_VIOLATION
    const rejected = await handle(
      'DELETE',
      '/api/s3/buckets/demo-bucket',
      JSON.stringify({ confirmAccountId: '999999999999', confirmText: 'demo-bucket' }),
    );
    expect(rejected.statusCode).toBe(403);
    expect(JSON.parse(rejected.body).code).toBe('SAFETY_VIOLATION');

    // Valid Account ID + exact bucket name -> 200
    const allowed = await handle(
      'DELETE',
      '/api/s3/buckets/demo-bucket',
      JSON.stringify({ confirmAccountId: '123456789012', confirmText: 'demo-bucket' }),
    );
    expect(allowed.statusCode).toBe(200);
    expect(mockS3.send).toHaveBeenCalled();
  });

  it('validates blueprints, builds dependency plan, invokes Lambda, and imports/untracks manifests', async () => {
    const { handle } = setupTestHandler();

    const bpValidation = await handle(
      'POST',
      '/api/blueprints/validate',
      JSON.stringify({
        blueprint: {
          application: { name: 'orders-api', environment: 'staging', region: 'ap-south-1' },
          network: {
            useExistingVpc: false,
            preset: 'simple',
            alb: { enabled: true, scheme: 'internet-facing' },
          },
          compute: {
            type: 'ecs-fargate',
            image: { repository: 'orders-api', tag: 'latest' },
            cpu: 512,
            memory: 1024,
            desiredCount: 1,
            containerPort: 3000,
          },
        },
      }),
    );
    expect(bpValidation.statusCode).toBe(200);
    const valJson = JSON.parse(bpValidation.body) as {
      dependencyNodes: unknown[];
      templatePreview: Record<string, unknown>;
    };
    expect(valJson.dependencyNodes.length).toBeGreaterThan(3);
    expect(valJson.templatePreview['Resources']).toBeDefined();

    // Lambda invoke
    const inv = await handle(
      'POST',
      '/api/lambda/functions/my-fn/invoke',
      JSON.stringify({ payload: '{"x":1}' }),
    );
    expect(inv.statusCode).toBe(200);
    expect(JSON.parse(inv.body).payload).toBe('{"ok":true}');

    // Import & untrack deployment safely
    const imp = await handle(
      'POST',
      '/api/deployments/import',
      JSON.stringify({
        applicationName: 'legacy-app',
        environment: 'production',
        resources: [{ id: 'demo-bucket', type: 's3' }],
      }),
    );
    expect(imp.statusCode).toBe(201);

    const untrack = await handle(
      'DELETE',
      '/api/deployments',
      JSON.stringify({
        environment: 'production',
        applicationName: 'legacy-app',
        mode: 'untrack-only',
        confirmAccountId: '123456789012',
        confirmText: 'legacy-app',
      }),
    );
    expect(untrack.statusCode).toBe(200);
  });

  it('validates generated SPA JavaScript syntax, serves page-level routes, and blocks cross-origin mutating requests', async () => {
    const clientJs = renderDashboardClientScript();
    expect(() => new Function(clientJs)).not.toThrow();
    expect(clientJs).toContain('resolvePageFromLocation');
    expect(clientJs).toContain('history.pushState');
    expect(clientJs).toContain('popstate');

    const { handle } = setupTestHandler();

    // Direct navigation & refresh on page-level routes serve the SPA HTML shell
    for (const routePath of [
      '/',
      '/overview',
      '/bluegreen-github',
      '/bluegreen-github?preset=php-bluegreen&region=ap-south-1',
      '/react-frontend/',
      '/deploy',
      '/rds',
      '/alb-dns',
      '/history-settings',
    ]) {
      const pageRes = await handle('GET', routePath);
      expect(pageRes.statusCode).toBe(200);
      expect(pageRes.contentType).toContain('text/html');
      expect(pageRes.body).toContain('/assets/app.js');
    }

    const notFound = await handle('GET', '/nonexistent-page');
    expect(notFound.statusCode).toBe(404);

    const csrfBlocked = await handle(
      'POST',
      '/api/region',
      JSON.stringify({ region: 'us-east-1' }),
      { origin: 'https://evil.example.com' },
    );
    expect(csrfBlocked.statusCode).toBe(403);
    expect(JSON.parse(csrfBlocked.body).code).toBe('SAFETY_VIOLATION');
  });
});
