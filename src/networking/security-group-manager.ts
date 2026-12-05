import {
  AuthorizeSecurityGroupEgressCommand,
  AuthorizeSecurityGroupIngressCommand,
  CreateSecurityGroupCommand,
  DeleteSecurityGroupCommand,
  DescribeSecurityGroupsCommand,
  type EC2Client,
  type IpPermission,
  RevokeSecurityGroupEgressCommand,
  RevokeSecurityGroupIngressCommand,
  type SecurityGroup,
} from '@aws-sdk/client-ec2';
import { classifyAwsError, SafetyViolationError } from '../utils/errors.js';
import { toAwsTags } from '../utils/format.js';

export type SecurityGroupPreset = 'alb' | 'ecs-app' | 'ec2-app' | 'rds';

export interface SecurityGroupRuleSpec {
  protocol: 'tcp' | 'udp' | 'icmp' | '-1';
  fromPort?: number;
  toPort?: number;
  cidrBlocks?: string[];
  ipv6CidrBlocks?: string[];
  sourceSecurityGroupId?: string;
  description?: string;
}

export function isOverlyBroadRule(rule: SecurityGroupRuleSpec): {
  risky: boolean;
  reason?: string;
} {
  const cidrs = [...(rule.cidrBlocks ?? []), ...(rule.ipv6CidrBlocks ?? [])];
  const hasAnyPublic = cidrs.some((c) => c === '0.0.0.0/0' || c === '::/0');
  if (!hasAnyPublic) return { risky: false };

  const from = rule.fromPort ?? -1;
  const to = rule.toPort ?? -1;

  if (rule.protocol === '-1') {
    return {
      risky: true,
      reason: 'Allows ALL protocols and ALL ports from the entire internet (0.0.0.0/0).',
    };
  }
  if (from <= 22 && to >= 22) {
    return {
      risky: true,
      reason:
        'Opens SSH (port 22) to the entire internet. Prefer SSM Session Manager or your specific /32 IP.',
    };
  }
  if (from <= 3389 && to >= 3389) {
    return {
      risky: true,
      reason: 'Opens RDP (port 3389) to the entire internet. Restrict to your /32 IP or VPN.',
    };
  }
  if ([5432, 3306, 1433, 27017, 6379].some((p) => from <= p && to >= p)) {
    return { risky: true, reason: `Opens database port (${from}-${to}) to the entire internet!` };
  }
  return { risky: false };
}

export function buildPresetSecurityGroupRules(options: {
  preset: SecurityGroupPreset;
  appPort?: number;
  dbPort?: number;
  sourceSecurityGroupId?: string;
  allowedPublicCidrs?: string[];
}): { description: string; ingress: SecurityGroupRuleSpec[]; egress: SecurityGroupRuleSpec[] } {
  const publicCidrs = options.allowedPublicCidrs ?? ['0.0.0.0/0'];

  switch (options.preset) {
    case 'alb':
      return {
        description: 'ALB Security Group allowing HTTP/HTTPS from approved public sources',
        ingress: [
          {
            protocol: 'tcp',
            fromPort: 80,
            toPort: 80,
            cidrBlocks: publicCidrs,
            description: 'HTTP',
          },
          {
            protocol: 'tcp',
            fromPort: 443,
            toPort: 443,
            cidrBlocks: publicCidrs,
            description: 'HTTPS',
          },
        ],
        egress: [
          { protocol: '-1', cidrBlocks: ['0.0.0.0/0'], description: 'Allow outbound to targets' },
        ],
      };

    case 'ecs-app':
      return {
        description: 'ECS Fargate Application Security Group accepting traffic only from ALB',
        ingress: options.sourceSecurityGroupId
          ? [
              {
                protocol: 'tcp',
                fromPort: options.appPort ?? 3000,
                toPort: options.appPort ?? 3000,
                sourceSecurityGroupId: options.sourceSecurityGroupId,
                description: 'App traffic from ALB SG',
              },
            ]
          : [],
        egress: [
          { protocol: '-1', cidrBlocks: ['0.0.0.0/0'], description: 'Outbound HTTPS/DB/AWS APIs' },
        ],
      };

    case 'ec2-app':
      return {
        description: 'EC2 Application Security Group (SSM preferred; app traffic from ALB SG)',
        ingress: options.sourceSecurityGroupId
          ? [
              {
                protocol: 'tcp',
                fromPort: options.appPort ?? 80,
                toPort: options.appPort ?? 80,
                sourceSecurityGroupId: options.sourceSecurityGroupId,
                description: 'App traffic from ALB SG',
              },
            ]
          : [],
        egress: [
          { protocol: '-1', cidrBlocks: ['0.0.0.0/0'], description: 'Outbound SSM/updates/DB' },
        ],
      };

    case 'rds':
      return {
        description: 'RDS Security Group allowing database port only from approved application SG',
        ingress: options.sourceSecurityGroupId
          ? [
              {
                protocol: 'tcp',
                fromPort: options.dbPort ?? 5432,
                toPort: options.dbPort ?? 5432,
                sourceSecurityGroupId: options.sourceSecurityGroupId,
                description: 'Database access from application SG',
              },
            ]
          : [],
        egress: [],
      };
  }
}

export function toIpPermissions(rules: SecurityGroupRuleSpec[]): IpPermission[] {
  return rules.map((r) => ({
    IpProtocol: r.protocol,
    FromPort: r.protocol === '-1' ? undefined : (r.fromPort ?? -1),
    ToPort: r.protocol === '-1' ? undefined : (r.toPort ?? -1),
    IpRanges: r.cidrBlocks?.map((c) => ({ CidrIp: c, Description: r.description })),
    Ipv6Ranges: r.ipv6CidrBlocks?.map((c) => ({ CidrIpv6: c, Description: r.description })),
    UserIdGroupPairs: r.sourceSecurityGroupId
      ? [{ GroupId: r.sourceSecurityGroupId, Description: r.description }]
      : undefined,
  }));
}

export class SecurityGroupManager {
  constructor(private readonly ec2: EC2Client) {}

  public async listSecurityGroups(vpcId?: string): Promise<SecurityGroup[]> {
    try {
      const res = await this.ec2.send(
        new DescribeSecurityGroupsCommand({
          Filters: vpcId ? [{ Name: 'vpc-id', Values: [vpcId] }] : undefined,
        }),
      );
      return res.SecurityGroups ?? [];
    } catch (error) {
      throw classifyAwsError(error, 'List security groups');
    }
  }

  public async getSecurityGroup(groupId: string): Promise<SecurityGroup | null> {
    try {
      const res = await this.ec2.send(new DescribeSecurityGroupsCommand({ GroupIds: [groupId] }));
      return res.SecurityGroups?.[0] ?? null;
    } catch (error) {
      const classified = classifyAwsError(error, `Inspect security group ${groupId}`);
      if (classified.code === 'AWS_NOT_FOUND') return null;
      throw classified;
    }
  }

  public async createSecurityGroup(options: {
    groupName: string;
    description: string;
    vpcId: string;
    ingressRules?: SecurityGroupRuleSpec[];
    egressRules?: SecurityGroupRuleSpec[];
    allowRiskyPublicRules?: boolean;
    tags?: Record<string, string>;
  }): Promise<string> {
    for (const rule of options.ingressRules ?? []) {
      const risk = isOverlyBroadRule(rule);
      if (risk.risky && !options.allowRiskyPublicRules) {
        throw new SafetyViolationError(
          `Blocked overly permissive ingress rule: ${risk.reason}`,
          'Restrict the CIDR source to your IP/32 or a referencing Security Group, or confirm explicitly.',
        );
      }
    }

    try {
      const res = await this.ec2.send(
        new CreateSecurityGroupCommand({
          GroupName: options.groupName,
          Description: options.description,
          VpcId: options.vpcId,
          TagSpecifications: [
            {
              ResourceType: 'security-group',
              Tags: toAwsTags({
                Name: options.groupName,
                ManagedBy: 'aws-infrastructure-manager',
                ...options.tags,
              }),
            },
          ],
        }),
      );

      const groupId = res.GroupId;
      if (!groupId) throw new Error('CreateSecurityGroup did not return a GroupId.');

      if (options.ingressRules && options.ingressRules.length > 0) {
        await this.ec2.send(
          new AuthorizeSecurityGroupIngressCommand({
            GroupId: groupId,
            IpPermissions: toIpPermissions(options.ingressRules),
          }),
        );
      }

      if (options.egressRules && options.egressRules.length > 0) {
        // Default SG already has 0.0.0.0/0 egress; only add extra custom egress rules if not identical
        const nonDefaultEgress = options.egressRules.filter(
          (r) =>
            !(r.protocol === '-1' && r.cidrBlocks?.length === 1 && r.cidrBlocks[0] === '0.0.0.0/0'),
        );
        if (nonDefaultEgress.length > 0) {
          await this.ec2.send(
            new AuthorizeSecurityGroupEgressCommand({
              GroupId: groupId,
              IpPermissions: toIpPermissions(nonDefaultEgress),
            }),
          );
        }
      }

      return groupId;
    } catch (error) {
      throw classifyAwsError(error, `Create security group ${options.groupName}`);
    }
  }

  public async addIngressRules(
    groupId: string,
    rules: SecurityGroupRuleSpec[],
    allowRiskyPublicRules = false,
  ): Promise<void> {
    for (const rule of rules) {
      const risk = isOverlyBroadRule(rule);
      if (risk.risky && !allowRiskyPublicRules) {
        throw new SafetyViolationError(
          `Blocked overly permissive ingress rule: ${risk.reason}`,
          'Use a restricted CIDR or Security Group source, or explicitly confirm.',
        );
      }
    }
    try {
      await this.ec2.send(
        new AuthorizeSecurityGroupIngressCommand({
          GroupId: groupId,
          IpPermissions: toIpPermissions(rules),
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Add ingress rules to ${groupId}`);
    }
  }

  public async removeIngressRules(groupId: string, rules: SecurityGroupRuleSpec[]): Promise<void> {
    try {
      await this.ec2.send(
        new RevokeSecurityGroupIngressCommand({
          GroupId: groupId,
          IpPermissions: toIpPermissions(rules),
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Remove ingress rules from ${groupId}`);
    }
  }

  public async addEgressRules(groupId: string, rules: SecurityGroupRuleSpec[]): Promise<void> {
    try {
      await this.ec2.send(
        new AuthorizeSecurityGroupEgressCommand({
          GroupId: groupId,
          IpPermissions: toIpPermissions(rules),
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Add egress rules to ${groupId}`);
    }
  }

  public async removeEgressRules(groupId: string, rules: SecurityGroupRuleSpec[]): Promise<void> {
    try {
      await this.ec2.send(
        new RevokeSecurityGroupEgressCommand({
          GroupId: groupId,
          IpPermissions: toIpPermissions(rules),
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Remove egress rules from ${groupId}`);
    }
  }

  public async deleteSecurityGroup(groupId: string): Promise<void> {
    try {
      await this.ec2.send(new DeleteSecurityGroupCommand({ GroupId: groupId }));
    } catch (error) {
      throw classifyAwsError(error, `Delete security group ${groupId}`);
    }
  }
}
