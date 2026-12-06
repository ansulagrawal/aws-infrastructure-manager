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

export type ReactFrontendStepKey =
  | 's3'
  | 'acm-cert'
  | 'cloudfront'
  | 's3-policy'
  | 'route53-dns'
  | 'oidc-and-manifest';

export const REACT_FRONTEND_ONE_BY_ONE_STEPS: Array<{
  key: ReactFrontendStepKey;
  label: string;
  description: string;
}> = [
  {
    key: 's3',
    label: '1a. Private S3 Bucket',
    description: 'Create or reuse encrypted private S3 origin bucket (BlockPublicAccess)',
  },
  {
    key: 'acm-cert',
    label: '1b. us-east-1 ACM Cert',
    description: 'Validate existing or request new us-east-1 ACM TLS certificate (optional)',
  },
  {
    key: 'cloudfront',
    label: '1c. CloudFront + OAC',
    description: 'Create or reuse CloudFront Distribution with OAC & SPA fallback',
  },
  {
    key: 's3-policy',
    label: '1d. S3 OAC Bucket Policy',
    description: 'Merge AwsInfraMgr_AllowCloudFrontOAC statement onto S3 bucket policy',
  },
  {
    key: 'route53-dns',
    label: '1e. Route 53 Alias DNS',
    description: 'Map custom hostname Alias A/AAAA record -> CloudFront (optional)',
  },
  {
    key: 'oidc-and-manifest',
    label: '1f. GitHub OIDC Role',
    description: 'Create scoped S3 + CloudFront GitHub OIDC role & save manifest',
  },
];

export interface ReactFrontendStepState {
  bucketName?: string;
  bucketRegion?: string;
  acmCertificateArn?: string;
  acmValidationRecords?: ProvisionedReactFrontendResult['acmValidationRecords'];
  distributionId?: string;
  cloudFrontDomainName?: string;
  s3PolicyApplied?: boolean;
  dnsStatus?: string;
  awsRoleArn?: string;
}

export interface ReactFrontendValidationCheck {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface ReactFrontendValidationReport {
  ok: boolean;
  summary: string;
  checks: ReactFrontendValidationCheck[];
}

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

  private async ensureS3Internal(config: ReactFrontendTemplateConfig): Promise<string> {
    const s3Mgr = new S3Manager((r) => this.clients.s3(r));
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
  }

  private async resolveAcmInternal(config: ReactFrontendTemplateConfig): Promise<{
    acmCertificateArn?: string;
    acmValidationRecords?: ProvisionedReactFrontendResult['acmValidationRecords'];
  }> {
    const acmUsEast1 = new AcmManager(this.clients.acm('us-east-1'), 'us-east-1');
    const r53Mgr = new Route53Manager(this.clients.route53());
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
  }

  private async ensureCloudFrontInternal(
    config: ReactFrontendTemplateConfig,
    bucketRegion: string,
    acmCertificateArn?: string,
  ): Promise<{ distributionId: string; cloudFrontDomainName: string }> {
    const cfMgr = new CloudFrontManager(this.clients.cloudFront());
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
      acmCertificateArnUsEast1: canAttachCustomCertFallback(canAttachAliasNow, acmCertificateArn),
      spaRoutingFallback: config.cloudFront.spaRoutingFallback,
    });

    return {
      distributionId: dist.Id ?? '',
      cloudFrontDomainName: dist.DomainName ?? '',
    };
  }

  private async applyS3OacPolicyInternal(
    config: ReactFrontendTemplateConfig,
    distributionId: string,
  ): Promise<string> {
    if (!distributionId) return 'Skipped (no distributionId)';
    const s3Mgr = new S3Manager((r) => this.clients.s3(r));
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
  }

  private async configureDnsInternal(
    config: ReactFrontendTemplateConfig,
    cloudFrontDomainName: string,
    acmCertificateArn?: string,
  ): Promise<string> {
    const r53Mgr = new Route53Manager(this.clients.route53());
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
  }

  private async createOidcAndSaveManifestInternal(
    config: ReactFrontendTemplateConfig,
    deps: {
      bucketRegion: string;
      distributionId: string;
      cloudFrontDomainName: string;
      acmCertificateArn?: string;
    },
  ): Promise<string> {
    const parsedRepo = parseGitHubRepoInput(config.github.repoUrlOrSlug);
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
        distributionId: deps.distributionId,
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
          region: deps.bucketRegion,
        },
        ...(deps.acmCertificateArn
          ? [
              {
                id: deps.acmCertificateArn,
                arn: deps.acmCertificateArn,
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
            : `https://${deps.cloudFrontDomainName}`,
      },
      tags: {
        Application: config.appName,
        Environment: config.environment,
        Template: config.templateId,
        CloudFrontDistributionId: deps.distributionId,
      },
    });
    return roleArn;
  }

  public async provisionStep(
    stepKey: ReactFrontendStepKey,
    config: ReactFrontendTemplateConfig,
    prevState: ReactFrontendStepState = {},
    tracker?: StepTracker,
  ): Promise<{
    stepKey: ReactFrontendStepKey;
    message: string;
    nextState: ReactFrontendStepState;
    result?: ProvisionedReactFrontendResult;
  }> {
    const nextState: ReactFrontendStepState = { ...prevState };

    if (stepKey === 's3') {
      const reg = await runTracked(
        tracker,
        '1a. Create / Reuse Private S3 Bucket',
        () => this.ensureS3Internal(config),
        (r) => `${config.s3.bucketName} (${r})`,
      );
      nextState.bucketName = config.s3.bucketName;
      nextState.bucketRegion = reg;
      tracker?.completeJob(`Step 1a complete (S3=${config.s3.bucketName})`);
      return {
        stepKey,
        message: `Private S3 bucket ready: ${config.s3.bucketName} (${reg})`,
        nextState,
      };
    }

    if (stepKey === 'acm-cert') {
      const certRes = await runTracked(
        tracker,
        '1b. Resolve / Request us-east-1 ACM Certificate',
        () => this.resolveAcmInternal(config),
        (r) => r.acmCertificateArn ?? 'Default CloudFront TLS (none)',
      );
      nextState.acmCertificateArn = certRes.acmCertificateArn;
      nextState.acmValidationRecords = certRes.acmValidationRecords;
      tracker?.completeJob('Step 1b complete (ACM)');
      return {
        stepKey,
        message: certRes.acmCertificateArn
          ? `ACM certificate ready (${config.domain.certificateMode}): ${certRes.acmCertificateArn}`
          : 'No custom ACM certificate configured (CloudFront default TLS)',
        nextState,
      };
    }

    if (stepKey === 'cloudfront') {
      const s3Mgr = new S3Manager((r) => this.clients.s3(r));
      const bucketRegion =
        nextState.bucketRegion ??
        (await s3Mgr.getBucketRegion(config.s3.bucketName).catch(() => config.region));
      const cfOut = await runTracked(
        tracker,
        '1c. Create / Reuse CloudFront Distribution + OAC',
        () => this.ensureCloudFrontInternal(config, bucketRegion, nextState.acmCertificateArn),
        (r) => `${r.distributionId} (${r.cloudFrontDomainName})`,
      );
      nextState.bucketName = config.s3.bucketName;
      nextState.bucketRegion = bucketRegion;
      nextState.distributionId = cfOut.distributionId;
      nextState.cloudFrontDomainName = cfOut.cloudFrontDomainName;
      tracker?.completeJob(`Step 1c complete (CF=${cfOut.distributionId})`);
      return {
        stepKey,
        message: `CloudFront Distribution ready: ${cfOut.distributionId} (${cfOut.cloudFrontDomainName})`,
        nextState,
      };
    }

    if (stepKey === 's3-policy') {
      const distId = config.cloudFront.existingDistributionId || nextState.distributionId;
      if (!distId) {
        throw new ValidationError(
          'Run Step 1c (CloudFront + OAC) first or supply an existing CLOUDFRONT_DISTRIBUTION_ID.',
        );
      }
      const msg = await runTracked(
        tracker,
        '1d. Apply S3 Origin Access Control Bucket Policy',
        () => this.applyS3OacPolicyInternal(config, distId),
        (s) => s,
      );
      nextState.distributionId = distId;
      nextState.s3PolicyApplied = true;
      tracker?.completeJob(`Step 1d complete (${msg})`);
      return { stepKey, message: msg, nextState };
    }

    if (stepKey === 'route53-dns') {
      const cfDomain = nextState.cloudFrontDomainName || '';
      const distId = config.cloudFront.existingDistributionId || nextState.distributionId;
      let resolvedCfDomain = cfDomain;
      if (!resolvedCfDomain && distId) {
        const cfMgr = new CloudFrontManager(this.clients.cloudFront());
        const dist = await cfMgr.inspectDistribution(distId).catch(() => null);
        resolvedCfDomain = dist?.DomainName ?? '';
      }
      if (!resolvedCfDomain && config.domain.enabled && config.domain.hostname) {
        throw new ValidationError(
          'Run Step 1c (CloudFront + OAC) first so the CloudFront domain target is known for DNS mapping.',
        );
      }
      const dns = await runTracked(
        tracker,
        '1e. Map Optional Route 53 Alias DNS',
        () => this.configureDnsInternal(config, resolvedCfDomain, nextState.acmCertificateArn),
        (s) => s,
      );
      nextState.cloudFrontDomainName = resolvedCfDomain;
      nextState.dnsStatus = dns;
      tracker?.completeJob('Step 1e complete (DNS)');
      return { stepKey, message: dns, nextState };
    }

    // stepKey === 'oidc-and-manifest'
    const distId = config.cloudFront.existingDistributionId || nextState.distributionId;
    if (!distId || !config.s3.bucketName) {
      throw new ValidationError(
        'Missing S3 bucket or CloudFront distribution ID for Step 1f (run Steps 1a and 1c first, or enter existing values).',
      );
    }
    const bucketRegion = nextState.bucketRegion ?? config.region;
    const cfDomain = nextState.cloudFrontDomainName ?? '';
    const roleArn = await runTracked(
      tracker,
      '1f. Create GitHub OIDC Deploy Role & Save Manifest',
      () =>
        this.createOidcAndSaveManifestInternal(config, {
          bucketRegion,
          distributionId: distId,
          cloudFrontDomainName: cfDomain,
          acmCertificateArn: nextState.acmCertificateArn,
        }),
      (arn) => `Role=${arn}`,
    );
    nextState.awsRoleArn = roleArn;
    tracker?.completeJob(`Step 1f complete (Role=${roleArn})`);

    const result: ProvisionedReactFrontendResult = {
      appName: config.appName,
      region: config.region,
      accountId: config.accountId,
      s3BucketName: config.s3.bucketName,
      cloudFrontDistributionId: distId,
      cloudFrontDomainName: cfDomain,
      domainName: config.domain.enabled ? config.domain.hostname : undefined,
      acmCertificateArn: nextState.acmCertificateArn,
      acmValidationRecords: nextState.acmValidationRecords,
      dnsStatus: nextState.dnsStatus ?? `https://${cfDomain || distId}`,
      awsRoleArn: roleArn,
      githubSecrets: {
        AWS_ROLE_ARN: roleArn,
        AWS_S3_BUCKET: config.s3.bucketName,
        CLOUDFRONT_DISTRIBUTION_ID: distId,
        ...(config.github.viteApiKey ? { VITE_API_KEY: config.github.viteApiKey } : {}),
      },
      githubVariables: {
        AWS_REGION: config.region,
        ...(config.github.viteApiBaseUrl
          ? { VITE_API_BASE_URL: config.github.viteApiBaseUrl }
          : {}),
      },
    };
    return {
      stepKey,
      message: `React GitHub OIDC Role (${roleArn}) & manifest ready. Proceed to Step 2.`,
      nextState,
      result,
    };
  }

  public async validateDeployment(
    input: {
      region: string;
      bucketName?: string;
      distributionId?: string;
      domainName?: string;
      acmCertificateArn?: string;
      fetchImpl?: typeof fetch;
    },
    tracker?: StepTracker,
  ): Promise<ReactFrontendValidationReport> {
    const checks: ReactFrontendValidationCheck[] = [];
    const s3Mgr = new S3Manager((r) => this.clients.s3(r));
    const cfMgr = new CloudFrontManager(this.clients.cloudFront());

    await runTracked(
      tracker,
      'Validate Private S3 Bucket & OAC Policy',
      async () => {
        if (!input.bucketName) {
          checks.push({
            id: 's3-bucket',
            label: 'Private S3 Bucket',
            status: 'warn',
            detail: 'AWS_S3_BUCKET not filled yet.',
          });
          return 'skipped';
        }
        try {
          const info = await s3Mgr.inspectBucket(input.bucketName);
          const hasOacStmt = (info.policyDocument?.Statement ?? []).some((s) =>
            String(s.Sid ?? '').startsWith(`${MANAGED_SID_PREFIX}AllowCloudFrontOAC`),
          );
          const blockedPublic = Boolean(
            info.publicAccessBlock?.blockPublicAcls &&
              info.publicAccessBlock?.blockPublicPolicy &&
              info.publicAccessBlock?.restrictPublicBuckets,
          );
          checks.push({
            id: 's3-bucket',
            label: 'Private S3 & OAC Policy',
            status: hasOacStmt && blockedPublic ? 'pass' : 'warn',
            detail: `Bucket ${input.bucketName} (${info.region}); PublicAccessBlock=${blockedPublic ? 'on' : 'partial/off'}; OAC policy attached: ${hasOacStmt ? 'yes' : 'no'}`,
          });
          return hasOacStmt ? 'private + OAC ok' : 'missing OAC policy';
        } catch (err) {
          checks.push({
            id: 's3-bucket',
            label: 'Private S3 Bucket',
            status: 'fail',
            detail: `Failed inspecting bucket ${input.bucketName}: ${err instanceof Error ? err.message : String(err)}`,
          });
          return 'failed';
        }
      },
      (s) => s,
    );

    let cfDomain: string | undefined;
    await runTracked(
      tracker,
      'Validate CloudFront Distribution & OAC',
      async () => {
        if (!input.distributionId) {
          checks.push({
            id: 'cloudfront',
            label: 'CloudFront Distribution',
            status: 'warn',
            detail: 'CLOUDFRONT_DISTRIBUTION_ID not filled yet.',
          });
          return 'skipped';
        }
        try {
          const dist = await cfMgr.inspectDistribution(input.distributionId);
          cfDomain = dist.DomainName;
          const deployed = dist.Status === 'Deployed';
          checks.push({
            id: 'cloudfront',
            label: 'CloudFront Distribution',
            status: deployed ? 'pass' : 'warn',
            detail: `${input.distributionId} (${dist.DomainName ?? '-'}) status: ${dist.Status ?? 'Unknown'}`,
          });
          return dist.Status ?? 'unknown';
        } catch (err) {
          checks.push({
            id: 'cloudfront',
            label: 'CloudFront Distribution',
            status: 'fail',
            detail: `CloudFront distribution ${input.distributionId} check failed: ${err instanceof Error ? err.message : String(err)}`,
          });
          return 'failed';
        }
      },
      (s) => s,
    );

    if (input.acmCertificateArn) {
      await runTracked(
        tracker,
        'Validate us-east-1 ACM Certificate',
        async () => {
          try {
            const acmUsEast1 = new AcmManager(this.clients.acm('us-east-1'), 'us-east-1');
            const detail = await acmUsEast1.describeCertificate(input.acmCertificateArn!);
            const issued = detail.Status === 'ISSUED';
            checks.push({
              id: 'acm',
              label: 'us-east-1 ACM Certificate',
              status: issued ? 'pass' : 'warn',
              detail: `${detail.DomainName ?? input.acmCertificateArn} status: ${detail.Status}`,
            });
            return detail.Status ?? 'unknown';
          } catch (err) {
            checks.push({
              id: 'acm',
              label: 'us-east-1 ACM Certificate',
              status: 'warn',
              detail: `ACM check warning: ${err instanceof Error ? err.message : String(err)}`,
            });
            return 'warn';
          }
        },
        (s) => s,
      );
    }

    await runTracked(
      tracker,
      'Probe Frontend URL Availability',
      async () => {
        const host = input.domainName || cfDomain;
        if (!host) {
          checks.push({
            id: 'http-probe',
            label: 'Frontend HTTPS Probe',
            status: 'warn',
            detail: 'No custom domain or CloudFront domain known yet.',
          });
          return 'skipped';
        }
        const url = `https://${host.replace(/^https?:\/\//i, '')}/`;
        const doFetch = input.fetchImpl ?? fetch;
        try {
          const res = await doFetch(url, { signal: AbortSignal.timeout(5000) });
          const ok = res.status >= 200 && res.status < 400;
          checks.push({
            id: 'http-probe',
            label: 'Frontend HTTPS Probe',
            status: ok ? 'pass' : 'warn',
            detail: `${url} responded HTTP ${res.status}${res.status === 403 || res.status === 404 ? ' (build may not be uploaded to S3 yet)' : ''}`,
          });
          return `HTTP ${res.status}`;
        } catch (err) {
          checks.push({
            id: 'http-probe',
            label: 'Frontend HTTPS Probe',
            status: 'warn',
            detail: `${url} unreachable (${err instanceof Error ? err.message : String(err)}). Normal while DNS/CloudFront propagates.`,
          });
          return 'unreachable';
        }
      },
      (s) => s,
    );

    const failed = checks.filter((c) => c.status === 'fail').length;
    const passed = checks.filter((c) => c.status === 'pass').length;
    const warned = checks.filter((c) => c.status === 'warn').length;
    const summary = `${passed} passed, ${warned} warning(s), ${failed} failed`;
    tracker?.completeJob(`React frontend validation: ${summary}`);
    return { ok: failed === 0, summary, checks };
  }

  public async provision(
    config: ReactFrontendTemplateConfig,
    tracker?: StepTracker,
  ): Promise<ProvisionedReactFrontendResult> {
    // 1. Private S3 bucket (secure defaults: BlockPublicAccess=true, BucketOwnerEnforced)
    const bucketRegion = await runTracked(
      tracker,
      REACT_FRONTEND_PROVISION_STEPS[0]!,
      () => this.ensureS3Internal(config),
      (reg) => `${config.s3.bucketName} (${reg})`,
    );

    // 2. Optional ACM Certificate in us-east-1 (CloudFront requirement)
    const { acmCertificateArn, acmValidationRecords } = await runTracked(
      tracker,
      REACT_FRONTEND_PROVISION_STEPS[1]!,
      () => this.resolveAcmInternal(config),
      (r) =>
        r.acmCertificateArn
          ? `ACM=${r.acmCertificateArn} (${config.domain.certificateMode})`
          : 'Default CloudFront cert (no custom ACM)',
    );

    // 3. CloudFront Distribution (with S3 Origin Access Control)
    const { distributionId, cloudFrontDomainName } = await runTracked(
      tracker,
      REACT_FRONTEND_PROVISION_STEPS[2]!,
      () => this.ensureCloudFrontInternal(config, bucketRegion, acmCertificateArn),
      (r) => `${r.distributionId} (${r.cloudFrontDomainName})`,
    );

    // 4. Merge S3 Bucket Policy granting CloudFront OAC read access (preserving unrelated statements)
    await runTracked(
      tracker,
      REACT_FRONTEND_PROVISION_STEPS[3]!,
      () => this.applyS3OacPolicyInternal(config, distributionId),
      (s) => s,
    );

    // 5. Optional Domain Mapping (Route 53 Alias or External DNS Guidance)
    const dnsStatus = await runTracked(
      tracker,
      REACT_FRONTEND_PROVISION_STEPS[4]!,
      () => this.configureDnsInternal(config, cloudFrontDomainName, acmCertificateArn),
      (s) => s,
    );

    // 6. GitHub OIDC IAM Role & Local DeploymentManifest
    const awsRoleArn = await runTracked(
      tracker,
      REACT_FRONTEND_PROVISION_STEPS[5]!,
      () =>
        this.createOidcAndSaveManifestInternal(config, {
          bucketRegion,
          distributionId,
          cloudFrontDomainName,
          acmCertificateArn,
        }),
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
