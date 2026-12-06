import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AwsClientFactory } from '../../src/aws/clients/client-factory.js';
import { BlueprintManager } from '../../src/config/blueprint-manager.js';
import { ConfigManager } from '../../src/config/config-manager.js';
import type { AwsSession } from '../../src/core/aws-session.js';
import { AppLogger } from '../../src/core/logger.js';
import { handleBlueGreenAndGitHubRoutes } from '../../src/dashboard/bluegreen-github-routes.js';
import { renderDashboardClientScript } from '../../src/dashboard/ui-app.js';
import { BUILTIN_BLUEGREEN_PRESETS } from '../../src/deployments/bluegreen-ec2/bluegreen-ec2-orchestrator.js';
import { ReactFrontendOrchestrator } from '../../src/deployments/react-frontend/react-s3-cloudfront-orchestrator.js';

function createMockClients(opts?: { existingBucketPolicy?: Record<string, unknown> }) {
  let putBucketPolicyDoc: Record<string, unknown> | null = null;
  let createDistributionConfig: Record<string, unknown> | null = null;
  const r53Changes: Array<Record<string, unknown>> = [];

  const mockS3 = {
    send: vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = cmd.constructor.name;
      if (name === 'ListBucketsCommand') {
        return { Buckets: [{ Name: 'existing-fe-bucket' }] };
      }
      if (name === 'GetBucketLocationCommand') {
        return { LocationConstraint: 'ap-south-1' };
      }
      if (name === 'GetBucketPolicyCommand') {
        if (putBucketPolicyDoc) {
          return { Policy: JSON.stringify(putBucketPolicyDoc) };
        }
        if (opts?.existingBucketPolicy) {
          return { Policy: JSON.stringify(opts.existingBucketPolicy) };
        }
        const err = new Error('NoSuchBucketPolicy');
        err.name = 'NoSuchBucketPolicy';
        throw err;
      }
      if (name === 'GetPublicAccessBlockCommand') {
        return {
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            IgnorePublicAcls: true,
            BlockPublicPolicy: true,
            RestrictPublicBuckets: true,
          },
        };
      }
      if (name === 'PutBucketPolicyCommand') {
        putBucketPolicyDoc = JSON.parse(String(cmd.input['Policy']));
        return {};
      }
      return {};
    }),
  };

  const mockCf = {
    send: vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = cmd.constructor.name;
      if (name === 'ListDistributionsCommand') {
        return {
          DistributionList: {
            Items: [
              {
                Id: 'EOLD123',
                DomainName: 'dold.cloudfront.net',
                Status: 'Deployed',
                Aliases: { Items: [] },
              },
            ],
          },
        };
      }
      if (name === 'ListOriginAccessControlsCommand') {
        return { OriginAccessControlList: { Items: [] } };
      }
      if (name === 'CreateOriginAccessControlCommand') {
        return { OriginAccessControl: { Id: 'OAC_123' } };
      }
      if (name === 'CreateDistributionCommand') {
        createDistributionConfig = cmd.input['DistributionConfig'] as Record<string, unknown>;
        return { Distribution: { Id: 'E12345CF', DomainName: 'd111111abcdef8.cloudfront.net' } };
      }
      if (name === 'GetDistributionCommand') {
        return {
          Distribution: {
            Id: 'E12345CF',
            DomainName: 'd111111abcdef8.cloudfront.net',
            Status: 'Deployed',
          },
        };
      }
      return {};
    }),
  };

  const mockAcm = {
    send: vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = cmd.constructor.name;
      if (name === 'ListCertificatesCommand') {
        return {
          CertificateSummaryList: [
            {
              CertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/issued-1',
              DomainName: 'app.example.com',
              Status: 'ISSUED',
            },
          ],
        };
      }
      if (name === 'RequestCertificateCommand') {
        return { CertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/new-req-1' };
      }
      if (name === 'DescribeCertificateCommand') {
        const arn = String(cmd.input['CertificateArn']);
        if (arn.endsWith('issued-1')) {
          return {
            Certificate: {
              CertificateArn: arn,
              DomainName: 'app.example.com',
              Status: 'ISSUED',
              Type: 'AMAZON_ISSUED',
            },
          };
        }
        return {
          Certificate: {
            CertificateArn: arn,
            DomainName: 'app.example.com',
            Status: 'PENDING_VALIDATION',
            DomainValidationOptions: [
              {
                DomainName: 'app.example.com',
                ValidationStatus: 'PENDING_VALIDATION',
                ResourceRecord: {
                  Name: '_abc.app.example.com.',
                  Type: 'CNAME',
                  Value: '_xyz.acm-validations.aws.',
                },
              },
            ],
          },
        };
      }
      return {};
    }),
  };

  const mockR53 = {
    send: vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = cmd.constructor.name;
      if (name === 'ListHostedZonesCommand') {
        return { HostedZones: [{ Id: '/hostedzone/Zacme1', Name: 'example.com.' }] };
      }
      if (name === 'ChangeResourceRecordSetsCommand') {
        r53Changes.push(cmd.input);
        return { ChangeInfo: { Id: '/change/C1', Status: 'PENDING' } };
      }
      return {};
    }),
  };

  const mockIam = {
    send: vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = cmd.constructor.name;
      if (name === 'ListRolesCommand') {
        return { Roles: [] };
      }
      if (name === 'ListOpenIDConnectProvidersCommand') {
        return {
          OpenIDConnectProviderList: [
            { Arn: 'arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com' },
          ],
        };
      }
      if (name === 'GetRoleCommand') {
        const err = new Error('not found');
        err.name = 'NoSuchEntity';
        throw err;
      }
      if (name === 'CreateRoleCommand') {
        return { Role: { Arn: `arn:aws:iam::123456789012:role/${cmd.input['RoleName']}` } };
      }
      return {};
    }),
  };

  return {
    mockS3,
    mockCf,
    mockAcm,
    mockR53,
    mockIam,
    getPutBucketPolicyDoc: () => putBucketPolicyDoc,
    getCreateDistributionConfig: () => createDistributionConfig,
    r53Changes,
  };
}

describe('React S3 + CloudFront + Optional Domain/ACM + PHP/Python Presets', () => {
  let tempDir: string;
  let cfg: ConfigManager;
  let session: AwsSession;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'aws-mgr-rf-'));
    cfg = new ConfigManager(tempDir);
    const activeState = {
      accountId: '123456789012',
      arn: 'arn:aws:iam::123456789012:user/operator',
      region: 'ap-south-1',
      authMethod: 'named-profile' as const,
      credentials: async () => ({ accessKeyId: 'test', secretAccessKey: 'test' }),
    };
    session = { requireActive: () => activeState } as unknown as AwsSession;
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('includes php-bluegreen (port 80) and python-bluegreen (port 8000) presets', () => {
    const php = BUILTIN_BLUEGREEN_PRESETS.find((p) => p.id === 'php-bluegreen');
    const py = BUILTIN_BLUEGREEN_PRESETS.find((p) => p.id === 'python-bluegreen');
    expect(php?.defaults.blueGreen?.containerPort).toBe(80);
    expect(py?.defaults.blueGreen?.containerPort).toBe(8000);
  });

  it('provisions private S3 + OAC + CloudFront without custom domain or ACM certificate (certificateMode=none)', async () => {
    const mocks = createMockClients({
      existingBucketPolicy: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'ExistingCustomStmt',
            Effect: 'Deny',
            Principal: '*',
            Action: 's3:*',
            Resource: 'arn:aws:s3:::my-react-web/*',
          },
        ],
      },
    });
    const clients = new AwsClientFactory(session, {
      s3: mocks.mockS3 as never,
      cloudFront: mocks.mockCf as never,
      acm: mocks.mockAcm as never,
      route53: mocks.mockR53 as never,
      iam: mocks.mockIam as never,
    });

    const orch = new ReactFrontendOrchestrator(clients, cfg);
    const res = await orch.provision({
      templateId: 'react-frontend-no-domain',
      appName: 'my-react-web',
      environment: 'production',
      region: 'ap-south-1',
      accountId: '123456789012',
      s3: { bucketName: 'my-react-web', useExisting: false, versioning: true },
      cloudFront: { spaRoutingFallback: true },
      domain: { enabled: false, certificateMode: 'none' },
      github: {
        repoUrlOrSlug: 'https://github.com/acme-corp/acme-web-app/tree/setup',
        sourceBranch: 'setup',
        targetBranch: 'main',
        viteApiBaseUrl: 'https://api.example.com',
        viteApiKey: 'test-vite-key',
        createOidcRole: true,
      },
    });

    expect(res.s3BucketName).toBe('my-react-web');
    expect(res.cloudFrontDistributionId).toBe('E12345CF');
    expect(res.acmCertificateArn).toBeUndefined();
    expect(res.githubSecrets).toEqual({
      AWS_ROLE_ARN: expect.stringContaining('my-react-web-production-github-fe-role'),
      AWS_S3_BUCKET: 'my-react-web',
      CLOUDFRONT_DISTRIBUTION_ID: 'E12345CF',
      VITE_API_KEY: 'test-vite-key',
    });
    expect(res.githubVariables).toEqual({
      AWS_REGION: 'ap-south-1',
      VITE_API_BASE_URL: 'https://api.example.com',
    });

    // Preserved existing bucket policy statement AND added OAC read permission
    const policy = mocks.getPutBucketPolicyDoc() as { Statement: Array<{ Sid?: string }> };
    expect(policy.Statement.some((s) => s.Sid === 'ExistingCustomStmt')).toBe(true);
    expect(policy.Statement.some((s) => s.Sid?.includes('AllowCloudFrontOAC_E12345CF'))).toBe(true);

    // CloudFront default certificate used when domain disabled
    const distCfg = mocks.getCreateDistributionConfig() as {
      ViewerCertificate?: { CloudFrontDefaultCertificate?: boolean };
    };
    expect(distCfg.ViewerCertificate?.CloudFrontDefaultCertificate).toBe(true);
  });

  it('attaches existing us-east-1 ACM certificate and Route 53 Alias when certificateMode=existing-us-east-1', async () => {
    const mocks = createMockClients();
    const clients = new AwsClientFactory(session, {
      s3: mocks.mockS3 as never,
      cloudFront: mocks.mockCf as never,
      acm: mocks.mockAcm as never,
      route53: mocks.mockR53 as never,
      iam: mocks.mockIam as never,
    });

    const orch = new ReactFrontendOrchestrator(clients, cfg);
    const certArn = 'arn:aws:acm:us-east-1:123456789012:certificate/issued-1';
    const res = await orch.provision({
      templateId: 'react-frontend-acme',
      appName: 'acme-web-app',
      environment: 'production',
      region: 'ap-south-1',
      accountId: '123456789012',
      s3: { bucketName: 'acme-web-app-prod', useExisting: false, versioning: true },
      cloudFront: { spaRoutingFallback: true },
      domain: {
        enabled: true,
        hostname: 'app.example.com',
        certificateMode: 'existing-us-east-1',
        existingAcmCertArn: certArn,
        route53HostedZoneId: '/hostedzone/Zacme1',
      },
      github: {
        repoUrlOrSlug: 'acme-corp/acme-web-app',
        sourceBranch: 'setup',
        targetBranch: 'main',
        createOidcRole: true,
      },
    });

    expect(res.acmCertificateArn).toBe(certArn);
    expect(res.dnsStatus).toContain('app.example.com -> d111111abcdef8.cloudfront.net');
    const distCfg = mocks.getCreateDistributionConfig() as {
      Aliases?: { Items?: string[] };
      ViewerCertificate?: { ACMCertificateArn?: string; SSLSupportMethod?: string };
    };
    expect(distCfg.Aliases?.Items).toEqual(['app.example.com']);
    expect(distCfg.ViewerCertificate?.ACMCertificateArn).toBe(certArn);
    expect(distCfg.ViewerCertificate?.SSLSupportMethod).toBe('sni-only');
    expect(mocks.r53Changes.length).toBeGreaterThanOrEqual(1);
  });

  it('requests us-east-1 ACM certificate + validation CNAME without failing CloudFront creation when certificateMode=request-us-east-1', async () => {
    const mocks = createMockClients();
    const clients = new AwsClientFactory(session, {
      s3: mocks.mockS3 as never,
      cloudFront: mocks.mockCf as never,
      acm: mocks.mockAcm as never,
      route53: mocks.mockR53 as never,
      iam: mocks.mockIam as never,
    });

    const orch = new ReactFrontendOrchestrator(clients, cfg);
    const res = await orch.provision({
      templateId: 'react-frontend-acme',
      appName: 'acme-web-app',
      environment: 'production',
      region: 'ap-south-1',
      accountId: '123456789012',
      s3: { bucketName: 'acme-web-app-prod', useExisting: false, versioning: true },
      cloudFront: { spaRoutingFallback: true },
      domain: {
        enabled: true,
        hostname: 'app.example.com',
        certificateMode: 'request-us-east-1',
        route53HostedZoneId: '/hostedzone/Zacme1',
      },
      github: {
        repoUrlOrSlug: 'acme-corp/acme-web-app',
        sourceBranch: 'setup',
        targetBranch: 'main',
        createOidcRole: true,
      },
    });

    expect(res.acmCertificateArn).toBe('arn:aws:acm:us-east-1:123456789012:certificate/new-req-1');
    expect(res.acmValidationRecords?.[0]?.recordName).toBe('_abc.app.example.com.');
    // Pending ACM cert uses CloudFrontDefaultCertificate so CloudFront creation succeeds immediately
    const distCfg = mocks.getCreateDistributionConfig() as {
      ViewerCertificate?: { CloudFrontDefaultCertificate?: boolean };
    };
    expect(distCfg.ViewerCertificate?.CloudFrontDefaultCertificate).toBe(true);
  });

  it('serves GET /api/react-frontend/bootstrap, POST /api/react-frontend/provision, and valid dashboard JS', async () => {
    const mocks = createMockClients();
    const clients = new AwsClientFactory(session, {
      s3: mocks.mockS3 as never,
      cloudFront: mocks.mockCf as never,
      acm: mocks.mockAcm as never,
      route53: mocks.mockR53 as never,
      iam: mocks.mockIam as never,
    });

    const ctx = {
      session,
      clients,
      configManager: cfg,
      blueprintManager: new BlueprintManager(cfg),
      logger: new AppLogger(cfg),
    };

    const bootRes = await handleBlueGreenAndGitHubRoutes(
      ctx,
      'GET',
      new URL('http://127.0.0.1:4310/api/react-frontend/bootstrap'),
      '',
    );
    expect(bootRes?.statusCode).toBe(200);
    const bootData = JSON.parse(bootRes!.body) as {
      s3Buckets: Array<{ name: string }>;
      usEast1Certificates: Array<{ arn: string; status: string }>;
      presets: Array<{ id: string }>;
    };
    expect(bootData.s3Buckets[0]?.name).toBe('existing-fe-bucket');
    expect(bootData.usEast1Certificates[0]?.status).toBe('ISSUED');
    expect(bootData.presets.some((p) => p.id === 'react-frontend-no-domain')).toBe(true);
    expect(bootData.presets.length).toBeGreaterThanOrEqual(2);

    const provRes = await handleBlueGreenAndGitHubRoutes(
      ctx,
      'POST',
      new URL('http://127.0.0.1:4310/api/react-frontend/provision'),
      JSON.stringify({
        templateId: 'react-frontend-no-domain',
        appName: 'web-ui',
        environment: 'production',
        region: 'ap-south-1',
        s3: { bucketName: 'web-ui-bucket', useExisting: false, versioning: true },
        cloudFront: { spaRoutingFallback: true },
        domain: { enabled: false, certificateMode: 'none' },
        github: {
          repoUrlOrSlug: 'acme-corp/acme-web-app',
          sourceBranch: 'setup',
          targetBranch: 'main',
          createOidcRole: true,
        },
      }),
    );
    expect(provRes?.statusCode).toBe(201);

    // Ensure embedded browser JS compiles without syntax errors
    const clientJs = renderDashboardClientScript();
    expect(() => new Function(clientJs)).not.toThrow();
    expect(clientJs).toContain('viewReactFrontendGitHub');
    expect(clientJs).toContain('runRfSingleStepUi');
    expect(clientJs).toContain('runNextRfStepUi');
    expect(clientJs).toContain('validateRfDeploymentUi');
    expect(clientJs).toContain('runNextBpStageUi');
    expect(clientJs).toContain('validateBlueprintStackUi');
    expect(clientJs).toContain('runNextRdsStepUi');
    expect(clientJs).toContain('validateRdsEcsUi');
    expect(clientJs).toContain('createPrivateRdsUi');
  });

  it('supports one-by-one React Frontend steps with dependency guard and live validation', async () => {
    const cfg = new ConfigManager(tempDir);
    cfg.ensureInitialized();
    const state = {
      accountId: '123456789012',
      arn: 'arn:aws:iam::123456789012:user/admin',
      userId: 'AIDA123',
      region: 'ap-south-1',
      authMethod: 'named-profile' as const,
      credentials: async () => ({ accessKeyId: 'a', secretAccessKey: 'b' }),
    };
    const session = { requireActive: () => state } as unknown as AwsSession;
    const mocks = createMockClients();
    const clients = new AwsClientFactory(session, {
      s3: mocks.mockS3 as never,
      cloudFront: mocks.mockCf as never,
      acm: mocks.mockAcm as never,
      route53: mocks.mockR53 as never,
      iam: mocks.mockIam as never,
    });
    const orch = new ReactFrontendOrchestrator(clients, cfg);
    const baseCfg = {
      templateId: 'react-frontend-no-domain',
      appName: 'web-step-app',
      environment: 'production' as const,
      region: 'ap-south-1',
      accountId: '123456789012',
      s3: { bucketName: 'web-step-bucket', useExisting: false, versioning: true },
      cloudFront: { spaRoutingFallback: true },
      domain: { enabled: false, certificateMode: 'none' as const },
      github: {
        repoUrlOrSlug: 'acme-corp/acme-web-app',
        sourceBranch: 'setup',
        targetBranch: 'main',
        viteApiBaseUrl: 'https://api.example.com',
        createOidcRole: true,
      },
    };

    // Guard: S3 OAC policy refuses cleanly before CloudFront distribution ID exists
    await expect(orch.provisionStep('s3-policy', baseCfg, {})).rejects.toThrow(/Step 1c/);

    const r1 = await orch.provisionStep('s3', baseCfg, {});
    expect(r1.nextState.bucketName).toBe('web-step-bucket');

    const r2 = await orch.provisionStep('acm-cert', baseCfg, r1.nextState);
    expect(r2.nextState.acmCertificateArn).toBeUndefined();

    const r3 = await orch.provisionStep('cloudfront', baseCfg, r2.nextState);
    expect(r3.nextState.distributionId).toBe('E12345CF');

    const r4 = await orch.provisionStep('s3-policy', baseCfg, r3.nextState);
    expect(r4.nextState.s3PolicyApplied).toBe(true);

    const r5 = await orch.provisionStep('route53-dns', baseCfg, r4.nextState);
    expect(r5.nextState.dnsStatus).toContain('d111111abcdef8.cloudfront.net');

    const r6 = await orch.provisionStep('oidc-and-manifest', baseCfg, r5.nextState);
    expect(r6.result?.githubSecrets.CLOUDFRONT_DISTRIBUTION_ID).toBe('E12345CF');
    expect(r6.result?.githubSecrets.AWS_ROLE_ARN).toContain(
      'web-step-app-production-github-fe-role',
    );

    const report = await orch.validateDeployment({
      region: 'ap-south-1',
      bucketName: 'web-step-bucket',
      distributionId: 'E12345CF',
      fetchImpl: vi.fn(
        async () => new Response('<html></html>', { status: 200 }),
      ) as unknown as typeof fetch,
    });
    expect(report.ok).toBe(true);
    expect(report.checks.find((c) => c.id === 's3-bucket')?.status).toBe('pass');
    expect(report.checks.find((c) => c.id === 'cloudfront')?.status).toBe('pass');
    expect(report.checks.find((c) => c.id === 'http-probe')?.status).toBe('pass');
  });
});
