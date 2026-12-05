import type { ConfigManager } from '../../config/config-manager.js';
import type { DeploymentManifest, OperationRecord } from '../../config/schemas/index.js';
import type { ActiveSessionState } from '../../core/aws-session.js';
import { VpcManager } from '../../networking/vpc-manager.js';
import { StackManager } from '../../orchestration/stack-manager.js';
import { AlbManager } from '../../resources/alb/alb-manager.js';
import { CloudFrontManager } from '../../resources/cloudfront/cloudfront-manager.js';
import { Ec2Manager } from '../../resources/ec2/ec2-manager.js';
import { EcsManager } from '../../resources/ecs/ecs-manager.js';
import { LambdaManager } from '../../resources/lambda/lambda-manager.js';
import { SqsSnsManager } from '../../resources/messaging/sqs-sns-manager.js';
import { RdsManager } from '../../resources/rds/rds-manager.js';
import { S3Manager } from '../../resources/s3/s3-manager.js';
import { TargetGroupManager } from '../../resources/target-groups/target-group-manager.js';
import { redactSensitiveData } from '../../utils/validation.js';
import type { AwsClientFactory } from '../clients/client-factory.js';

export interface LiveInfrastructureOverview {
  collectedAt: string;
  session: {
    accountId: string;
    arn: string;
    region: string;
    profileName?: string;
    authMethod: string;
  };
  summary: {
    runningEc2Count: number;
    totalEc2Count: number;
    ecsClustersCount: number;
    ecsServicesCount: number;
    ecsRunningTasksCount: number;
    rdsInstancesCount: number;
    albCount: number;
    s3BucketsCount: number;
    vpcsCount: number;
    managedStacksCount: number;
    localDeploymentsCount: number;
    lambdaFunctionsCount: number;
    sqsQueuesCount: number;
    snsTopicsCount: number;
    cloudFrontDistributionsCount: number;
  };
  ec2Instances: Array<{
    instanceId: string;
    name: string;
    instanceType: string;
    state: string;
    privateIp: string;
    publicIp: string;
    availabilityZone: string;
    vpcId: string;
  }>;
  ecsServices: Array<{
    clusterName: string;
    serviceName: string;
    status: string;
    launchType: string;
    desiredCount: number;
    runningCount: number;
    pendingCount: number;
    taskDefinition: string;
  }>;
  rdsDatabases: Array<{
    identifier: string;
    engine: string;
    engineVersion: string;
    instanceClass: string;
    status: string;
    endpoint: string;
    multiAz: boolean;
    publiclyAccessible: boolean;
  }>;
  loadBalancers: Array<{
    name: string;
    arn: string;
    scheme: string;
    state: string;
    dnsName: string;
    vpcId: string;
    targetGroups: Array<{
      name: string;
      targetType: string;
      port: number;
      healthyCount: number;
      unhealthyCount: number;
      totalTargets: number;
    }>;
  }>;
  cloudFormationStacks: Array<{
    stackName: string;
    status: string;
    lastUpdated: string;
  }>;
  s3Buckets: Array<{
    name: string;
    region: string;
    createdAt: string;
  }>;
  vpcs: Array<{
    vpcId: string;
    name: string;
    cidrBlock: string;
    isDefault: boolean;
  }>;
  localDeployments: DeploymentManifest[];
  recentOperations: OperationRecord[];
  lambdaFunctions: Array<{
    name: string;
    runtime: string;
    memoryMb: number;
    timeoutSec: number;
    lastModified: string;
  }>;
  sqsQueues: Array<{
    name: string;
    isFifo: boolean;
    messagesAvailable: number;
    messagesInFlight: number;
    hasDlq: boolean;
  }>;
  snsTopics: Array<{
    name: string;
    arn: string;
  }>;
  cloudFrontDistributions: Array<{
    id: string;
    domainName: string;
    aliases: string[];
    status: string;
    enabled: boolean;
  }>;
  errors: string[];
}

export async function collectLiveInfrastructureOverview(options: {
  sessionState: ActiveSessionState;
  clients: AwsClientFactory;
  configManager: ConfigManager;
}): Promise<LiveInfrastructureOverview> {
  const { sessionState, clients, configManager } = options;
  const region = sessionState.region;
  const errors: string[] = [];

  const ec2Mgr = new Ec2Manager(clients.ec2(region));
  const ecsMgr = new EcsManager(clients.ecs(region));
  const rdsMgr = new RdsManager(clients.rds(region));
  const albMgr = new AlbManager(clients.elbv2(region));
  const tgMgr = new TargetGroupManager(clients.elbv2(region));
  const s3Mgr = new S3Manager((r) => clients.s3(r));
  const vpcMgr = new VpcManager(clients.ec2(region));
  const stackMgr = new StackManager(clients.cloudFormation(region));
  const lambdaMgr = new LambdaManager(clients.lambda(region));
  const sqsSnsMgr = new SqsSnsManager(clients.sqs(region), clients.sns(region));
  const cfMgr = new CloudFrontManager(clients.cloudFront());

  const [
    ec2Raw,
    clustersRaw,
    rdsRaw,
    albsRaw,
    tgsRaw,
    s3Raw,
    vpcsRaw,
    stacksRaw,
    lambdasRaw,
    queuesRaw,
    topicsRaw,
    cfRaw,
  ] = await Promise.all([
    ec2Mgr.listInstances().catch((e: Error) => {
      errors.push(`EC2: ${e.message}`);
      return [];
    }),
    ecsMgr.listClusters().catch((e: Error) => {
      errors.push(`ECS: ${e.message}`);
      return [];
    }),
    rdsMgr.listInstances().catch((e: Error) => {
      errors.push(`RDS: ${e.message}`);
      return [];
    }),
    albMgr.listLoadBalancers().catch((e: Error) => {
      errors.push(`ALB: ${e.message}`);
      return [];
    }),
    tgMgr.listTargetGroups().catch((e: Error) => {
      errors.push(`TargetGroups: ${e.message}`);
      return [];
    }),
    s3Mgr.listBuckets().catch((e: Error) => {
      errors.push(`S3: ${e.message}`);
      return [];
    }),
    vpcMgr.listVpcs().catch((e: Error) => {
      errors.push(`VPC: ${e.message}`);
      return [];
    }),
    stackMgr.listManagedStacks().catch((e: Error) => {
      errors.push(`CloudFormation: ${e.message}`);
      return [];
    }),
    lambdaMgr.listFunctions().catch((e: Error) => {
      errors.push(`Lambda: ${e.message}`);
      return [];
    }),
    sqsSnsMgr.listQueues().catch((e: Error) => {
      errors.push(`SQS: ${e.message}`);
      return [];
    }),
    sqsSnsMgr.listTopics().catch((e: Error) => {
      errors.push(`SNS: ${e.message}`);
      return [];
    }),
    cfMgr.listDistributions().catch((e: Error) => {
      errors.push(`CloudFront: ${e.message}`);
      return [];
    }),
  ]);

  const ecsServices: LiveInfrastructureOverview['ecsServices'] = [];
  for (const cluster of clustersRaw) {
    if (!cluster.clusterName) continue;
    const svcs = await ecsMgr.listServices(cluster.clusterName).catch((e: Error) => {
      errors.push(`ECS(${cluster.clusterName}): ${e.message}`);
      return [];
    });
    for (const s of svcs) {
      ecsServices.push({
        clusterName: cluster.clusterName,
        serviceName: s.serviceName ?? '',
        status: s.status ?? 'UNKNOWN',
        launchType: s.launchType ?? 'FARGATE',
        desiredCount: s.desiredCount ?? 0,
        runningCount: s.runningCount ?? 0,
        pendingCount: s.pendingCount ?? 0,
        taskDefinition: s.taskDefinition?.split('/').pop() ?? '-',
      });
    }
  }

  const tgHealthEntries = await Promise.all(
    tgsRaw.map(async (tg) => {
      const arn = tg.TargetGroupArn ?? '';
      const health = arn ? await tgMgr.inspectTargetHealth(arn).catch(() => []) : [];
      const healthyCount = health.filter((h) => h.TargetHealth?.State === 'healthy').length;
      const unhealthyCount = health.filter((h) => h.TargetHealth?.State === 'unhealthy').length;
      return {
        tg,
        summary: {
          name: tg.TargetGroupName ?? '',
          targetType: tg.TargetType ?? '',
          port: tg.Port ?? 0,
          healthyCount,
          unhealthyCount,
          totalTargets: health.length,
        },
      };
    }),
  );

  const ec2Instances = ec2Raw.map((i) => ({
    instanceId: i.InstanceId ?? '',
    name: i.Tags?.find((t) => t.Key === 'Name')?.Value ?? '-',
    instanceType: i.InstanceType ?? '-',
    state: i.State?.Name ?? 'unknown',
    privateIp: i.PrivateIpAddress ?? '-',
    publicIp: i.PublicIpAddress ?? '-',
    availabilityZone: i.Placement?.AvailabilityZone ?? '-',
    vpcId: i.VpcId ?? '-',
  }));

  const rdsDatabases = rdsRaw.map((d) => ({
    identifier: d.DBInstanceIdentifier ?? '',
    engine: d.Engine ?? '-',
    engineVersion: d.EngineVersion ?? '-',
    instanceClass: d.DBInstanceClass ?? '-',
    status: d.DBInstanceStatus ?? 'unknown',
    endpoint: d.Endpoint?.Address ? `${d.Endpoint.Address}:${d.Endpoint.Port ?? ''}` : '-',
    multiAz: Boolean(d.MultiAZ),
    publiclyAccessible: Boolean(d.PubliclyAccessible),
  }));

  const loadBalancers = albsRaw.map((lb) => {
    const arn = lb.LoadBalancerArn ?? '';
    const matchingTgs = tgHealthEntries
      .filter((entry) => entry.tg.LoadBalancerArns?.includes(arn))
      .map((entry) => entry.summary);
    return {
      name: lb.LoadBalancerName ?? '',
      arn,
      scheme: lb.Scheme ?? '-',
      state: lb.State?.Code ?? 'unknown',
      dnsName: lb.DNSName ?? '-',
      vpcId: lb.VpcId ?? '-',
      targetGroups: matchingTgs,
    };
  });

  const cloudFormationStacks = stacksRaw.map((st) => ({
    stackName: st.StackName ?? '',
    status: st.StackStatus ?? 'UNKNOWN',
    lastUpdated: (st.LastUpdatedTime ?? st.CreationTime)?.toISOString() ?? '-',
  }));

  const s3Buckets = s3Raw.map((b) => ({
    name: b.name,
    region: b.region ?? 'unknown',
    createdAt: b.creationDate?.toISOString().slice(0, 10) ?? '-',
  }));

  const vpcs = vpcsRaw.map((v) => ({
    vpcId: v.vpcId,
    name: v.name ?? '-',
    cidrBlock: v.cidrBlock,
    isDefault: v.isDefault,
  }));

  const localDeployments = redactSensitiveData(configManager.listDeployments());
  const recentOperations = redactSensitiveData(configManager.listOperationHistory({ limit: 20 }));

  const lambdaFunctions = lambdasRaw.map((f) => ({
    name: f.FunctionName ?? '',
    runtime: f.Runtime ?? '-',
    memoryMb: f.MemorySize ?? 0,
    timeoutSec: f.Timeout ?? 0,
    lastModified: f.LastModified ?? '-',
  }));

  const sqsQueues = queuesRaw.map((q) => ({
    name: q.name,
    isFifo: q.isFifo,
    messagesAvailable: q.messagesAvailable,
    messagesInFlight: q.messagesInFlight,
    hasDlq: q.hasDeadLetterQueue,
  }));

  const snsTopics = topicsRaw.map((t) => ({
    name: t.TopicArn?.split(':').pop() ?? '',
    arn: t.TopicArn ?? '',
  }));

  const cloudFrontDistributions = cfRaw.map((d) => ({
    id: d.Id ?? '',
    domainName: d.DomainName ?? '',
    aliases: d.Aliases?.Items ?? [],
    status: d.Status ?? 'Unknown',
    enabled: Boolean(d.Enabled),
  }));

  return {
    collectedAt: new Date().toISOString(),
    session: {
      accountId: sessionState.accountId,
      arn: sessionState.arn,
      region: sessionState.region,
      profileName: sessionState.profileName,
      authMethod: sessionState.authMethod,
    },
    summary: {
      runningEc2Count: ec2Instances.filter((i) => i.state === 'running').length,
      totalEc2Count: ec2Instances.length,
      ecsClustersCount: clustersRaw.length,
      ecsServicesCount: ecsServices.length,
      ecsRunningTasksCount: ecsServices.reduce((sum, s) => sum + s.runningCount, 0),
      rdsInstancesCount: rdsDatabases.length,
      albCount: loadBalancers.length,
      s3BucketsCount: s3Buckets.length,
      vpcsCount: vpcs.length,
      managedStacksCount: cloudFormationStacks.length,
      localDeploymentsCount: localDeployments.length,
      lambdaFunctionsCount: lambdaFunctions.length,
      sqsQueuesCount: sqsQueues.length,
      snsTopicsCount: snsTopics.length,
      cloudFrontDistributionsCount: cloudFrontDistributions.length,
    },
    ec2Instances,
    ecsServices,
    rdsDatabases,
    loadBalancers,
    cloudFormationStacks,
    s3Buckets,
    vpcs,
    localDeployments,
    recentOperations,
    lambdaFunctions,
    sqsQueues,
    snsTopics,
    cloudFrontDistributions,
    errors,
  };
}
