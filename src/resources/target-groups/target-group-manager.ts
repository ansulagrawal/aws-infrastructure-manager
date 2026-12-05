import {
  CreateTargetGroupCommand,
  DeleteTargetGroupCommand,
  DeregisterTargetsCommand,
  DescribeTargetGroupsCommand,
  DescribeTargetHealthCommand,
  type ElasticLoadBalancingV2Client,
  ModifyTargetGroupCommand,
  RegisterTargetsCommand,
  type TargetGroup,
  type TargetHealthDescription,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { classifyAwsError, ValidationError } from '../../utils/errors.js';
import { toAwsTags } from '../../utils/format.js';

export interface CreateTargetGroupOptions {
  name: string;
  vpcId: string;
  port: number;
  protocol: 'HTTP' | 'HTTPS';
  targetType: 'ip' | 'instance';
  healthCheckProtocol?: 'HTTP' | 'HTTPS';
  healthCheckPath?: string;
  healthCheckIntervalSeconds?: number;
  healthyThresholdCount?: number;
  unhealthyThresholdCount?: number;
  healthCheckTimeoutSeconds?: number;
  matcherHttpCode?: string;
  tags?: Record<string, string>;
}

export class TargetGroupManager {
  constructor(private readonly elbv2: ElasticLoadBalancingV2Client) {}

  public validateTargetTypeForWorkload(targetType: string, workload: 'ecs-fargate' | 'ec2'): void {
    if (workload === 'ecs-fargate' && targetType !== 'ip') {
      throw new ValidationError(
        `ECS Fargate requires targetType='ip', but target group uses '${targetType}'.`,
      );
    }
    if (workload === 'ec2' && targetType !== 'instance' && targetType !== 'ip') {
      throw new ValidationError(`Unsupported EC2 target group type '${targetType}'.`);
    }
  }

  public async listTargetGroups(loadBalancerArn?: string): Promise<TargetGroup[]> {
    try {
      const res = await this.elbv2.send(
        new DescribeTargetGroupsCommand(
          loadBalancerArn ? { LoadBalancerArn: loadBalancerArn } : {},
        ),
      );
      return res.TargetGroups ?? [];
    } catch (error) {
      throw classifyAwsError(error, 'List Target Groups');
    }
  }

  public async createTargetGroup(options: CreateTargetGroupOptions): Promise<TargetGroup> {
    try {
      const res = await this.elbv2.send(
        new CreateTargetGroupCommand({
          Name: options.name,
          VpcId: options.vpcId,
          Port: options.port,
          Protocol: options.protocol,
          TargetType: options.targetType,
          HealthCheckEnabled: true,
          HealthCheckProtocol: options.healthCheckProtocol ?? options.protocol,
          HealthCheckPath: options.healthCheckPath ?? '/health',
          HealthCheckIntervalSeconds: options.healthCheckIntervalSeconds ?? 30,
          HealthyThresholdCount: options.healthyThresholdCount ?? 2,
          UnhealthyThresholdCount: options.unhealthyThresholdCount ?? 3,
          HealthCheckTimeoutSeconds: options.healthCheckTimeoutSeconds ?? 5,
          Matcher: { HttpCode: options.matcherHttpCode ?? '200-399' },
          Tags: toAwsTags({ ManagedBy: 'aws-infrastructure-manager', ...options.tags }),
        }),
      );
      const tg = res.TargetGroups?.[0];
      if (!tg) throw new Error('CreateTargetGroup did not return a TargetGroup.');
      return tg;
    } catch (error) {
      throw classifyAwsError(error, `Create Target Group ${options.name}`);
    }
  }

  public async updateHealthCheck(
    targetGroupArn: string,
    updates: {
      healthCheckPath?: string;
      healthCheckIntervalSeconds?: number;
      healthyThresholdCount?: number;
      unhealthyThresholdCount?: number;
      healthCheckTimeoutSeconds?: number;
      matcherHttpCode?: string;
    },
  ): Promise<void> {
    try {
      await this.elbv2.send(
        new ModifyTargetGroupCommand({
          TargetGroupArn: targetGroupArn,
          HealthCheckPath: updates.healthCheckPath,
          HealthCheckIntervalSeconds: updates.healthCheckIntervalSeconds,
          HealthyThresholdCount: updates.healthyThresholdCount,
          UnhealthyThresholdCount: updates.unhealthyThresholdCount,
          HealthCheckTimeoutSeconds: updates.healthCheckTimeoutSeconds,
          Matcher: updates.matcherHttpCode ? { HttpCode: updates.matcherHttpCode } : undefined,
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Update Target Group ${targetGroupArn}`);
    }
  }

  public async registerTargets(
    targetGroupArn: string,
    targets: Array<{ id: string; port?: number }>,
  ): Promise<void> {
    try {
      await this.elbv2.send(
        new RegisterTargetsCommand({
          TargetGroupArn: targetGroupArn,
          Targets: targets.map((t) => ({ Id: t.id, Port: t.port })),
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Register targets on ${targetGroupArn}`);
    }
  }

  public async deregisterTargets(
    targetGroupArn: string,
    targets: Array<{ id: string; port?: number }>,
  ): Promise<void> {
    try {
      await this.elbv2.send(
        new DeregisterTargetsCommand({
          TargetGroupArn: targetGroupArn,
          Targets: targets.map((t) => ({ Id: t.id, Port: t.port })),
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Deregister targets from ${targetGroupArn}`);
    }
  }

  public async inspectTargetHealth(targetGroupArn: string): Promise<TargetHealthDescription[]> {
    try {
      const res = await this.elbv2.send(
        new DescribeTargetHealthCommand({ TargetGroupArn: targetGroupArn }),
      );
      return res.TargetHealthDescriptions ?? [];
    } catch (error) {
      throw classifyAwsError(error, `Inspect target health for ${targetGroupArn}`);
    }
  }

  public async deleteTargetGroup(targetGroupArn: string): Promise<void> {
    try {
      await this.elbv2.send(new DeleteTargetGroupCommand({ TargetGroupArn: targetGroupArn }));
    } catch (error) {
      throw classifyAwsError(error, `Delete Target Group ${targetGroupArn}`);
    }
  }
}
