import { randomUUID } from 'node:crypto';
import {
  CreateRoleCommand,
  GetRoleCommand,
  type IAMClient,
  PutRolePolicyCommand,
} from '@aws-sdk/client-iam';
import type { AwsClientFactory } from '../../aws/clients/client-factory.js';
import type { ConfigManager } from '../../config/config-manager.js';
import { type OrganizationOverrides, resolveOrgDefaults } from '../../config/org-defaults.js';
import type { StepTracker } from '../../core/step-tracker.js';
import { parseGitHubRepoInput } from '../../integrations/github-client.js';
import { MANAGED_SID_PREFIX } from '../../permissions/policy-generator.js';
import { AcmManager } from '../../resources/acm/acm-manager.js';
import {
  CLOUDFRONT_ALIAS_HOSTED_ZONE_ID,
  CloudFrontManager,
} from '../../resources/cloudfront/cloudfront-manager.js';
import {
  isZoneAuthoritativeForDomain,
  Route53Manager,
} from '../../resources/route53/route53-manager.js';
import { S3Manager } from '../../resources/s3/s3-manager.js';
import { classifyAwsError, ValidationError } from '../../utils/errors.js';
import { ensureGitHubOidcProvider } from '../bluegreen-ec2/bluegreen-ec2-orchestrator.js';

export type FrontendCertificateMode = 'none' | 'existing-us-east-1' | 'request-us-east-1';

export interface ReactFrontendPreset {
  id: string;
  label: string;
  description: string;
  defaults: {
    appName: string;
    environment: 'production' | 'staging' | 'development' | 'sandbox';
    region: string;
    bucketName: string;
    versioning: boolean;
    spaRoutingFallback: boolean;
    domainEnabled: boolean;
    hostname: string;
    certificateMode: FrontendCertificateMode;
    repoUrlOrSlug: string;
    sourceBranch: string;
    targetBranch: string;
    viteApiBaseUrl: string;
  };
}

export function getBuiltinReactFrontendPresets(
  orgOverrides?: OrganizationOverrides,
): ReactFrontendPreset[] {
  const org = resolveOrgDefaults(orgOverrides);
  const slug = org.companySlug;
  return [
    {
      id: `react-frontend-${slug}`,
      label: `React SPA S3 + CloudFront (${org.companyName} Web Template)`,
      description:
        'Private S3 + CloudFront OAC + Optional Domain & ACM cert matching frontend/react/.github/workflows/deploy.yml',
      defaults: {
        appName: `${slug}-web-app`,
        environment: 'production',
        region: 'ap-south-1',
        bucketName: `${slug}-web-app-prod`,
        versioning: true,
        spaRoutingFallback: true,
        domainEnabled: true,
        hostname: `app.${org.baseDomain}`,
        certificateMode: 'request-us-east-1',
        repoUrlOrSlug: `${org.githubOrg}/${slug}-web-app`,
        sourceBranch: 'setup',
        targetBranch: 'main',
        viteApiBaseUrl: `https://api.${org.baseDomain}`,
      },
    },
    {
      id: 'react-frontend-no-domain',
      label: 'React SPA S3 + CloudFront (No Custom Domain / Default Cert)',
      description:
        'Private S3 + CloudFront OAC using default *.cloudfront.net domain without custom certificate',
      defaults: {
        appName: `${slug}-react-web`,
        environment: 'production',
        region: 'ap-south-1',
        bucketName: `${slug}-react-web-prod`,
        versioning: true,
        spaRoutingFallback: true,
        domainEnabled: false,
        hostname: '',
        certificateMode: 'none',
        repoUrlOrSlug: `${org.githubOrg}/${slug}-react-web`,
        sourceBranch: 'setup',
        targetBranch: 'main',
        viteApiBaseUrl: `https://api.${org.baseDomain}`,
      },
    },
  ];
}

export const BUILTIN_REACT_FRONTEND_PRESETS = getBuiltinReactFrontendPresets();

export interface ReactFrontendTemplateConfig {
  templateId: string;
  appName: string;
  environment: 'production' | 'staging' | 'development' | 'sandbox';
  region: string;
  accountId: string;
  s3: {
    bucketName: string;
    useExisting: boolean;
    versioning: boolean;
  };
  cloudFront: {
    existingDistributionId?: string;
    spaRoutingFallback: boolean;
  };
  domain: {
    enabled: boolean;
    hostname?: string;
    certificateMode: FrontendCertificateMode;
    existingAcmCertArn?: string;
    route53HostedZoneId?: string;
  };
  github: {
    repoUrlOrSlug: string;
    sourceBranch: string;
    targetBranch: string;
    viteApiBaseUrl?: string;
    viteApiKey?: string;
    existingAwsRoleArn?: string;
    createOidcRole: boolean;
  };
}

export interface ProvisionedReactFrontendResult {
  appName: string;
  region: string;
  accountId: string;
  s3BucketName: string;
  cloudFrontDistributionId: string;
  cloudFrontDomainName: string;
  domainName?: string;
  acmCertificateArn?: string;
  acmValidationRecords?: Array<{
    domainName: string;
    recordName: string;
    recordType: string;
    recordValue: string;
  }>;
  dnsStatus: string;
  awsRoleArn: string;
  githubSecrets: {
    AWS_ROLE_ARN: string;
    AWS_S3_BUCKET: string;
    CLOUDFRONT_DISTRIBUTION_ID: string;
    VITE_API_KEY?: string;
  };
  githubVariables: {
    AWS_REGION: string;
    VITE_API_BASE_URL?: string;
  };
}

export async function createGitHubFrontendDeployRole(options: {
  iam: IAMClient;
  accountId: string;
  roleName: string;
  owner: string;
  repo: string;
  bucketName: string;
  distributionId: string;
}): Promise<string> {
  const oidcArn = await ensureGitHubOidcProvider(options.iam);

  try {
    const existing = await options.iam
      .send(new GetRoleCommand({ RoleName: options.roleName }))
      .catch(() => null);
    let roleArn = existing?.Role?.Arn;

    if (!roleArn) {
      const trustPolicy = {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Federated: oidcArn },
            Action: 'sts:AssumeRoleWithWebIdentity',
            Condition: {
              StringEquals: { 'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com' },
              StringLike: {
                'token.actions.githubusercontent.com:sub': `repo:${options.owner}/${options.repo}:*`,
              },
            },
          },
        ],
      };

      const created = await options.iam.send(
        new CreateRoleCommand({
          RoleName: options.roleName,
          Description: `Least-privilege GitHub OIDC deploy role for React S3+CloudFront (${options.owner}/${options.repo})`,
          AssumeRolePolicyDocument: JSON.stringify(trustPolicy),
        }),
      );
      roleArn = created.Role?.Arn;
    }

    const policy = {
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'AwsInfraMgr_S3SyncBucket',
          Effect: 'Allow',
          Action: ['s3:ListBucket'],
          Resource: `arn:aws:s3:::${options.bucketName}`,
        },
        {
          Sid: 'AwsInfraMgr_S3SyncObjects',
          Effect: 'Allow',
          Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
          Resource: `arn:aws:s3:::${options.bucketName}/*`,
        },
        {
          Sid: 'AwsInfraMgr_CloudFrontInvalidate',
          Effect: 'Allow',
          Action: ['cloudfront:CreateInvalidation', 'cloudfront:GetInvalidation'],
          Resource: `arn:aws:cloudfront::${options.accountId}:distribution/${options.distributionId}`,
        },
      ],
    };

    await options.iam.send(
      new PutRolePolicyCommand({
        RoleName: options.roleName,
        PolicyName: 'AwsInfraMgr_ReactS3CloudFrontDeploy',
        PolicyDocument: JSON.stringify(policy),
      }),
    );

    if (!roleArn) throw new Error('Failed to create GitHub frontend deploy role.');
    return roleArn;
  } catch (error) {
    throw classifyAwsError(error, `Create GitHub frontend role ${options.roleName}`);
  }
}

export const REACT_FRONTEND_PROVISION_STEPS = [
  'Create / Reuse Private S3 Bucket',
  'Configure Optional us-east-1 ACM Certificate',
  'Create / Reuse CloudFront Distribution with OAC',
  'Merge S3 Bucket Policy for CloudFront OAC',
  'Map Optional Custom Domain DNS Record',
  'Create GitHub OIDC Deploy Role & Save Manifest',
];

async function runTracked<T>(
  tracker: StepTracker | undefined,
  stepName: string,
  fn: () => Promise<T>,
  describeResult?: (result: T) => string | undefined,
): Promise<T> {
  return tracker ? tracker.runStep(stepName, fn, describeResult) : fn();
}

export class ReactFrontendOrchestrator {
  constructor(
    private readonly clients: AwsClientFactory,
    private readonly configManager: ConfigManager,
  ) {}

  public async updateDistributionDomainAndCert(
    config: {
      appName?: string;
      region: string;
      accountId: string;
      distributionId: string;
      s3BucketName?: string;
      spaRoutingFallback: boolean;
      domain: {
        enabled: boolean;
        hostname?: string;
        certificateMode: FrontendCertificateMode;
        existingAcmCertArn?: string;
        route53HostedZoneId?: string;
      };
    },
    tracker?: StepTracker,
  ): Promise<{
    distributionId: string;
    cloudFrontDomainName: string;
    domainName?: string;
    acmCertificateArn?: string;
    acmValidationRecords?: ProvisionedReactFrontendResult['acmValidationRecords'];
    dnsStatus: string;
  }> {
    const cfMgr = new CloudFrontManager(this.clients.cloudFront());
    const acmUsEast1 = new AcmManager(this.clients.acm('us-east-1'), 'us-east-1');
    const r53Mgr = new Route53Manager(this.clients.route53());
    const s3Mgr = new S3Manager((r) => this.clients.s3(r));

    const certOut = await runTracked(
      tracker,
      'Resolve / Validate or Request us-east-1 ACM Certificate',
      async () => {
        let certArn: string | undefined;
        let valRecs: ProvisionedReactFrontendResult['acmValidationRecords'];
        if (config.domain.enabled && config.domain.hostname) {
          if (config.domain.certificateMode === 'existing-us-east-1') {
            if (!config.domain.existingAcmCertArn) {
              throw new ValidationError(
                'Select an existing us-east-1 ACM certificate or switch Certificate Mode.',
              );
            }
            const detail = await acmUsEast1.describeCertificate(config.domain.existingAcmCertArn);
            acmUsEast1.validateCertificateForAlb(detail, 'us-east-1');
            certArn = config.domain.existingAcmCertArn;
          } else if (config.domain.certificateMode === 'request-us-east-1') {
            const req = await acmUsEast1.requestCertificate({
              domainName: config.domain.hostname,
              tags: config.appName ? { Application: config.appName } : undefined,
            });
            certArn = req.certificateArn;
            valRecs = req.validationRecords;
            if (config.domain.route53HostedZoneId) {
              const zones = await r53Mgr.listHostedZones();
              const zone = zones.find((z) => z.Id === config.domain.route53HostedZoneId);
              if (
                zone?.Id &&
                zone.Name &&
                isZoneAuthoritativeForDomain(zone.Name, config.domain.hostname)
              ) {
                for (const rec of req.validationRecords) {
                  await r53Mgr.upsertStandardRecord({
                    hostedZoneId: zone.Id,
                    hostedZoneName: zone.Name,
                    recordName: rec.recordName,
                    recordType: 'CNAME',
                    values: [rec.recordValue],
                  });
                }
              }
            }
          }
        }
        return { certArn, valRecs };
      },
      (r) => (r.certArn ? `ACM=${r.certArn}` : 'Default *.cloudfront.net certificate'),
    );

    const canAttachCustomCert =
      Boolean(config.domain.enabled && config.domain.hostname && certOut.certArn) &&
      config.domain.certificateMode === 'existing-us-east-1';

    const dist = await runTracked(
      tracker,
      'Update CloudFront Distribution Domain, Certificate & SPA Config',
      () =>
        cfMgr.updateS3SpaDistribution({
          distributionId: config.distributionId,
          aliases: canAttachCustomCert ? [config.domain.hostname!] : undefined,
          acmCertificateArnUsEast1: canAttachCustomCert ? certOut.certArn : undefined,
          spaRoutingFallback: config.spaRoutingFallback,
        }),
      (d) => `Dist=${d.Id ?? config.distributionId}, domain=${d.DomainName ?? ''}`,
    );

    const cloudFrontDomainName = dist.DomainName ?? '';
    const dnsStatus = await runTracked(
      tracker,
      'Update Bucket OAC Policy & Custom Domain DNS',
      async () => {
        if (config.s3BucketName) {
          const distArn = `arn:aws:cloudfront::${config.accountId}:distribution/${config.distributionId}`;
          await s3Mgr.mergeAndPutBucketPolicy(
            config.s3BucketName,
            {
              Version: '2012-10-17',
              Statement: [
                {
                  Sid: `${MANAGED_SID_PREFIX}AllowCloudFrontOAC_${config.distributionId}`,
                  Effect: 'Allow',
                  Principal: { Service: 'cloudfront.amazonaws.com' },
                  Action: ['s3:GetObject'],
                  Resource: `arn:aws:s3:::${config.s3BucketName}/*`,
                  Condition: { StringEquals: { 'AWS:SourceArn': distArn } },
                },
              ],
            },
            `${MANAGED_SID_PREFIX}AllowCloudFrontOAC`,
          );
        }

        let status = `CloudFront URL: https://${cloudFrontDomainName}`;
        if (config.domain.enabled && config.domain.hostname && cloudFrontDomainName) {
          if (config.domain.route53HostedZoneId) {
            const zones = await r53Mgr.listHostedZones();
            const zone = zones.find((z) => z.Id === config.domain.route53HostedZoneId);
            if (
              zone?.Id &&
              zone.Name &&
              isZoneAuthoritativeForDomain(zone.Name, config.domain.hostname)
            ) {
              await r53Mgr.upsertAlbAliasRecord({
                hostedZoneId: zone.Id,
                hostedZoneName: zone.Name,
                domainName: config.domain.hostname,
                albDnsName: cloudFrontDomainName,
                albCanonicalHostedZoneId: CLOUDFRONT_ALIAS_HOSTED_ZONE_ID,
                includeIpv6AAAA: true,
              });
              status = `Route 53 Alias A/AAAA mapped: ${config.domain.hostname} -> ${cloudFrontDomainName}`;
            }
          } else {
            status = `External DNS: point ${config.domain.hostname} CNAME -> ${cloudFrontDomainName}`;
          }
          if (config.domain.certificateMode === 'request-us-east-1' && certOut.certArn) {
            status += ` (us-east-1 ACM cert requested: ${certOut.certArn}; once ISSUED, re-run Update Distribution with Existing ACM mode)`;
          }
        }
        return status;
      },
      (s) => s,
    );

    tracker?.completeJob(`Updated CloudFront distribution ${config.distributionId}`);
    return {
      distributionId: dist.Id ?? config.distributionId,
      cloudFrontDomainName,
      domainName: config.domain.enabled ? config.domain.hostname : undefined,
      acmCertificateArn: certOut.certArn,
      acmValidationRecords: certOut.valRecs,
      dnsStatus,
    };
  }

  public async provision(
    config: ReactFrontendTemplateConfig,
    tracker?: StepTracker,
  ): Promise<ProvisionedReactFrontendResult> {
    const s3Mgr = new S3Manager((r) => this.clients.s3(r));
    const cfMgr = new CloudFrontManager(this.clients.cloudFront());
    const acmUsEast1 = new AcmManager(this.clients.acm('us-east-1'), 'us-east-1');
    const r53Mgr = new Route53Manager(this.clients.route53());

    // 1. Private S3 bucket (secure defaults: BlockPublicAccess=true, BucketOwnerEnforced)
    const bucketRegion = await runTracked(
      tracker,
      REACT_FRONTEND_PROVISION_STEPS[0]!,
      async () => {
        if (!config.s3.useExisting) {
          await s3Mgr.createBucket({
            bucketName: config.s3.bucketName,
            region: config.region,
            environment: config.environment,
            versioning: config.s3.versioning,
            encryption: 'AES256',
            blockPublicAccess: true,
            objectOwnership: 'BucketOwnerEnforced',
            tags: { Application: config.appName, Type: 'react-frontend' },
          });
        }
        return s3Mgr.getBucketRegion(config.s3.bucketName).catch(() => config.region);
      },
      (reg) => `${config.s3.bucketName} (${reg})`,
    );

    // 2. Optional ACM Certificate in us-east-1 (CloudFront requirement)
    const { acmCertificateArn, acmValidationRecords } = await runTracked(
      tracker,
      REACT_FRONTEND_PROVISION_STEPS[1]!,
      async () => {
        let certArn: string | undefined;
        let valRecs: ProvisionedReactFrontendResult['acmValidationRecords'];

        if (config.domain.enabled && config.domain.hostname) {
          if (config.domain.certificateMode === 'existing-us-east-1') {
            if (!config.domain.existingAcmCertArn) {
              throw new ValidationError(
                'Select an existing us-east-1 ACM certificate or choose No Certificate / Request New.',
              );
            }
            const detail = await acmUsEast1.describeCertificate(config.domain.existingAcmCertArn);
            acmUsEast1.validateCertificateForAlb(detail, 'us-east-1');
            certArn = config.domain.existingAcmCertArn;
          } else if (config.domain.certificateMode === 'request-us-east-1') {
            const req = await acmUsEast1.requestCertificate({
              domainName: config.domain.hostname,
              tags: { Application: config.appName },
            });
            certArn = req.certificateArn;
            valRecs = req.validationRecords;

            if (config.domain.route53HostedZoneId) {
              const zones = await r53Mgr.listHostedZones();
              const zone = zones.find((z) => z.Id === config.domain.route53HostedZoneId);
              if (
                zone?.Id &&
                zone.Name &&
                isZoneAuthoritativeForDomain(zone.Name, config.domain.hostname)
              ) {
                for (const rec of req.validationRecords) {
                  await r53Mgr.upsertStandardRecord({
                    hostedZoneId: zone.Id,
                    hostedZoneName: zone.Name,
                    recordName: rec.recordName,
                    recordType: 'CNAME',
                    values: [rec.recordValue],
                  });
                }
              }
            }
          }
        }
        return { acmCertificateArn: certArn, acmValidationRecords: valRecs };
      },
      (r) =>
        r.acmCertificateArn
          ? `ACM=${r.acmCertificateArn} (${config.domain.certificateMode})`
          : 'Default CloudFront cert (no custom ACM)',
    );

    // 3. CloudFront Distribution (with S3 Origin Access Control)
    const { distributionId, cloudFrontDomainName } = await runTracked(
      tracker,
      REACT_FRONTEND_PROVISION_STEPS[2]!,
      async () => {
        if (config.cloudFront.existingDistributionId) {
          const dist = await cfMgr.inspectDistribution(config.cloudFront.existingDistributionId);
          return {
            distributionId: config.cloudFront.existingDistributionId,
            cloudFrontDomainName: dist.DomainName ?? '',
          };
        }
        const oacId = await cfMgr.ensureS3OriginAccessControl(`${config.s3.bucketName}-oac`);
        const canAttachAliasNow =
          Boolean(config.domain.enabled && config.domain.hostname && acmCertificateArn) &&
          config.domain.certificateMode === 'existing-us-east-1';

        const dist = await cfMgr.createS3SpaDistribution({
          callerReference: `${config.appName}-${Date.now()}`,
          comment: `React frontend for ${config.appName} (${config.environment})`,
          bucketName: config.s3.bucketName,
          bucketRegion,
          originAccessControlId: oacId,
          aliases: canAttachAliasNow ? [config.domain.hostname!] : undefined,
          acmCertificateArnUsEast1: canAttachCustomCertFallback(
            canAttachAliasNow,
            acmCertificateArn,
          ),
          spaRoutingFallback: config.cloudFront.spaRoutingFallback,
        });

        return {
          distributionId: dist.Id ?? '',
          cloudFrontDomainName: dist.DomainName ?? '',
        };
      },
      (r) => `${r.distributionId} (${r.cloudFrontDomainName})`,
    );

    // 4. Merge S3 Bucket Policy granting CloudFront OAC read access (preserving unrelated statements)
    await runTracked(
      tracker,
      REACT_FRONTEND_PROVISION_STEPS[3]!,
      async () => {
        if (!distributionId) return 'Skipped (no distributionId)';
        const distArn = `arn:aws:cloudfront::${config.accountId}:distribution/${distributionId}`;
        await s3Mgr.mergeAndPutBucketPolicy(
          config.s3.bucketName,
          {
            Version: '2012-10-17',
            Statement: [
              {
                Sid: `${MANAGED_SID_PREFIX}AllowCloudFrontOAC_${distributionId}`,
                Effect: 'Allow',
                Principal: { Service: 'cloudfront.amazonaws.com' },
                Action: ['s3:GetObject'],
                Resource: `arn:aws:s3:::${config.s3.bucketName}/*`,
                Condition: {
                  StringEquals: {
                    'AWS:SourceArn': distArn,
                  },
                },
              },
            ],
          },
          `${MANAGED_SID_PREFIX}AllowCloudFrontOAC`,
        );
        return `Merged OAC policy for ${distributionId}`;
      },
      (s) => s,
    );

    // 5. Optional Domain Mapping (Route 53 Alias or External DNS Guidance)
    const dnsStatus = await runTracked(
      tracker,
      REACT_FRONTEND_PROVISION_STEPS[4]!,
      async () => {
        let status = `CloudFront default URL: https://${cloudFrontDomainName}`;
        if (config.domain.enabled && config.domain.hostname && cloudFrontDomainName) {
          if (config.domain.route53HostedZoneId) {
            const zones = await r53Mgr.listHostedZones();
            const zone = zones.find((z) => z.Id === config.domain.route53HostedZoneId);
            if (
              zone?.Id &&
              zone.Name &&
              isZoneAuthoritativeForDomain(zone.Name, config.domain.hostname)
            ) {
              await r53Mgr.upsertAlbAliasRecord({
                hostedZoneId: zone.Id,
                hostedZoneName: zone.Name,
                domainName: config.domain.hostname,
                albDnsName: cloudFrontDomainName,
                albCanonicalHostedZoneId: CLOUDFRONT_ALIAS_HOSTED_ZONE_ID,
                includeIpv6AAAA: true,
              });
              status = `Route 53 Alias A/AAAA mapped: ${config.domain.hostname} -> ${cloudFrontDomainName}`;
            }
          } else {
            status = `External DNS: point ${config.domain.hostname} CNAME -> ${cloudFrontDomainName}`;
          }
          if (config.domain.certificateMode === 'none') {
            status +=
              ' (No ACM certificate attached: CloudFront uses default *.cloudfront.net TLS; attach a us-east-1 ACM cert before serving custom HTTPS CNAME traffic)';
          } else if (config.domain.certificateMode === 'request-us-east-1') {
            status += ` (us-east-1 ACM cert requested: ${acmCertificateArn}; once ISSUED, add "${config.domain.hostname}" as an Alternate Domain Name on CloudFront)`;
          }
        }
        return status;
      },
      (s) => s,
    );

    // 6. GitHub OIDC IAM Role & Local DeploymentManifest
    const parsedRepo = parseGitHubRepoInput(config.github.repoUrlOrSlug);
    const awsRoleArn = await runTracked(
      tracker,
      REACT_FRONTEND_PROVISION_STEPS[5]!,
      async () => {
        let roleArn = config.github.existingAwsRoleArn ?? '';
        if (config.github.createOidcRole || !roleArn) {
          const roleName = `${config.appName}-${config.environment}-github-fe-role`.slice(0, 64);
          roleArn = await createGitHubFrontendDeployRole({
            iam: this.clients.iam(),
            accountId: config.accountId,
            roleName,
            owner: parsedRepo.owner,
            repo: parsedRepo.repo,
            bucketName: config.s3.bucketName,
            distributionId,
          });
        }

        const now = new Date().toISOString();
        this.configManager.saveDeployment({
          version: '1.0',
          deploymentId: randomUUID(),
          applicationName: config.appName,
          environment: config.environment,
          accountId: config.accountId,
          region: config.region,
          orchestrationMode: 'direct-sdk',
          status: 'deployed',
          createdAt: now,
          updatedAt: now,
          resources: [
            {
              id: config.s3.bucketName,
              arn: `arn:aws:s3:::${config.s3.bucketName}`,
              type: 's3',
              ownership: config.s3.useExisting ? 'reused-external' : 'application-managed',
              shared: false,
              region: bucketRegion,
            },
            ...(acmCertificateArn
              ? [
                  {
                    id: acmCertificateArn,
                    arn: acmCertificateArn,
                    type: 'acm-certificate' as const,
                    ownership: 'application-managed' as const,
                    shared: false,
                    region: 'us-east-1',
                  },
                ]
              : []),
          ],
          endpoints: {
            s3BucketName: config.s3.bucketName,
            domainUrl:
              config.domain.enabled && config.domain.hostname
                ? `https://${config.domain.hostname}`
                : `https://${cloudFrontDomainName}`,
          },
          tags: {
            Application: config.appName,
            Environment: config.environment,
            Template: config.templateId,
            CloudFrontDistributionId: distributionId,
          },
        });
        return roleArn;
      },
      (arn) => `Role=${arn}`,
    );

    tracker?.completeJob(`Provisioned React frontend ${config.appName}`);

    return {
      appName: config.appName,
      region: config.region,
      accountId: config.accountId,
      s3BucketName: config.s3.bucketName,
      cloudFrontDistributionId: distributionId,
      cloudFrontDomainName,
      domainName: config.domain.enabled ? config.domain.hostname : undefined,
      acmCertificateArn,
      acmValidationRecords,
      dnsStatus,
      awsRoleArn,
      githubSecrets: {
        AWS_ROLE_ARN: awsRoleArn,
        AWS_S3_BUCKET: config.s3.bucketName,
        CLOUDFRONT_DISTRIBUTION_ID: distributionId,
        ...(config.github.viteApiKey ? { VITE_API_KEY: config.github.viteApiKey } : {}),
      },
      githubVariables: {
        AWS_REGION: config.region,
        ...(config.github.viteApiBaseUrl
          ? { VITE_API_BASE_URL: config.github.viteApiBaseUrl }
          : {}),
      },
    };
  }
}

function canAttachCustomCertFallback(enabled: boolean, certArn?: string): string | undefined {
  return enabled ? certArn : undefined;
}
