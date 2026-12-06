import { randomUUID } from 'node:crypto';
import {
  CreateOpenIDConnectProviderCommand,
  CreateRoleCommand,
  GetRoleCommand,
  type IAMClient,
  ListOpenIDConnectProvidersCommand,
  PutRolePolicyCommand,
} from '@aws-sdk/client-iam';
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

  public async provision(
    config: BlueGreenEc2TemplateConfig,
    tracker?: StepTracker,
  ): Promise<ProvisionedBlueGreenResult> {
    const region = config.region;
    const albMgr = new AlbManager(this.clients.elbv2(region));
    const tgMgr = new TargetGroupManager(this.clients.elbv2(region));
    const ecrMgr = new EcrManager(this.clients.ecr(region));
    const ec2Mgr = new Ec2Manager(this.clients.ec2(region));
    const sgMgr = new SecurityGroupManager(this.clients.ec2(region));
    const iamMgr = new IamManager(this.clients.iam());
    const r53Mgr = new Route53Manager(this.clients.route53());

    // 1. Inspect shared ALB (e.g. shared-app-lb)
    const { albInfo, alb, vpcId, albSgIds } = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[0]!,
      async () => {
        const info = await albMgr.inspectLoadBalancer(config.albArn);
        const lb = info.loadBalancer;
        const vId = lb.VpcId;
        if (!vId) {
          throw new ValidationError(`Shared ALB ${config.albArn} does not report a VPC ID.`);
        }
        const sgIds = lb.SecurityGroups ?? [];
        if (sgIds.length === 0) {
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
        return { albInfo: info, alb: lb, vpcId: vId, albSgIds: sgIds };
      },
      (res) => `ALB=${res.alb.LoadBalancerName ?? config.albArn}, VPC=${res.vpcId}`,
    );

    // 2. ECR Repository (dedicated per server)
    const ecrRepo = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[1]!,
      async () => {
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
      },
      (repo) => repo.repositoryName ?? config.ecr.repositoryName,
    );

    // 3. Isolated EC2 Security Group allowing Blue & Green ports ONLY from shared ALB SG(s)
    const sgId = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[2]!,
      async () =>
        config.ec2.existingSecurityGroupId ||
        (await sgMgr.createSecurityGroup({
          groupName: `${config.appName}-${config.environment}-ec2-sg`,
          description: `Isolated Blue/Green ports (${config.blueGreen.bluePort}, ${config.blueGreen.greenPort}) from ${alb.LoadBalancerName}`,
          vpcId,
          ingressRules: albSgIds.flatMap((albSg) => [
            {
              protocol: 'tcp' as const,
              fromPort: config.blueGreen.bluePort,
              toPort: config.blueGreen.bluePort,
              sourceSecurityGroupId: albSg,
              description: `Blue slot from ${alb.LoadBalancerName}`,
            },
            {
              protocol: 'tcp' as const,
              fromPort: config.blueGreen.greenPort,
              toPort: config.blueGreen.greenPort,
              sourceSecurityGroupId: albSg,
              description: `Green slot from ${alb.LoadBalancerName}`,
            },
          ]),
          tags: { Application: config.appName, Environment: config.environment },
        })),
      (id) => `SG=${id}`,
    );

    // 4. EC2 IAM Instance Profile (SSM + ECR ReadOnly)
    const ec2Profile = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[3]!,
      async () => {
        let profile = config.ec2.existingInstanceProfileNameOrArn;
        if (!profile) {
          const roleName = `${config.appName}-${config.environment}-ec2-role`.slice(0, 64);
          const existingRole = await iamMgr.getRole(roleName);
          if (existingRole?.Arn) {
            profile = roleName;
          } else {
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
          }
        }
        return profile;
      },
      (p) => p,
    );

    // 5. Dedicated EC2 Instance with Docker + SSM bootstrap
    const ec2InstanceId = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[4]!,
      async () => {
        let instanceId = config.ec2.existingInstanceId;
        if (!instanceId) {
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
          instanceId = launched[0]?.InstanceId;
          if (!instanceId) {
            throw new Error('EC2 launch did not return an InstanceId.');
          }
        }
        return instanceId;
      },
      (id) => `EC2=${id}`,
    );

    // 6. Dedicated Blue Target Group
    const blueTgName = `${config.appName}-blue-tg`.replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 32);
    const blueTgArn = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[5]!,
      async () =>
        config.blueGreen.existingBlueTgArn ||
        (
          await tgMgr.createTargetGroup({
            name: blueTgName,
            vpcId,
            port: config.blueGreen.bluePort,
            protocol: 'HTTP',
            targetType: 'instance',
            healthCheckPath: config.blueGreen.healthCheckPath,
            tags: { Application: config.appName, Slot: 'blue' },
          })
        ).TargetGroupArn!,
      (arn) => arn,
    );

    // 7. Dedicated Green Target Group
    const greenTgName = `${config.appName}-green-tg`.replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 32);
    const greenTgArn = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[6]!,
      async () =>
        config.blueGreen.existingGreenTgArn ||
        (
          await tgMgr.createTargetGroup({
            name: greenTgName,
            vpcId,
            port: config.blueGreen.greenPort,
            protocol: 'HTTP',
            targetType: 'instance',
            healthCheckPath: config.blueGreen.healthCheckPath,
            tags: { Application: config.appName, Slot: 'green' },
          })
        ).TargetGroupArn!,
      (arn) => arn,
    );

    // 8. Weighted Forward Listener Rule on shared ALB (Blue=100, Green=0 initially so deploy.yml slot detection works!)
    const existingRules = albInfo.rulesByListener[config.listenerArn] ?? [];
    const rulePriority =
      config.listenerRulePriority ?? suggestNextAvailablePriority(existingRules, 10);

    const listenerRuleArn = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[7]!,
      async () => {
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
      },
      (arn) => `Rule=${arn} (host=${config.domainName})`,
    );

    // 9. Optional Route 53 Alias A Record for domainName -> shared ALB
    const dnsStatus = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[8]!,
      async () => {
        let status = `External DNS: point ${config.domainName} CNAME/ALIAS -> ${alb.DNSName}`;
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
            status = `Route 53 Alias A mapped: ${config.domainName} -> ${alb.DNSName}`;
          }
        }
        return status;
      },
      (s) => s,
    );

    // 10. GitHub OIDC IAM Role & Local Manifest
    const parsedRepo = parseGitHubRepoInput(config.github.repoUrlOrSlug);
    const awsRoleArn = await runTracked(
      tracker,
      BLUEGREEN_PROVISION_STEPS[9]!,
      async () => {
        let roleArn = config.github.existingAwsRoleArn ?? '';
        if (config.github.createOidcRole || !roleArn) {
          const ghRoleName = `${config.appName}-${config.environment}-github-deploy-role`.slice(
            0,
            64,
          );
          roleArn = await createLeastPrivilegeGitHubDeployRole({
            iam: this.clients.iam(),
            accountId: config.accountId,
            region,
            roleName: ghRoleName,
            owner: parsedRepo.owner,
            repo: parsedRepo.repo,
            ecrRepositoryName: ecrRepo.repositoryName ?? config.ecr.repositoryName,
            ec2InstanceId,
            blueTgArn,
            greenTgArn,
            listenerRuleArn,
          });
        }

        const now = new Date().toISOString();
        this.configManager.registerSharedResource({
          resourceId: config.albArn,
          arn: config.albArn,
          type: 'alb',
          name: alb.LoadBalancerName,
          accountId: config.accountId,
          region,
          dependents: [`${config.environment}/${config.appName}`],
          registeredAt: now,
        });

        this.configManager.saveDeployment({
          version: '1.0',
          deploymentId: randomUUID(),
          applicationName: config.appName,
          environment: config.environment,
          accountId: config.accountId,
          region,
          orchestrationMode: 'direct-sdk',
          status: 'deployed',
          createdAt: now,
          updatedAt: now,
          resources: [
            {
              id: ec2InstanceId,
              type: 'ec2',
              ownership: 'application-managed',
              shared: false,
              region,
            },
            {
              id: ecrRepo.repositoryName ?? config.ecr.repositoryName,
              arn: ecrRepo.repositoryArn,
              type: 'ecr',
              ownership: 'application-managed',
              shared: false,
              region,
            },
            {
              id: sgId,
              type: 'security-group',
              ownership: 'application-managed',
              shared: false,
              region,
            },
            {
              id: blueTgArn,
              type: 'target-group',
              name: blueTgName,
              ownership: 'application-managed',
              shared: false,
              region,
            },
            {
              id: greenTgArn,
              type: 'target-group',
              name: greenTgName,
              ownership: 'application-managed',
              shared: false,
              region,
            },
            {
              id: listenerRuleArn,
              type: 'listener-rule',
              ownership: 'application-managed',
              shared: false,
              region,
            },
            {
              id: config.albArn,
              type: 'alb',
              name: alb.LoadBalancerName,
              ownership: 'reused-external',
              shared: true,
              region,
            },
          ],
          endpoints: {
            albDnsName: alb.DNSName,
            domainUrl: `https://${config.domainName}`,
            ecrRepositoryUri: ecrRepo.repositoryUri,
          },
          tags: {
            Application: config.appName,
            Environment: config.environment,
            Template: config.templateId,
          },
        });
        return roleArn;
      },
      (arn) => `Role=${arn}`,
    );

    tracker?.completeJob(`Provisioned Blue/Green stack for ${config.appName}`);

    const ecrRepoName = ecrRepo.repositoryName ?? config.ecr.repositoryName;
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
