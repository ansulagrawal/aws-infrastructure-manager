import { randomUUID } from 'node:crypto';
import {
  CreateOpenIDConnectProviderCommand,
  CreateRoleCommand,
  GetRoleCommand,
  type IAMClient,
  ListOpenIDConnectProvidersCommand,
  PutRolePolicyCommand,
} from '@aws-sdk/client-iam';
import { DescribeInstanceInformationCommand } from '@aws-sdk/client-ssm';
import type { AwsClientFactory } from '../../aws/clients/client-factory.js';
import type { ConfigManager } from '../../config/config-manager.js';
import { type OrganizationOverrides, resolveOrgDefaults } from '../../config/org-defaults.js';
import type { StepTracker } from '../../core/step-tracker.js';
import { parseGitHubRepoInput } from '../../integrations/github-client.js';
import { SecurityGroupManager } from '../../networking/security-group-manager.js';
import { APPROVED_EC2_MANAGED_POLICIES } from '../../permissions/permission-presets.js';
import { AlbManager, suggestNextAvailablePriority } from '../../resources/alb/alb-manager.js';
import { Ec2Manager, type OsFamily } from '../../resources/ec2/ec2-manager.js';
import { EcrManager } from '../../resources/ecr/ecr-manager.js';
import { IamManager } from '../../resources/iam/iam-manager.js';
import {
  isZoneAuthoritativeForDomain,
  Route53Manager,
} from '../../resources/route53/route53-manager.js';
import { TargetGroupManager } from '../../resources/target-groups/target-group-manager.js';
import { classifyAwsError, ValidationError } from '../../utils/errors.js';

export interface BlueGreenEc2TemplateConfig {
  templateId: string;
  appName: string;
  environment: 'production' | 'staging' | 'development' | 'sandbox';
  region: string;
  accountId: string;
  domainName: string;
  /** Shared ALB ARN (e.g. shared-app-lb) */
  albArn: string;
  /** Listener ARN on the shared ALB (typically HTTPS :443) */
  listenerArn: string;
  existingListenerRuleArn?: string;
  listenerRulePriority?: number;
  /** Optional Route 53 Hosted Zone ID; if omitted, outputs external DNS instructions */
  route53HostedZoneId?: string;
  /** EC2 configuration */
  ec2: {
    existingInstanceId?: string;
    osFamily: OsFamily;
    amiId: string;
    instanceType: string;
    subnetId: string;
    keyName?: string;
    associatePublicIp: boolean;
    rootVolumeSizeGb: number;
    existingSecurityGroupId?: string;
    existingInstanceProfileNameOrArn?: string;
  };
  /** ECR configuration */
  ecr: {
    repositoryName: string;
    useExisting: boolean;
    imageTagMutability: 'MUTABLE' | 'IMMUTABLE';
  };
  /** Blue/Green Target Group & Container Ports matching deploy.yml */
  blueGreen: {
    bluePort: number;
    greenPort: number;
    containerPort: number;
    healthCheckPath: string;
    existingBlueTgArn?: string;
    existingGreenTgArn?: string;
  };
  /** GitHub Repository & OIDC Role */
  github: {
    repoUrlOrSlug: string;
    sourceBranch: string;
    targetBranch: string;
    existingAwsRoleArn?: string;
    createOidcRole: boolean;
  };
}

export interface ProvisionedBlueGreenResult {
  appName: string;
  domainName: string;
  region: string;
  accountId: string;
  ecrRepositoryName: string;
  ecrRepositoryUri: string;
  ec2InstanceId: string;
  securityGroupId: string;
  ec2IamProfile: string;
  blueTargetGroupArn: string;
  greenTargetGroupArn: string;
  listenerRuleArn: string;
  listenerRulePriority: number;
  awsRoleArn: string;
  dnsStatus: string;
  githubSecrets: {
    AWS_ROLE_ARN: string;
    AWS_REGION: string;
    AWS_ACCOUNT_ID: string;
    ECR_REPOSITORY: string;
    EC2_INSTANCE_ID: string;
    BLUE_TG_ARN: string;
    GREEN_TG_ARN: string;
    LISTENER_RULE_ARN: string;
  };
  githubVariables: {
    APP_NAME: string;
    BLUE_PORT: string;
    GREEN_PORT: string;
    CONTAINER_PORT: string;
    HEALTH_PATH: string;
  };
}

export interface BlueGreenPreset {
  id: string;
  label: string;
  description: string;
  defaults: Partial<BlueGreenEc2TemplateConfig> & {
    appName: string;
    domainName: string;
    githubRepo: string;
    preferredAlbName: string;
  };
}

export function getBuiltinBlueGreenPresets(
  orgOverrides?: OrganizationOverrides,
): BlueGreenPreset[] {
  const org = resolveOrgDefaults(orgOverrides);
  const slug = org.companySlug;
  return [
    {
      id: `${slug}-crm-api`,
      label: `${org.companyName} CRM Backend (${slug}-crm-api)`,
      description: `DotNet Blue/Green EC2 + ECR + ${org.sharedAlbName} -> crm.api.${org.baseDomain}`,
      defaults: {
        appName: `${slug}-crm-api`,
        domainName: `crm.api.${org.baseDomain}`,
        githubRepo: `https://github.com/${org.githubOrg}/${slug}-crm-api/tree/setup`,
        preferredAlbName: org.sharedAlbName,
        environment: 'production',
        region: 'ap-south-1',
        blueGreen: {
          bluePort: 5001,
          greenPort: 5002,
          containerPort: 80,
          healthCheckPath: '/health',
        },
      },
    },
    {
      id: `${slug}-core-api`,
      label: `${org.companyName} Core Backend (${slug}-core-api)`,
      description: `DotNet Blue/Green EC2 + ECR + ${org.sharedAlbName} -> api.${org.baseDomain}`,
      defaults: {
        appName: `${slug}-core-api`,
        domainName: `api.${org.baseDomain}`,
        githubRepo: `https://github.com/${org.githubOrg}/${slug}-core-api`,
        preferredAlbName: org.sharedAlbName,
        environment: 'production',
        region: 'ap-south-1',
        blueGreen: {
          bluePort: 5001,
          greenPort: 5002,
          containerPort: 80,
          healthCheckPath: '/health',
        },
      },
    },
    {
      id: 'dotnet-bluegreen-generic',
      label: 'Generic DotNet Blue/Green EC2 + ECR + ALB Template',
      description: 'Reusable template matching backend/dotnet/.github/workflows/deploy.yml',
      defaults: {
        appName: `${slug}-dotnet-api`,
        domainName: `api.${org.baseDomain}`,
        githubRepo: `${org.githubOrg}/${slug}-dotnet-api`,
        preferredAlbName: org.sharedAlbName,
        environment: 'production',
        region: 'ap-south-1',
        blueGreen: {
          bluePort: 5001,
          greenPort: 5002,
          containerPort: 80,
          healthCheckPath: '/health',
        },
      },
    },
    {
      id: 'php-bluegreen',
      label: 'PHP Blue/Green EC2 + ECR + ALB Template',
      description: 'Reusable PHP container Blue/Green EC2 + ECR + Shared ALB template (port 80)',
      defaults: {
        appName: `${slug}-php-api`,
        domainName: `php-api.${org.baseDomain}`,
        githubRepo: `${org.githubOrg}/${slug}-php-api`,
        preferredAlbName: org.sharedAlbName,
        environment: 'production',
        region: 'ap-south-1',
        blueGreen: {
          bluePort: 5001,
          greenPort: 5002,
          containerPort: 80,
          healthCheckPath: '/health',
        },
      },
    },
    {
      id: 'python-bluegreen',
      label: 'Python Blue/Green EC2 + ECR + ALB Template',
      description:
        'Reusable template matching backend/python/.github/workflows/deploy.yml (port 8000)',
      defaults: {
        appName: `${slug}-python-api`,
        domainName: `python-api.${org.baseDomain}`,
        githubRepo: `${org.githubOrg}/${slug}-python-api`,
        preferredAlbName: org.sharedAlbName,
        environment: 'production',
        region: 'ap-south-1',
        blueGreen: {
          bluePort: 5001,
          greenPort: 5002,
          containerPort: 8000,
          healthCheckPath: '/health',
        },
      },
    },
  ];
}

export const BUILTIN_BLUEGREEN_PRESETS = getBuiltinBlueGreenPresets();

export function buildDockerSsmBootstrapUserData(osFamily: OsFamily): string {
  if (osFamily === 'ubuntu') {
    return [
      '#!/bin/bash',
      'set -euo pipefail',
      'export DEBIAN_FRONTEND=noninteractive',
      'apt-get update -y',
      'apt-get install -y docker.io curl jq unzip',
      'systemctl enable --now docker',
      'usermod -aG docker ubuntu || true',
      'systemctl enable --now snap.amazon-ssm-agent.amazon-ssm-agent.service || systemctl enable --now amazon-ssm-agent || true',
    ].join('\n');
  }
  // Amazon Linux 2023 default (SSM agent preinstalled, dnf install docker)
  return [
    '#!/bin/bash',
    'set -euo pipefail',
    'dnf update -y',
    'dnf install -y docker jq',
    'systemctl enable --now docker',
    'usermod -aG docker ec2-user || true',
    'systemctl enable --now amazon-ssm-agent',
  ].join('\n');
}

export async function ensureGitHubOidcProvider(iam: IAMClient): Promise<string> {
  try {
    const list = await iam.send(new ListOpenIDConnectProvidersCommand({}));
    const existing = (list.OpenIDConnectProviderList ?? []).find((p) =>
      p.Arn?.includes('token.actions.githubusercontent.com'),
    );
    if (existing?.Arn) return existing.Arn;

    const created = await iam.send(
      new CreateOpenIDConnectProviderCommand({
        Url: 'https://token.actions.githubusercontent.com',
        ClientIDList: ['sts.amazonaws.com'],
        // Standard GitHub Actions OIDC root CA thumbprints
        ThumbprintList: [
          '6938fd4d98bab03faadb97b34396831e3780aea1',
          '1c58a3a8518e8759bf075b76b750d4f2df264fcd',
        ],
      }),
    );
    if (!created.OpenIDConnectProviderArn) {
      throw new Error('CreateOpenIDConnectProvider did not return an ARN.');
    }
    return created.OpenIDConnectProviderArn;
  } catch (error) {
    throw classifyAwsError(error, 'Ensure GitHub OIDC IAM Identity Provider');
  }
}

export async function createLeastPrivilegeGitHubDeployRole(options: {
  iam: IAMClient;
  accountId: string;
  region: string;
  roleName: string;
  owner: string;
  repo: string;
  ecrRepositoryName: string;
  ec2InstanceId: string;
  blueTgArn: string;
  greenTgArn: string;
  listenerRuleArn: string;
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
              StringEquals: {
                'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
              },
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
          Description: `Least-privilege GitHub Actions Blue/Green deploy role for ${options.owner}/${options.repo}`,
          AssumeRolePolicyDocument: JSON.stringify(trustPolicy),
        }),
      );
      roleArn = created.Role?.Arn;
    }

    const deployPolicy = {
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'AwsInfraMgr_EcrAuth',
          Effect: 'Allow',
          Action: ['ecr:GetAuthorizationToken'],
          Resource: '*',
        },
        {
          Sid: 'AwsInfraMgr_EcrRepoPush',
          Effect: 'Allow',
          Action: [
            'ecr:BatchCheckLayerAvailability',
            'ecr:GetDownloadUrlForLayer',
            'ecr:BatchGetImage',
            'ecr:PutImage',
            'ecr:InitiateLayerUpload',
            'ecr:UploadLayerPart',
            'ecr:CompleteLayerUpload',
            'ecr:BatchDeleteImage',
          ],
          Resource: `arn:aws:ecr:${options.region}:${options.accountId}:repository/${options.ecrRepositoryName}`,
        },
        {
          Sid: 'AwsInfraMgr_SsmDeployInstance',
          Effect: 'Allow',
          Action: ['ssm:SendCommand'],
          Resource: [
            `arn:aws:ec2:${options.region}:${options.accountId}:instance/${options.ec2InstanceId}`,
            `arn:aws:ssm:${options.region}::document/AWS-RunShellScript`,
          ],
        },
        {
          Sid: 'AwsInfraMgr_SsmInvocationStatus',
          Effect: 'Allow',
          Action: ['ssm:GetCommandInvocation'],
          Resource: '*',
        },
        {
          Sid: 'AwsInfraMgr_AlbBlueGreen',
          Effect: 'Allow',
          Action: [
            'elasticloadbalancing:DescribeRules',
            'elasticloadbalancing:ModifyRule',
            'elasticloadbalancing:RegisterTargets',
            'elasticloadbalancing:DeregisterTargets',
            'elasticloadbalancing:DescribeTargetHealth',
          ],
          Resource: '*',
          Condition: {
            StringEqualsIfExists: {
              'aws:RequestedRegion': options.region,
            },
          },
        },
      ],
    };

    await options.iam.send(
      new PutRolePolicyCommand({
        RoleName: options.roleName,
        PolicyName: 'AwsInfraMgr_BlueGreenGitHubDeploy',
        PolicyDocument: JSON.stringify(deployPolicy),
      }),
    );

    if (!roleArn) throw new Error('Failed to obtain GitHub deploy role ARN.');
    return roleArn;
  } catch (error) {
    throw classifyAwsError(error, `Create/update GitHub OIDC role ${options.roleName}`);
  }
}

export const BLUEGREEN_PROVISION_STEPS = [
  'Inspect Shared ALB & Listeners',
  'Provision / Reuse Dedicated ECR Repository',
  'Provision / Reuse Isolated EC2 Security Group',
  'Ensure EC2 IAM Instance Profile',
  'Launch / Reuse Dedicated EC2 Instance (Docker + SSM)',
  'Ensure Blue Target Group',
  'Ensure Green Target Group',
  'Configure Shared ALB Host-Header Weighted Listener Rule',
  'Configure Optional Route 53 Alias DNS Record',
  'Create GitHub OIDC Deploy Role & Save Manifest',
];

export type BlueGreenStepKey =
  | 'inspect-alb'
  | 'ecr'
  | 'sg-and-iam'
  | 'ec2'
  | 'target-groups'
  | 'alb-rule-and-dns'
  | 'oidc-and-manifest';

export const BLUEGREEN_ONE_BY_ONE_STEPS: Array<{
  key: BlueGreenStepKey;
  label: string;
  description: string;
}> = [
  {
    key: 'inspect-alb',
    label: '1a. Inspect ALB & Listener',
    description: 'Validate shared ALB, VPC ID, ALB Security Groups, and listener priority',
  },
  {
    key: 'ecr',
    label: '1b. ECR Repository',
    description: 'Create or reuse dedicated Amazon ECR repository',
  },
  {
    key: 'sg-and-iam',
    label: '1c. Security Group & IAM Role',
    description: 'Create isolated EC2 Security Group + SSM/ECR Instance Profile',
  },
  {
    key: 'ec2',
    label: '1d. EC2 Docker + SSM Host',
    description: 'Launch or reuse dedicated EC2 instance with Docker & SSM agent',
  },
  {
    key: 'target-groups',
    label: '1e. Blue & Green Target Groups',
    description: 'Create or reuse Blue (5001) & Green (5002) HTTP Target Groups',
  },
  {
    key: 'alb-rule-and-dns',
    label: '1f. ALB Rule & Route 53 DNS',
    description: 'Wire host-header weighted ALB listener rule & optional Route 53 Alias',
  },
  {
    key: 'oidc-and-manifest',
    label: '1g. GitHub OIDC Role & Manifest',
    description: 'Create scoped GitHub Actions OIDC deploy role & save deployment manifest',
  },
];

export interface BlueGreenStepState {
  vpcId?: string;
  albName?: string;
  albDnsName?: string;
  albCanonicalHostedZoneId?: string;
  albSgIds?: string[];
  existingRulesCount?: number;
  suggestedRulePriority?: number;
  ecrRepositoryName?: string;
  ecrRepositoryUri?: string;
  securityGroupId?: string;
  ec2IamProfile?: string;
  ec2InstanceId?: string;
  blueTgArn?: string;
  blueTgName?: string;
  greenTgArn?: string;
  greenTgName?: string;
  listenerRuleArn?: string;
  listenerRulePriority?: number;
  dnsStatus?: string;
  awsRoleArn?: string;
}

export interface BlueGreenValidationCheck {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface BlueGreenValidationReport {
  ok: boolean;
  summary: string;
  checks: BlueGreenValidationCheck[];
}

async function runTracked<T>(
  tracker: StepTracker | undefined,
  stepName: string,
  fn: () => Promise<T>,
  describeResult?: (result: T) => string | undefined,
): Promise<T> {
  return tracker ? tracker.runStep(stepName, fn, describeResult) : fn();
}

export class BlueGreenEc2Orchestrator {
  constructor(
    private readonly clients: AwsClientFactory,
    private readonly configManager: ConfigManager,
  ) {}

  public async reconfigure(
    config: {
      appName: string;
      domainName: string;
      region: string;
      accountId: string;
      albArn?: string;
      route53HostedZoneId?: string;
      ec2InstanceId?: string;
      blueTargetGroupArn: string;
      greenTargetGroupArn: string;
      listenerRuleArn: string;
      bluePort?: number;
      greenPort?: number;
      blueWeight?: number;
      greenWeight?: number;
      healthCheckPath: string;
    },
    tracker?: StepTracker,
  ): Promise<{
    listenerRuleArn: string;
    blueTargetGroupArn: string;
    greenTargetGroupArn: string;
    dnsStatus: string;
  }> {
    const region = config.region;
    const albMgr = new AlbManager(this.clients.elbv2(region));
    const tgMgr = new TargetGroupManager(this.clients.elbv2(region));
    const r53Mgr = new Route53Manager(this.clients.route53());

    await runTracked(
      tracker,
      'Update Blue & Green Target Group Health Checks',
      async () => {
        await tgMgr.updateHealthCheck(config.blueTargetGroupArn, {
          healthCheckPath: config.healthCheckPath,
        });
        await tgMgr.updateHealthCheck(config.greenTargetGroupArn, {
          healthCheckPath: config.healthCheckPath,
        });
        if (config.ec2InstanceId) {
          await tgMgr.registerTargets(config.blueTargetGroupArn, [
            { id: config.ec2InstanceId, port: config.bluePort ?? 5001 },
          ]);
        }
      },
      () => `Health path=${config.healthCheckPath}`,
    );

    const rule = await runTracked(
      tracker,
      'Modify Shared ALB Host-Header & Blue/Green Weights',
      () =>
        albMgr.modifyWeightedForwardListenerRule({
          ruleArn: config.listenerRuleArn,
          hostHeaders: [config.domainName],
          blueTargetGroupArn: config.blueTargetGroupArn,
          greenTargetGroupArn: config.greenTargetGroupArn,
          blueWeight: config.blueWeight ?? 100,
          greenWeight: config.greenWeight ?? 0,
        }),
      (r) => `Rule=${r.RuleArn ?? config.listenerRuleArn}, host=${config.domainName}`,
    );

    const dnsStatus = await runTracked(
      tracker,
      'Update Optional Route 53 Alias DNS Record',
      async () => {
        if (!config.albArn) return `DNS unchanged for ${config.domainName}`;
        const albInfo = await albMgr.inspectLoadBalancer(config.albArn);
        const alb = albInfo.loadBalancer;
        if (config.route53HostedZoneId && alb.DNSName && alb.CanonicalHostedZoneId) {
          const zones = await r53Mgr.listHostedZones();
          const zone = zones.find((z) => z.Id === config.route53HostedZoneId);
          if (zone?.Name && isZoneAuthoritativeForDomain(zone.Name, config.domainName)) {
            await r53Mgr.upsertAlbAliasRecord({
              hostedZoneId: zone.Id!,
              hostedZoneName: zone.Name,
              domainName: config.domainName,
              albDnsName: alb.DNSName,
              albCanonicalHostedZoneId: alb.CanonicalHostedZoneId,
            });
            return `Route 53 Alias A mapped: ${config.domainName} -> ${alb.DNSName}`;
          }
        }
        return `External DNS: point ${config.domainName} CNAME/ALIAS -> ${alb.DNSName ?? 'ALB'}`;
      },
      (s) => s,
    );

    tracker?.completeJob(`Updated ${config.appName} Blue/Green routing & health checks`);
    return {
      listenerRuleArn: rule.RuleArn ?? config.listenerRuleArn,
      blueTargetGroupArn: config.blueTargetGroupArn,
      greenTargetGroupArn: config.greenTargetGroupArn,
      dnsStatus,
    };
  }

  private async inspectSharedAlbInternal(config: BlueGreenEc2TemplateConfig) {
    const albMgr = new AlbManager(this.clients.elbv2(config.region));
    const info = await albMgr.inspectLoadBalancer(config.albArn);
    const lb = info.loadBalancer;
    const vpcId = lb.VpcId;
    if (!vpcId) {
      throw new ValidationError(`Shared ALB ${config.albArn} does not report a VPC ID.`);
    }
    const albSgIds = lb.SecurityGroups ?? [];
    if (albSgIds.length === 0) {
      throw new ValidationError(
        `Shared ALB ${lb.LoadBalancerName} has no attached Security Groups.`,
      );
    }
    const targetListener = info.listeners.find((l) => l.ListenerArn === config.listenerArn);
    if (!targetListener) {
      throw new ValidationError(
        `Listener ${config.listenerArn} was not found on ALB ${lb.LoadBalancerName}.`,
      );
    }
    const existingRules = info.rulesByListener[config.listenerArn] ?? [];
    const suggestedRulePriority =
      config.listenerRulePriority ?? suggestNextAvailablePriority(existingRules, 10);
    return { albInfo: info, alb: lb, vpcId, albSgIds, suggestedRulePriority };
  }

  private async ensureEcrInternal(config: BlueGreenEc2TemplateConfig) {
    const ecrMgr = new EcrManager(this.clients.ecr(config.region));
    let repo = config.ecr.useExisting
      ? await ecrMgr.getRepository(config.ecr.repositoryName)
      : null;
    if (!repo) {
      repo = await ecrMgr.createRepository({
        repositoryName: config.ecr.repositoryName,
        scanOnPush: true,
        imageTagMutability: config.ecr.imageTagMutability,
        encryptionType: 'AES256',
        keepLastTaggedCount: 30,
        tags: { Application: config.appName, Environment: config.environment },
      });
    }
    return repo;
  }

  private async ensureEc2SgInternal(
    config: BlueGreenEc2TemplateConfig,
    vpcId: string,
    albSgIds: string[],
    albName: string,
  ): Promise<string> {
    if (config.ec2.existingSecurityGroupId) return config.ec2.existingSecurityGroupId;
    const sgMgr = new SecurityGroupManager(this.clients.ec2(config.region));
    return sgMgr.createSecurityGroup({
      groupName: `${config.appName}-${config.environment}-ec2-sg`,
      description: `Isolated Blue/Green ports (${config.blueGreen.bluePort}, ${config.blueGreen.greenPort}) from ${albName}`,
      vpcId,
      ingressRules: albSgIds.flatMap((albSg) => [
        {
          protocol: 'tcp' as const,
          fromPort: config.blueGreen.bluePort,
          toPort: config.blueGreen.bluePort,
          sourceSecurityGroupId: albSg,
          description: `Blue slot from ${albName}`,
        },
        {
          protocol: 'tcp' as const,
          fromPort: config.blueGreen.greenPort,
          toPort: config.blueGreen.greenPort,
          sourceSecurityGroupId: albSg,
          description: `Green slot from ${albName}`,
        },
      ]),
      tags: { Application: config.appName, Environment: config.environment },
    });
  }

  private async ensureEc2ProfileInternal(config: BlueGreenEc2TemplateConfig): Promise<string> {
    let profile = config.ec2.existingInstanceProfileNameOrArn;
    if (profile) return profile;
    const iamMgr = new IamManager(this.clients.iam());
    const roleName = `${config.appName}-${config.environment}-ec2-role`.slice(0, 64);
    const existingRole = await iamMgr.getRole(roleName);
    if (existingRole?.Arn) {
      return roleName;
    }
    const createdRole = await iamMgr.createServiceRole({
      roleName,
      servicePrincipal: 'ec2.amazonaws.com',
      description: `SSM + ECR pull role for ${config.appName}`,
      managedPolicyArns: [
        APPROVED_EC2_MANAGED_POLICIES[0]!.arn,
        APPROVED_EC2_MANAGED_POLICIES[2]!.arn,
      ],
      createInstanceProfile: true,
      tags: { Application: config.appName, Environment: config.environment },
    });
    profile = createdRole.instanceProfileArn ?? roleName;
    return profile;
  }

  private async ensureEc2Internal(
    config: BlueGreenEc2TemplateConfig,
    sgId: string,
    ec2Profile: string,
  ): Promise<string> {
    if (config.ec2.existingInstanceId) return config.ec2.existingInstanceId;
    const ec2Mgr = new Ec2Manager(this.clients.ec2(config.region));
    const launched = await ec2Mgr.launchInstances({
      name: `${config.appName}-${config.environment}`,
      environment: config.environment,
      amiId: config.ec2.amiId,
      instanceType: config.ec2.instanceType,
      keyName: config.ec2.keyName,
      minCount: 1,
      maxCount: 1,
      subnetId: config.ec2.subnetId,
      associatePublicIpAddress: config.ec2.associatePublicIp,
      securityGroupIds: [sgId],
      iamInstanceProfileArnOrName: ec2Profile,
      rootVolume: {
        deviceName: '/dev/xvda',
        sizeGb: config.ec2.rootVolumeSizeGb,
        volumeType: 'gp3',
        encrypted: true,
        deleteOnTermination: true,
      },
      detailedMonitoring: config.environment === 'production',
      userData: buildDockerSsmBootstrapUserData(config.ec2.osFamily),
      tags: { Application: config.appName, Domain: config.domainName },
    });
    const instanceId = launched[0]?.InstanceId;
    if (!instanceId) {
      throw new Error('EC2 launch did not return an InstanceId.');
    }
    return instanceId;
  }

  private async ensureTargetGroupInternal(
    config: BlueGreenEc2TemplateConfig,
    vpcId: string,
    slot: 'blue' | 'green',
  ): Promise<{ name: string; arn: string }> {
    const name = `${config.appName}-${slot}-tg`.replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 32);
    const existingArn =
      slot === 'blue' ? config.blueGreen.existingBlueTgArn : config.blueGreen.existingGreenTgArn;
    if (existingArn) {
      return { name, arn: existingArn };
    }
    const tgMgr = new TargetGroupManager(this.clients.elbv2(config.region));
    const port = slot === 'blue' ? config.blueGreen.bluePort : config.blueGreen.greenPort;
    const tg = await tgMgr.createTargetGroup({
      name,
      vpcId,
      port,
      protocol: 'HTTP',
      targetType: 'instance',
      healthCheckPath: config.blueGreen.healthCheckPath,
      tags: { Application: config.appName, Slot: slot },
    });
    return { name, arn: tg.TargetGroupArn! };
  }

  private async configureListenerRuleInternal(
    config: BlueGreenEc2TemplateConfig,
    blueTgArn: string,
    greenTgArn: string,
    rulePriority: number,
  ): Promise<string> {
    const albMgr = new AlbManager(this.clients.elbv2(config.region));
    if (config.existingListenerRuleArn) {
      const modified = await albMgr.modifyWeightedForwardListenerRule({
        ruleArn: config.existingListenerRuleArn,
        hostHeaders: [config.domainName],
        blueTargetGroupArn: blueTgArn,
        greenTargetGroupArn: greenTgArn,
        blueWeight: 100,
        greenWeight: 0,
      });
      return modified.RuleArn ?? config.existingListenerRuleArn;
    }
    const rule = await albMgr.addWeightedForwardListenerRule({
      listenerArn: config.listenerArn,
      priority: rulePriority,
      hostHeaders: [config.domainName],
      blueTargetGroupArn: blueTgArn,
      greenTargetGroupArn: greenTgArn,
      blueWeight: 100,
      greenWeight: 0,
    });
    return rule.RuleArn!;
  }

  private async configureDnsInternal(
    config: BlueGreenEc2TemplateConfig,
    albDnsName?: string,
    albCanonicalZoneId?: string,
  ): Promise<string> {
    let status = `External DNS: point ${config.domainName} CNAME/ALIAS -> ${albDnsName ?? 'ALB'}`;
    if (config.route53HostedZoneId && albDnsName && albCanonicalZoneId) {
      const r53Mgr = new Route53Manager(this.clients.route53());
      const zones = await r53Mgr.listHostedZones();
      const zone = zones.find((z) => z.Id === config.route53HostedZoneId);
      if (zone?.Name && isZoneAuthoritativeForDomain(zone.Name, config.domainName)) {
        await r53Mgr.upsertAlbAliasRecord({
          hostedZoneId: zone.Id!,
          hostedZoneName: zone.Name,
          domainName: config.domainName,
          albDnsName,
          albCanonicalHostedZoneId: albCanonicalZoneId,
        });
        status = `Route 53 Alias A mapped: ${config.domainName} -> ${albDnsName}`;
      }
    }
    return status;
  }

  private async createOidcAndSaveManifestInternal(
    config: BlueGreenEc2TemplateConfig,
    deps: {
      albName?: string;
      albDnsName?: string;
      ecrRepoName: string;
      ecrRepoArn?: string;
      ecrRepoUri?: string;
      sgId?: string;
      ec2InstanceId: string;
      blueTgArn: string;
      blueTgName: string;
      greenTgArn: string;
      greenTgName: string;
      listenerRuleArn: string;
    },
  ): Promise<string> {
    const parsedRepo = parseGitHubRepoInput(config.github.repoUrlOrSlug);
    let roleArn = config.github.existingAwsRoleArn ?? '';
    if (config.github.createOidcRole || !roleArn) {
      const ghRoleName = `${config.appName}-${config.environment}-github-deploy-role`.slice(0, 64);
      roleArn = await createLeastPrivilegeGitHubDeployRole({
        iam: this.clients.iam(),
        accountId: config.accountId,
        region: config.region,
        roleName: ghRoleName,
        owner: parsedRepo.owner,
        repo: parsedRepo.repo,
        ecrRepositoryName: deps.ecrRepoName,
        ec2InstanceId: deps.ec2InstanceId,
        blueTgArn: deps.blueTgArn,
        greenTgArn: deps.greenTgArn,
        listenerRuleArn: deps.listenerRuleArn,
      });
    }

    const now = new Date().toISOString();
    if (config.albArn) {
      this.configManager.registerSharedResource({
        resourceId: config.albArn,
        arn: config.albArn,
        type: 'alb',
        name: deps.albName,
        accountId: config.accountId,
        region: config.region,
        dependents: [`${config.environment}/${config.appName}`],
        registeredAt: now,
      });
    }

    const resources = [
      {
        id: deps.ec2InstanceId,
        type: 'ec2' as const,
        ownership: 'application-managed' as const,
        shared: false,
        region: config.region,
      },
      {
        id: deps.ecrRepoName,
        arn: deps.ecrRepoArn,
        type: 'ecr' as const,
        ownership: 'application-managed' as const,
        shared: false,
        region: config.region,
      },
      ...(deps.sgId
        ? [
            {
              id: deps.sgId,
              type: 'security-group' as const,
              ownership: 'application-managed' as const,
              shared: false,
              region: config.region,
            },
          ]
        : []),
      {
        id: deps.blueTgArn,
        type: 'target-group' as const,
        name: deps.blueTgName,
        ownership: 'application-managed' as const,
        shared: false,
        region: config.region,
      },
      {
        id: deps.greenTgArn,
        type: 'target-group' as const,
        name: deps.greenTgName,
        ownership: 'application-managed' as const,
        shared: false,
        region: config.region,
      },
      {
        id: deps.listenerRuleArn,
        type: 'listener-rule' as const,
        ownership: 'application-managed' as const,
        shared: false,
        region: config.region,
      },
      ...(config.albArn
        ? [
            {
              id: config.albArn,
              type: 'alb' as const,
              name: deps.albName,
              ownership: 'reused-external' as const,
              shared: true,
              region: config.region,
            },
          ]
        : []),
    ];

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
      resources,
      endpoints: {
        albDnsName: deps.albDnsName,
        domainUrl: `https://${config.domainName}`,
        ecrRepositoryUri: deps.ecrRepoUri,
      },
      tags: {
        Application: config.appName,
        Environment: config.environment,
        Template: config.templateId,
      },
    });
    return roleArn;
  }

  public async provisionStep(
    stepKey: BlueGreenStepKey,
    config: BlueGreenEc2TemplateConfig,
    prevState: BlueGreenStepState = {},
    tracker?: StepTracker,
  ): Promise<{
    stepKey: BlueGreenStepKey;
    message: string;
    nextState: BlueGreenStepState;
    result?: ProvisionedBlueGreenResult;
  }> {
    const nextState: BlueGreenStepState = { ...prevState };

    const ensureAlbMetadata = async () => {
      if (nextState.vpcId && nextState.albSgIds?.length) return;
      const albMeta = await this.inspectSharedAlbInternal(config);
      nextState.vpcId = albMeta.vpcId;
      nextState.albSgIds = albMeta.albSgIds;
      nextState.albName = albMeta.alb.LoadBalancerName;
      nextState.albDnsName = albMeta.alb.DNSName;
      nextState.albCanonicalHostedZoneId = albMeta.alb.CanonicalHostedZoneId;
      nextState.suggestedRulePriority = albMeta.suggestedRulePriority;
      nextState.existingRulesCount = (
        albMeta.albInfo.rulesByListener[config.listenerArn] ?? []
      ).length;
    };

    if (stepKey === 'inspect-alb') {
      const albMeta = await runTracked(
        tracker,
        '1a. Inspect Shared ALB & Listener',
        () => this.inspectSharedAlbInternal(config),
        (r) => `ALB=${r.alb.LoadBalancerName ?? config.albArn}, VPC=${r.vpcId}`,
      );
      nextState.vpcId = albMeta.vpcId;
      nextState.albSgIds = albMeta.albSgIds;
      nextState.albName = albMeta.alb.LoadBalancerName;
      nextState.albDnsName = albMeta.alb.DNSName;
      nextState.albCanonicalHostedZoneId = albMeta.alb.CanonicalHostedZoneId;
      nextState.suggestedRulePriority = albMeta.suggestedRulePriority;
      nextState.existingRulesCount = (
        albMeta.albInfo.rulesByListener[config.listenerArn] ?? []
      ).length;
      tracker?.completeJob(`Step 1a complete (${nextState.albName ?? config.albArn})`);
      return {
        stepKey,
        message: `Inspected ALB ${nextState.albName ?? config.albArn} in VPC ${nextState.vpcId} (next priority ${nextState.suggestedRulePriority})`,
        nextState,
      };
    }

    if (stepKey === 'ecr') {
      const repo = await runTracked(
        tracker,
        '1b. Provision / Reuse Dedicated ECR Repository',
        () => this.ensureEcrInternal(config),
        (r) => r.repositoryName ?? config.ecr.repositoryName,
      );
      nextState.ecrRepositoryName = repo.repositoryName ?? config.ecr.repositoryName;
      nextState.ecrRepositoryUri = repo.repositoryUri ?? '';
      tracker?.completeJob(`Step 1b complete (ECR=${nextState.ecrRepositoryName})`);
      return {
        stepKey,
        message: `ECR repository ready: ${nextState.ecrRepositoryName}`,
        nextState,
      };
    }

    if (stepKey === 'sg-and-iam') {
      await ensureAlbMetadata();
      const sgId = await runTracked(
        tracker,
        '1c. Ensure Isolated EC2 Security Group & SSM/ECR IAM Profile',
        async () => {
          const sg = await this.ensureEc2SgInternal(
            config,
            nextState.vpcId!,
            nextState.albSgIds!,
            nextState.albName ?? config.albArn,
          );
          const profile = await this.ensureEc2ProfileInternal(config);
          nextState.securityGroupId = sg;
          nextState.ec2IamProfile = profile;
          return { sg, profile };
        },
        (r) => `SG=${r.sg}, Profile=${r.profile}`,
      );
      tracker?.completeJob(`Step 1c complete (SG=${sgId.sg})`);
      return {
        stepKey,
        message: `Security Group (${sgId.sg}) & Instance Profile (${sgId.profile}) ready.`,
        nextState,
      };
    }

    if (stepKey === 'ec2') {
      const sgId = config.ec2.existingSecurityGroupId || nextState.securityGroupId || '';
      const ec2Profile =
        config.ec2.existingInstanceProfileNameOrArn || nextState.ec2IamProfile || '';
      if (!config.ec2.existingInstanceId && (!sgId || !ec2Profile)) {
        throw new ValidationError(
          'Run Step 1c (Security Group & IAM Role) first, or select an existing Security Group and Instance Profile.',
        );
      }
      const instanceId = await runTracked(
        tracker,
        '1d. Launch / Reuse Dedicated EC2 Docker + SSM Instance',
        () => this.ensureEc2Internal(config, sgId, ec2Profile),
        (id) => `EC2=${id}`,
      );
      nextState.ec2InstanceId = instanceId;
      tracker?.completeJob(`Step 1d complete (EC2=${instanceId})`);
      return {
        stepKey,
        message: `EC2 instance ready: ${instanceId}`,
        nextState,
      };
    }

    if (stepKey === 'target-groups') {
      await ensureAlbMetadata();
      const tgs = await runTracked(
        tracker,
        '1e. Ensure Blue & Green Target Groups',
        async () => {
          const blue = await this.ensureTargetGroupInternal(config, nextState.vpcId!, 'blue');
          const green = await this.ensureTargetGroupInternal(config, nextState.vpcId!, 'green');
          return { blue, green };
        },
        (r) => `Blue=${r.blue.name}, Green=${r.green.name}`,
      );
      nextState.blueTgArn = tgs.blue.arn;
      nextState.blueTgName = tgs.blue.name;
      nextState.greenTgArn = tgs.green.arn;
      nextState.greenTgName = tgs.green.name;
      tracker?.completeJob(`Step 1e complete (${tgs.blue.name}, ${tgs.green.name})`);
      return {
        stepKey,
        message: `Blue (${tgs.blue.name}) & Green (${tgs.green.name}) Target Groups ready.`,
        nextState,
      };
    }

    if (stepKey === 'alb-rule-and-dns') {
      await ensureAlbMetadata();
      const blueTgArn = config.blueGreen.existingBlueTgArn || nextState.blueTgArn;
      const greenTgArn = config.blueGreen.existingGreenTgArn || nextState.greenTgArn;
      if (!blueTgArn || !greenTgArn) {
        throw new ValidationError(
          'Run Step 1e (Blue & Green Target Groups) first, or choose existing Blue and Green Target Groups.',
        );
      }
      const rulePriority = nextState.suggestedRulePriority ?? config.listenerRulePriority ?? 10;
      const out = await runTracked(
        tracker,
        '1f. Configure Weighted ALB Host-Header Rule & Route 53 DNS',
        async () => {
          const ruleArn = await this.configureListenerRuleInternal(
            config,
            blueTgArn,
            greenTgArn,
            rulePriority,
          );
          const dns = await this.configureDnsInternal(
            config,
            nextState.albDnsName,
            nextState.albCanonicalHostedZoneId,
          );
          return { ruleArn, dns };
        },
        (r) => `Rule=${r.ruleArn}`,
      );
      nextState.blueTgArn = blueTgArn;
      nextState.greenTgArn = greenTgArn;
      nextState.listenerRuleArn = out.ruleArn;
      nextState.listenerRulePriority = rulePriority;
      nextState.dnsStatus = out.dns;
      tracker?.completeJob(`Step 1f complete (Rule=${out.ruleArn})`);
      return {
        stepKey,
        message: `ALB Listener Rule configured & DNS: ${out.dns}`,
        nextState,
      };
    }

    // stepKey === 'oidc-and-manifest'
    await ensureAlbMetadata();
    const ecrRepoName = nextState.ecrRepositoryName || config.ecr.repositoryName;
    const ec2InstanceId = config.ec2.existingInstanceId || nextState.ec2InstanceId;
    const blueTgArn = config.blueGreen.existingBlueTgArn || nextState.blueTgArn;
    const greenTgArn = config.blueGreen.existingGreenTgArn || nextState.greenTgArn;
    const listenerRuleArn = config.existingListenerRuleArn || nextState.listenerRuleArn;

    if (!ec2InstanceId || !blueTgArn || !greenTgArn || !listenerRuleArn) {
      throw new ValidationError(
        'Missing prerequisite IDs for Step 1g (need EC2_INSTANCE_ID, BLUE_TG_ARN, GREEN_TG_ARN, and LISTENER_RULE_ARN from Steps 1d–1f or Card 5 overrides).',
      );
    }

    const awsRoleArn = await runTracked(
      tracker,
      '1g. Create GitHub OIDC Deploy Role & Save Local Manifest',
      () =>
        this.createOidcAndSaveManifestInternal(config, {
          albName: nextState.albName,
          albDnsName: nextState.albDnsName,
          ecrRepoName,
          ecrRepoUri: nextState.ecrRepositoryUri,
          sgId: config.ec2.existingSecurityGroupId || nextState.securityGroupId,
          ec2InstanceId,
          blueTgArn,
          blueTgName:
            nextState.blueTgName ??
            `${config.appName}-blue-tg`.replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 32),
          greenTgArn,
          greenTgName:
            nextState.greenTgName ??
            `${config.appName}-green-tg`.replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 32),
          listenerRuleArn,
        }),
      (arn) => `Role=${arn}`,
    );

    nextState.awsRoleArn = awsRoleArn;
    tracker?.completeJob(`Step 1g complete (Role=${awsRoleArn})`);

    const result: ProvisionedBlueGreenResult = {
      appName: config.appName,
      domainName: config.domainName,
      region: config.region,
      accountId: config.accountId,
      ecrRepositoryName: ecrRepoName,
      ecrRepositoryUri: nextState.ecrRepositoryUri ?? '',
      ec2InstanceId,
      securityGroupId: config.ec2.existingSecurityGroupId || nextState.securityGroupId || '',
      ec2IamProfile: config.ec2.existingInstanceProfileNameOrArn || nextState.ec2IamProfile || '',
      blueTargetGroupArn: blueTgArn,
      greenTargetGroupArn: greenTgArn,
      listenerRuleArn,
      listenerRulePriority: nextState.listenerRulePriority ?? config.listenerRulePriority ?? 10,
      awsRoleArn,
      dnsStatus: nextState.dnsStatus ?? `Configured for ${config.domainName}`,
      githubSecrets: {
        AWS_ROLE_ARN: awsRoleArn,
        AWS_REGION: config.region,
        AWS_ACCOUNT_ID: config.accountId,
        ECR_REPOSITORY: ecrRepoName,
        EC2_INSTANCE_ID: ec2InstanceId,
        BLUE_TG_ARN: blueTgArn,
        GREEN_TG_ARN: greenTgArn,
        LISTENER_RULE_ARN: listenerRuleArn,
      },
      githubVariables: {
        APP_NAME: config.appName,
        BLUE_PORT: String(config.blueGreen.bluePort),
        GREEN_PORT: String(config.blueGreen.greenPort),
        CONTAINER_PORT: String(config.blueGreen.containerPort),
        HEALTH_PATH: config.blueGreen.healthCheckPath,
      },
    };

    return {
      stepKey,
      message: `GitHub OIDC Role ready (${awsRoleArn}) and local deployment manifest saved. Proceed to Step 2.`,
      nextState,
      result,
    };
  }

  public async validateDeployment(
    input: {
      region: string;
      domainName?: string;
      healthCheckPath?: string;
      albArn?: string;
      listenerArn?: string;
      listenerRuleArn?: string;
      ec2InstanceId?: string;
      blueTgArn?: string;
      greenTgArn?: string;
      fetchImpl?: typeof fetch;
    },
    tracker?: StepTracker,
  ): Promise<BlueGreenValidationReport> {
    const checks: BlueGreenValidationCheck[] = [];
    const ec2Mgr = new Ec2Manager(this.clients.ec2(input.region));
    const tgMgr = new TargetGroupManager(this.clients.elbv2(input.region));
    const albMgr = new AlbManager(this.clients.elbv2(input.region));

    await runTracked(
      tracker,
      'Validate EC2 Instance & SSM Agent Online Status',
      async () => {
        if (!input.ec2InstanceId) {
          checks.push({
            id: 'ec2-ssm',
            label: 'EC2 & SSM Agent',
            status: 'warn',
            detail: 'EC2_INSTANCE_ID not filled yet.',
          });
          return 'skipped (no EC2 ID)';
        }
        const instances = await ec2Mgr.listInstances().catch(() => []);
        const inst = instances.find((i) => i.InstanceId === input.ec2InstanceId);
        let ssmStatus = 'unknown';
        try {
          const ssmOut = await this.clients.ssm(input.region).send(
            new DescribeInstanceInformationCommand({
              Filters: [{ Key: 'InstanceIds', Values: [input.ec2InstanceId] }],
            }),
          );
          ssmStatus = ssmOut.InstanceInformationList?.[0]?.PingStatus ?? 'Not Registered Yet';
        } catch {
          ssmStatus =
            'SSM status check unavailable (check ssm:DescribeInstanceInformation permission)';
        }
        const instState = inst?.State?.Name;
        const stateOk = instState === 'running';
        const ssmOnline = ssmStatus === 'Online';
        checks.push({
          id: 'ec2-ssm',
          label: 'EC2 & SSM Agent',
          status: stateOk && ssmOnline ? 'pass' : stateOk ? 'warn' : 'fail',
          detail: inst
            ? `Instance ${inst.InstanceId} is ${instState ?? 'unknown'} (private ${inst.PrivateIpAddress ?? '-'}, SSM: ${ssmStatus})`
            : `EC2 ${input.ec2InstanceId} not found in ${input.region}`,
        });
        return `${instState ?? 'missing'} / SSM=${ssmStatus}`;
      },
      (s) => s,
    );

    await runTracked(
      tracker,
      'Validate Blue & Green Target Group Health',
      async () => {
        const tgEntries: Array<{ slot: string; arn?: string }> = [
          { slot: 'Blue', arn: input.blueTgArn },
          { slot: 'Green', arn: input.greenTgArn },
        ];
        const summaryParts: string[] = [];
        for (const item of tgEntries) {
          if (!item.arn) {
            checks.push({
              id: `tg-${item.slot.toLowerCase()}`,
              label: `${item.slot} Target Group`,
              status: 'warn',
              detail: `${item.slot.toUpperCase()}_TG_ARN not filled yet.`,
            });
            continue;
          }
          const health = await tgMgr.inspectTargetHealth(item.arn).catch(() => []);
          const healthy = health.filter((t) => t.TargetHealth?.State === 'healthy').length;
          checks.push({
            id: `tg-${item.slot.toLowerCase()}`,
            label: `${item.slot} Target Group`,
            status: healthy > 0 ? 'pass' : health.length > 0 ? 'warn' : 'warn',
            detail:
              health.length === 0
                ? '0 targets registered yet (expected before first deploy.yml run or host deploy).'
                : `${healthy}/${health.length} target(s) healthy (${health.map((h) => `${h.Target?.Id ?? '?'}:${h.Target?.Port ?? '?'}=${h.TargetHealth?.State ?? 'unknown'}`).join(', ')})`,
          });
          summaryParts.push(`${item.slot}:${healthy}/${health.length}`);
        }
        return summaryParts.join(', ') || 'none checked';
      },
      (s) => s,
    );

    await runTracked(
      tracker,
      'Validate Shared ALB Host-Header Listener Rule',
      async () => {
        if (!input.albArn) {
          checks.push({
            id: 'alb-rule',
            label: 'ALB Listener Rule',
            status: 'warn',
            detail: 'Select a Shared ALB to inspect listener rule routing.',
          });
          return 'no ALB selected';
        }
        const info = await albMgr.inspectLoadBalancer(input.albArn);
        const allRules = Object.values(info.rulesByListener).flat();
        const rule = input.listenerRuleArn
          ? allRules.find((r) => r.RuleArn === input.listenerRuleArn)
          : undefined;
        const hosts = (rule?.Conditions ?? []).flatMap((c) => c.HostHeaderConfig?.Values ?? []);
        const ruleOk = Boolean(rule && (!input.domainName || hosts.includes(input.domainName)));
        checks.push({
          id: 'alb-rule',
          label: 'ALB Listener Rule',
          status: rule ? (ruleOk ? 'pass' : 'warn') : 'fail',
          detail: rule
            ? `Priority ${rule.Priority ?? '?'} active for host(s): ${hosts.join(', ') || '(any)'}`
            : `Listener rule ${input.listenerRuleArn ?? '(none)'} not found on ALB ${info.loadBalancer.LoadBalancerName}`,
        });
        return ruleOk ? 'rule active' : 'rule check needs attention';
      },
      (s) => s,
    );

    await runTracked(
      tracker,
      'Probe Live Domain Health Endpoint',
      async () => {
        if (!input.domainName) {
          checks.push({
            id: 'http-health',
            label: 'Live HTTP Health Probe',
            status: 'warn',
            detail: 'Domain / Host Header is empty.',
          });
          return 'skipped';
        }
        const path = input.healthCheckPath?.startsWith('/')
          ? input.healthCheckPath
          : `/${input.healthCheckPath ?? 'health'}`;
        const url = `https://${input.domainName.replace(/^https?:\/\//i, '')}${path}`;
        const doFetch = input.fetchImpl ?? fetch;
        try {
          const res = await doFetch(url, { signal: AbortSignal.timeout(5000) });
          const ok = res.status >= 200 && res.status < 400;
          checks.push({
            id: 'http-health',
            label: 'Live HTTP Health Probe',
            status: ok ? 'pass' : 'warn',
            detail: `${url} responded HTTP ${res.status}`,
          });
          return `HTTP ${res.status}`;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          checks.push({
            id: 'http-health',
            label: 'Live HTTP Health Probe',
            status: 'warn',
            detail: `${url} unreachable from local host (${msg}). Normal before DNS propagation or first CI/CD deploy.`,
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
    tracker?.completeJob(`Validation complete: ${summary}`);
    return {
      ok: failed === 0,
      summary,
      checks,
    };
  }

  public async provision(
    config: BlueGreenEc2TemplateConfig,
    tracker?: StepTracker,
  ): Promise<ProvisionedBlueGreenResult> {
    const region = config.region;
    // 1. Inspect shared ALB (e.g. shared-app-lb)
    const { albInfo, alb, vpcId, albSgIds, suggestedRulePriority } = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[0]!,
      () => this.inspectSharedAlbInternal(config),
      (res) => `ALB=${res.alb.LoadBalancerName ?? config.albArn}, VPC=${res.vpcId}`,
    );

    // 2. ECR Repository (dedicated per server)
    const ecrRepo = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[1]!,
      () => this.ensureEcrInternal(config),
      (repo) => repo.repositoryName ?? config.ecr.repositoryName,
    );

    // 3. Isolated EC2 Security Group allowing Blue & Green ports ONLY from shared ALB SG(s)
    const sgId = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[2]!,
      () =>
        this.ensureEc2SgInternal(config, vpcId, albSgIds, alb.LoadBalancerName ?? config.albArn),
      (id) => `SG=${id}`,
    );

    // 4. EC2 IAM Instance Profile (SSM + ECR ReadOnly)
    const ec2Profile = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[3]!,
      () => this.ensureEc2ProfileInternal(config),
      (p) => p,
    );

    // 5. Dedicated EC2 Instance with Docker + SSM bootstrap
    const ec2InstanceId = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[4]!,
      () => this.ensureEc2Internal(config, sgId, ec2Profile),
      (id) => `EC2=${id}`,
    );

    // 6. Dedicated Blue Target Group
    const blueTg = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[5]!,
      () => this.ensureTargetGroupInternal(config, vpcId, 'blue'),
      (tg) => tg.arn,
    );
    const blueTgName = blueTg.name;
    const blueTgArn = blueTg.arn;

    // 7. Dedicated Green Target Group
    const greenTg = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[6]!,
      () => this.ensureTargetGroupInternal(config, vpcId, 'green'),
      (tg) => tg.arn,
    );
    const greenTgName = greenTg.name;
    const greenTgArn = greenTg.arn;

    // 8. Weighted Forward Listener Rule on shared ALB (Blue=100, Green=0 initially)
    const rulePriority =
      config.listenerRulePriority ??
      suggestNextAvailablePriority(
        albInfo.rulesByListener[config.listenerArn] ?? [],
        suggestedRulePriority,
      );

    const listenerRuleArn = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[7]!,
      () => this.configureListenerRuleInternal(config, blueTgArn, greenTgArn, rulePriority),
      (arn) => `Rule=${arn} (host=${config.domainName})`,
    );

    // 9. Optional Route 53 Alias A Record for domainName -> shared ALB
    const dnsStatus = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[8]!,
      () => this.configureDnsInternal(config, alb.DNSName, alb.CanonicalHostedZoneId),
      (s) => s,
    );

    // 10. GitHub OIDC IAM Role & Local Manifest
    const ecrRepoName = ecrRepo.repositoryName ?? config.ecr.repositoryName;
    const awsRoleArn = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[9]!,
      () =>
        this.createOidcAndSaveManifestInternal(config, {
          albName: alb.LoadBalancerName,
          albDnsName: alb.DNSName,
          ecrRepoName,
          ecrRepoArn: ecrRepo.repositoryArn,
          ecrRepoUri: ecrRepo.repositoryUri,
          sgId,
          ec2InstanceId,
          blueTgArn,
          blueTgName,
          greenTgArn,
          greenTgName,
          listenerRuleArn,
        }),
      (arn) => `Role=${arn}`,
    );

    tracker?.completeJob(`Provisioned Blue/Green stack for ${config.appName}`);

    return {
      appName: config.appName,
      domainName: config.domainName,
      region,
      accountId: config.accountId,
      ecrRepositoryName: ecrRepoName,
      ecrRepositoryUri: ecrRepo.repositoryUri ?? '',
      ec2InstanceId,
      securityGroupId: sgId,
      ec2IamProfile: ec2Profile,
      blueTargetGroupArn: blueTgArn,
      greenTargetGroupArn: greenTgArn,
      listenerRuleArn,
      listenerRulePriority: rulePriority,
      awsRoleArn,
      dnsStatus,
      githubSecrets: {
        AWS_ROLE_ARN: awsRoleArn,
        AWS_REGION: region,
        AWS_ACCOUNT_ID: config.accountId,
        ECR_REPOSITORY: ecrRepoName,
        EC2_INSTANCE_ID: ec2InstanceId,
        BLUE_TG_ARN: blueTgArn,
        GREEN_TG_ARN: greenTgArn,
        LISTENER_RULE_ARN: listenerRuleArn,
      },
      githubVariables: {
        APP_NAME: config.appName,
        BLUE_PORT: String(config.blueGreen.bluePort),
        GREEN_PORT: String(config.blueGreen.greenPort),
        CONTAINER_PORT: String(config.blueGreen.containerPort),
        HEALTH_PATH: config.blueGreen.healthCheckPath,
      },
    };
  }
}
