import {
  type ApplicationAutoScalingClient,
  PutScalingPolicyCommand,
  RegisterScalableTargetCommand,
} from '@aws-sdk/client-application-auto-scaling';
import {
  type CloudWatchLogsClient,
  CreateLogGroupCommand,
  DescribeLogGroupsCommand,
  PutRetentionPolicyCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import {
  type Cluster,
  type ContainerDefinition,
  CreateClusterCommand,
  CreateServiceCommand,
  DeleteClusterCommand,
  DeleteServiceCommand,
  DescribeClustersCommand,
  DescribeServicesCommand,
  DescribeTaskDefinitionCommand,
  DescribeTasksCommand,
  type ECSClient,
  ListClustersCommand,
  ListServicesCommand,
  ListTaskDefinitionsCommand,
  ListTasksCommand,
  RegisterTaskDefinitionCommand,
  type Service,
  StopTaskCommand,
  type Task,
  type TaskDefinition,
  UpdateServiceCommand,
} from '@aws-sdk/client-ecs';
import { pollWithBackoff } from '../../core/execution-engine.js';
import { classifyAwsError, ValidationError } from '../../utils/errors.js';
import { toAwsTags } from '../../utils/format.js';

export const FARGATE_CPU_MEMORY_MATRIX: Record<number, number[]> = {
  256: [512, 1024, 2048],
  512: [1024, 2048, 3072, 4096],
  1024: [2048, 3072, 4096, 5120, 6144, 7168, 8192],
  2048: [4096, 5120, 6144, 7168, 8192, 9216, 10240, 11264, 12288, 13312, 14336, 15360, 16384],
  4096: [8192, 10240, 12288, 16384, 20480, 24576, 28672, 30720],
};

export function validateFargateCpuMemory(cpu: number, memoryMb: number): void {
  const allowed = FARGATE_CPU_MEMORY_MATRIX[cpu];
  if (!allowed) {
    throw new ValidationError(
      `Invalid Fargate CPU value '${cpu}'. Supported values: ${Object.keys(FARGATE_CPU_MEMORY_MATRIX).join(', ')}.`,
    );
  }
  if (!allowed.includes(memoryMb)) {
    throw new ValidationError(
      `Invalid Fargate memory '${memoryMb} MB' for CPU '${cpu}'. Allowed memory values: ${allowed.join(', ')} MB.`,
    );
  }
}

export interface EcsContainerSpec {
  name: string;
  image: string;
  portMappings: Array<{ containerPort: number; protocol?: 'tcp' | 'udp' }>;
  essential?: boolean;
  environment?: Record<string, string>;
  /** Maps container env var name -> Secrets Manager ARN or SSM Parameter ARN */
  secrets?: Record<string, string>;
  healthCheck?: {
    command: string[];
    interval?: number;
    timeout?: number;
    retries?: number;
    startPeriod?: number;
  };
  dependsOn?: Array<{
    containerName: string;
    condition: 'START' | 'COMPLETE' | 'SUCCESS' | 'HEALTHY';
  }>;
  readonlyRootFilesystem?: boolean;
}

export interface RegisterTaskDefOptions {
  family: string;
  cpu: number;
  memoryMb: number;
  architecture: 'X86_64' | 'ARM64';
  executionRoleArn: string;
  taskRoleArn?: string;
  logGroupName: string;
  logRegion: string;
  logRetentionDays?: number;
  containers: EcsContainerSpec[];
  tags?: Record<string, string>;
}

export interface CreateFargateServiceOptions {
  clusterName: string;
  serviceName: string;
  taskDefinitionArn: string;
  desiredCount: number;
  subnetIds: string[];
  securityGroupIds: string[];
  assignPublicIp?: 'ENABLED' | 'DISABLED';
  targetGroupArn?: string;
  primaryContainerName?: string;
  primaryContainerPort?: number;
  healthCheckGracePeriodSeconds?: number;
  platformVersion?: string;
  enableCircuitBreaker?: boolean;
  tags?: Record<string, string>;
}

export class EcsManager {
  constructor(
    private readonly ecs: ECSClient,
    private readonly logs?: CloudWatchLogsClient,
    private readonly autoScaling?: ApplicationAutoScalingClient,
  ) {}

  public async listClusters(): Promise<Cluster[]> {
    try {
      const list = await this.ecs.send(new ListClustersCommand({}));
      const arns = list.clusterArns ?? [];
      if (arns.length === 0) return [];
      const desc = await this.ecs.send(new DescribeClustersCommand({ clusters: arns }));
      return desc.clusters ?? [];
    } catch (error) {
      throw classifyAwsError(error, 'List ECS clusters');
    }
  }

  public async createCluster(clusterName: string, containerInsights = true): Promise<Cluster> {
    try {
      const res = await this.ecs.send(
        new CreateClusterCommand({
          clusterName,
          settings: containerInsights
            ? [{ name: 'containerInsights', value: 'enabled' }]
            : undefined,
          tags: [
            { key: 'ManagedBy', value: 'aws-infrastructure-manager' },
            { key: 'Name', value: clusterName },
          ],
        }),
      );
      if (!res.cluster) throw new Error('CreateCluster returned empty cluster.');
      return res.cluster;
    } catch (error) {
      throw classifyAwsError(error, `Create ECS cluster ${clusterName}`);
    }
  }

  public async deleteCluster(clusterName: string): Promise<void> {
    try {
      await this.ecs.send(new DeleteClusterCommand({ cluster: clusterName }));
    } catch (error) {
      throw classifyAwsError(error, `Delete ECS cluster ${clusterName}`);
    }
  }

  public async ensureLogGroup(logGroupName: string, retentionDays = 30): Promise<void> {
    if (!this.logs) return;
    try {
      const existing = await this.logs.send(
        new DescribeLogGroupsCommand({ logGroupNamePrefix: logGroupName }),
      );
      const found = existing.logGroups?.some((g) => g.logGroupName === logGroupName);
      if (!found) {
        await this.logs.send(
          new CreateLogGroupCommand({
            logGroupName,
            tags: { ManagedBy: 'aws-infrastructure-manager' },
          }),
        );
      }
      await this.logs.send(
        new PutRetentionPolicyCommand({
          logGroupName,
          retentionInDays: retentionDays,
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Ensure CloudWatch log group ${logGroupName}`);
    }
  }

  public buildContainerDefinitions(options: RegisterTaskDefOptions): ContainerDefinition[] {
    if (options.containers.length === 0) {
      throw new ValidationError('At least one container definition is required.');
    }

    return options.containers.map((c) => ({
      name: c.name,
      image: c.image,
      essential: c.essential ?? true,
      portMappings: c.portMappings.map((pm) => ({
        containerPort: pm.containerPort,
        hostPort: pm.containerPort,
        protocol: pm.protocol ?? 'tcp',
      })),
      environment: Object.entries(c.environment ?? {}).map(([name, value]) => ({ name, value })),
      secrets: Object.entries(c.secrets ?? {}).map(([name, valueFrom]) => ({ name, valueFrom })),
      healthCheck: c.healthCheck
        ? {
            command: c.healthCheck.command,
            interval: c.healthCheck.interval ?? 30,
            timeout: c.healthCheck.timeout ?? 5,
            retries: c.healthCheck.retries ?? 3,
            startPeriod: c.healthCheck.startPeriod ?? 30,
          }
        : undefined,
      dependsOn: c.dependsOn,
      linuxParameters:
        c.readonlyRootFilesystem !== undefined ? { initProcessEnabled: true } : undefined,
      readonlyRootFilesystem: c.readonlyRootFilesystem,
      logConfiguration: {
        logDriver: 'awslogs',
        options: {
          'awslogs-group': options.logGroupName,
          'awslogs-region': options.logRegion,
          'awslogs-stream-prefix': c.name,
        },
      },
    }));
  }

  public async registerTaskDefinition(options: RegisterTaskDefOptions): Promise<TaskDefinition> {
    validateFargateCpuMemory(options.cpu, options.memoryMb);
    await this.ensureLogGroup(options.logGroupName, options.logRetentionDays ?? 30);

    const containerDefinitions = this.buildContainerDefinitions(options);

    try {
      const res = await this.ecs.send(
        new RegisterTaskDefinitionCommand({
          family: options.family,
          requiresCompatibilities: ['FARGATE'],
          networkMode: 'awsvpc',
          cpu: String(options.cpu),
          memory: String(options.memoryMb),
          executionRoleArn: options.executionRoleArn,
          taskRoleArn: options.taskRoleArn,
          runtimePlatform: {
            operatingSystemFamily: 'LINUX',
            cpuArchitecture: options.architecture,
          },
          containerDefinitions,
          tags: [
            { key: 'ManagedBy', value: 'aws-infrastructure-manager' },
            ...Object.entries(options.tags ?? {}).map(([key, value]) => ({ key, value })),
          ],
        }),
      );
      if (!res.taskDefinition) throw new Error('RegisterTaskDefinition returned empty result.');
      return res.taskDefinition;
    } catch (error) {
      throw classifyAwsError(error, `Register ECS task definition ${options.family}`);
    }
  }

  public async listTaskDefinitions(familyPrefix?: string): Promise<string[]> {
    try {
      const res = await this.ecs.send(
        new ListTaskDefinitionsCommand({ familyPrefix, sort: 'DESC' }),
      );
      return res.taskDefinitionArns ?? [];
    } catch (error) {
      throw classifyAwsError(error, 'List ECS task definitions');
    }
  }

  public async describeTaskDefinition(taskDefinitionArn: string): Promise<TaskDefinition | null> {
    try {
      const res = await this.ecs.send(
        new DescribeTaskDefinitionCommand({ taskDefinition: taskDefinitionArn }),
      );
      return res.taskDefinition ?? null;
    } catch (error) {
      const classified = classifyAwsError(error);
      if (classified.code === 'AWS_NOT_FOUND') return null;
      throw classified;
    }
  }

  public async listServices(clusterName: string): Promise<Service[]> {
    try {
      const list = await this.ecs.send(new ListServicesCommand({ cluster: clusterName }));
      const arns = list.serviceArns ?? [];
      if (arns.length === 0) return [];
      const desc = await this.ecs.send(
        new DescribeServicesCommand({ cluster: clusterName, services: arns }),
      );
      return desc.services ?? [];
    } catch (error) {
      throw classifyAwsError(error, `List ECS services in ${clusterName}`);
    }
  }

  public async listServiceTasks(
    clusterName: string,
    serviceName: string,
    desiredStatus: 'RUNNING' | 'STOPPED' = 'RUNNING',
  ): Promise<Task[]> {
    try {
      const listed = await this.ecs.send(
        new ListTasksCommand({
          cluster: clusterName,
          serviceName,
          desiredStatus,
        }),
      );
      const arns = listed.taskArns ?? [];
      if (arns.length === 0) return [];
      const desc = await this.ecs.send(
        new DescribeTasksCommand({ cluster: clusterName, tasks: arns }),
      );
      return desc.tasks ?? [];
    } catch (error) {
      throw classifyAwsError(error, `List ${desiredStatus} tasks for ${serviceName}`);
    }
  }

  public async stopTask(clusterName: string, taskArn: string, reason?: string): Promise<void> {
    try {
      await this.ecs.send(
        new StopTaskCommand({
          cluster: clusterName,
          task: taskArn,
          reason: reason ?? 'Stopped via aws-infrastructure-manager',
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Stop ECS task ${taskArn}`);
    }
  }

  public async createFargateService(options: CreateFargateServiceOptions): Promise<Service> {
    try {
      const res = await this.ecs.send(
        new CreateServiceCommand({
          cluster: options.clusterName,
          serviceName: options.serviceName,
          taskDefinition: options.taskDefinitionArn,
          desiredCount: options.desiredCount,
          launchType: 'FARGATE',
          platformVersion: options.platformVersion ?? 'LATEST',
          networkConfiguration: {
            awsvpcConfiguration: {
              subnets: options.subnetIds,
              securityGroups: options.securityGroupIds,
              assignPublicIp: options.assignPublicIp ?? 'DISABLED',
            },
          },
          loadBalancers:
            options.targetGroupArn && options.primaryContainerName && options.primaryContainerPort
              ? [
                  {
                    targetGroupArn: options.targetGroupArn,
                    containerName: options.primaryContainerName,
                    containerPort: options.primaryContainerPort,
                  },
                ]
              : undefined,
          healthCheckGracePeriodSeconds: options.targetGroupArn
            ? (options.healthCheckGracePeriodSeconds ?? 60)
            : undefined,
          deploymentConfiguration: {
            minimumHealthyPercent: 100,
            maximumPercent: 200,
            deploymentCircuitBreaker: {
              enable: options.enableCircuitBreaker ?? true,
              rollback: options.enableCircuitBreaker ?? true,
            },
          },
          tags: toAwsTags({ ManagedBy: 'aws-infrastructure-manager', ...options.tags }).map(
            (t) => ({
              key: t.Key,
              value: t.Value,
            }),
          ),
        }),
      );

      if (!res.service) throw new Error('CreateService returned empty service.');
      return await this.waitForServiceStable(options.clusterName, options.serviceName);
    } catch (error) {
      throw classifyAwsError(error, `Create ECS Fargate service ${options.serviceName}`);
    }
  }

  public async updateService(options: {
    clusterName: string;
    serviceName: string;
    taskDefinitionArn?: string;
    desiredCount?: number;
    forceNewDeployment?: boolean;
    waitUntilStable?: boolean;
  }): Promise<Service> {
    try {
      const res = await this.ecs.send(
        new UpdateServiceCommand({
          cluster: options.clusterName,
          service: options.serviceName,
          taskDefinition: options.taskDefinitionArn,
          desiredCount: options.desiredCount,
          forceNewDeployment: options.forceNewDeployment,
        }),
      );

      if (options.waitUntilStable ?? true) {
        return await this.waitForServiceStable(options.clusterName, options.serviceName);
      }
      if (!res.service) throw new Error('UpdateService returned empty service.');
      return res.service;
    } catch (error) {
      throw classifyAwsError(error, `Update ECS service ${options.serviceName}`);
    }
  }

  public async waitForServiceStable(
    clusterName: string,
    serviceName: string,
    options?: { timeoutMs?: number; signal?: AbortSignal; onProgress?: (s: string) => void },
  ): Promise<Service> {
    return pollWithBackoff({
      label: `ECS service stability (${serviceName})`,
      initialDelayMs: 5000,
      maxDelayMs: 15000,
      timeoutMs: options?.timeoutMs ?? 600000,
      signal: options?.signal,
      onProgress: options?.onProgress,
      check: async () => {
        const desc = await this.ecs.send(
          new DescribeServicesCommand({ cluster: clusterName, services: [serviceName] }),
        );
        const svc = desc.services?.[0];
        if (!svc) {
          return { done: false, failed: true, reason: `Service ${serviceName} not found.` };
        }
        const primary = svc.deployments?.find((d) => d.status === 'PRIMARY');
        if (primary?.rolloutState === 'FAILED') {
          return {
            done: false,
            failed: true,
            reason: primary.rolloutStateReason ?? 'ECS deployment rolled back / failed.',
          };
        }
        const stable =
          (svc.deployments?.length ?? 0) === 1 &&
          svc.runningCount === svc.desiredCount &&
          primary?.rolloutState === 'COMPLETED';
        return {
          done: stable,
          statusText: `ECS ${serviceName}: running=${svc.runningCount}/${svc.desiredCount}, rollout=${primary?.rolloutState ?? 'IN_PROGRESS'}`,
          value: svc,
        };
      },
    });
  }

  public async configureAutoScaling(options: {
    clusterName: string;
    serviceName: string;
    minCapacity: number;
    maxCapacity: number;
    cpuTargetPercent?: number;
    memoryTargetPercent?: number;
  }): Promise<void> {
    if (!this.autoScaling) {
      throw new ValidationError('ApplicationAutoScalingClient is required for ECS Auto Scaling.');
    }
    const resourceId = `service/${options.clusterName}/${options.serviceName}`;
    try {
      await this.autoScaling.send(
        new RegisterScalableTargetCommand({
          ServiceNamespace: 'ecs',
          ResourceId: resourceId,
          ScalableDimension: 'ecs:service:DesiredCount',
          MinCapacity: options.minCapacity,
          MaxCapacity: options.maxCapacity,
        }),
      );

      if (options.cpuTargetPercent) {
        await this.autoScaling.send(
          new PutScalingPolicyCommand({
            PolicyName: `${options.serviceName}-cpu-scaling`,
            ServiceNamespace: 'ecs',
            ResourceId: resourceId,
            ScalableDimension: 'ecs:service:DesiredCount',
            PolicyType: 'TargetTrackingScaling',
            TargetTrackingScalingPolicyConfiguration: {
              TargetValue: options.cpuTargetPercent,
              PredefinedMetricSpecification: {
                PredefinedMetricType: 'ECSServiceAverageCPUUtilization',
              },
              ScaleInCooldown: 60,
              ScaleOutCooldown: 60,
            },
          }),
        );
      }

      if (options.memoryTargetPercent) {
        await this.autoScaling.send(
          new PutScalingPolicyCommand({
            PolicyName: `${options.serviceName}-memory-scaling`,
            ServiceNamespace: 'ecs',
            ResourceId: resourceId,
            ScalableDimension: 'ecs:service:DesiredCount',
            PolicyType: 'TargetTrackingScaling',
            TargetTrackingScalingPolicyConfiguration: {
              TargetValue: options.memoryTargetPercent,
              PredefinedMetricSpecification: {
                PredefinedMetricType: 'ECSServiceAverageMemoryUtilization',
              },
              ScaleInCooldown: 60,
              ScaleOutCooldown: 60,
            },
          }),
        );
      }
    } catch (error) {
      throw classifyAwsError(error, `Configure autoscaling for ${options.serviceName}`);
    }
  }

  public async deleteService(clusterName: string, serviceName: string): Promise<void> {
    try {
      await this.ecs.send(
        new UpdateServiceCommand({
          cluster: clusterName,
          service: serviceName,
          desiredCount: 0,
        }),
      );
      await this.ecs.send(
        new DeleteServiceCommand({
          cluster: clusterName,
          service: serviceName,
          force: true,
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Delete ECS service ${serviceName}`);
    }
  }
}
