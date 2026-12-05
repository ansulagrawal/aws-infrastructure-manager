import { randomUUID } from 'node:crypto';
import type {
  ApplicationBlueprint,
  DeploymentManifest,
  ManagedResourceRef,
} from '../config/schemas/index.js';
import { DependencyGraph } from '../core/dependency-engine.js';
import type { StackTemplateInput } from '../orchestration/templates/application-stack-template.js';
import { validateFargateCpuMemory } from '../resources/ecs/ecs-manager.js';

export function buildBlueprintDependencyGraph(
  blueprint: ApplicationBlueprint,
  existing: StackTemplateInput['existing'] = {},
): DependencyGraph {
  const graph = new DependencyGraph();
  const appName = blueprint.application.name;
  const env = blueprint.application.environment;

  // 1. VPC & Subnets
  const vpcId =
    blueprint.network.useExistingVpc && existing.vpcId ? existing.vpcId : `${appName}-${env}-vpc`;
  graph.addNode({
    id: 'vpc',
    type: 'vpc',
    label: vpcId,
    action: blueprint.network.useExistingVpc ? 'reuse' : 'create',
    ownership: blueprint.network.useExistingVpc ? 'reused-external' : 'cloudformation-managed',
    shared: blueprint.network.useExistingVpc,
    dependsOn: [],
  });

  graph.addNode({
    id: 'subnets',
    type: 'subnet',
    label: blueprint.network.useExistingVpc
      ? 'existing subnets'
      : 'public + private-app + private-db subnets',
    action: blueprint.network.useExistingVpc ? 'reuse' : 'create',
    ownership: blueprint.network.useExistingVpc ? 'reused-external' : 'cloudformation-managed',
    dependsOn: ['vpc'],
  });

  // 2. Security Groups
  if (blueprint.network.alb?.enabled) {
    graph.addNode({
      id: 'alb-sg',
      type: 'security-group',
      label: existing.albSecurityGroupId ?? `${appName}-${env}-alb-sg`,
      action: existing.albSecurityGroupId ? 'reuse' : 'create',
      ownership: existing.albSecurityGroupId ? 'reused-external' : 'cloudformation-managed',
      dependsOn: ['vpc'],
    });
  }

  graph.addNode({
    id: 'app-sg',
    type: 'security-group',
    label: `${appName}-${env}-app-sg`,
    action: 'create',
    ownership: 'cloudformation-managed',
    dependsOn: blueprint.network.alb?.enabled ? ['vpc', 'alb-sg'] : ['vpc'],
  });

  // 3. Storage (S3)
  if (blueprint.storage?.enabled) {
    graph.addNode({
      id: 's3-bucket',
      type: 's3',
      label: existing.s3BucketName ?? blueprint.storage.bucketName ?? `${appName}-${env}-assets`,
      action: blueprint.storage.useExisting ? 'reuse' : 'create',
      ownership: blueprint.storage.useExisting ? 'reused-external' : 'cloudformation-managed',
      dependsOn: [],
    });
  }

  // 4. Database (RDS + Secrets Manager)
  if (blueprint.database?.enabled) {
    graph.addNode({
      id: 'rds-db',
      type: 'rds',
      label: existing.rdsEndpoint ?? `${appName}-${env}-db (${blueprint.database.engine})`,
      action: blueprint.database.useExisting ? 'reuse' : 'create',
      ownership: blueprint.database.useExisting ? 'reused-external' : 'cloudformation-managed',
      dependsOn: ['subnets', 'app-sg'],
    });
  }

  // 5. ACM & Route 53 Hosted Zone
  if (blueprint.network.alb?.enabled && existing.acmCertificateArn) {
    graph.addNode({
      id: 'acm-cert',
      type: 'acm-certificate',
      label: existing.acmCertificateArn.split('/').pop() ?? 'ACM Certificate',
      action: 'reuse',
      ownership: 'reused-external',
      dependsOn: [],
    });
  }

  // 6. ALB & Target Group
  if (blueprint.network.alb?.enabled) {
    graph.addNode({
      id: 'target-group',
      type: 'target-group',
      label: `${appName}-${env}-tg`,
      action: 'create',
      ownership: 'cloudformation-managed',
      dependsOn: ['vpc'],
    });

    const albDeps = ['subnets', 'alb-sg', 'target-group'];
    if (existing.acmCertificateArn) albDeps.push('acm-cert');

    graph.addNode({
      id: 'alb',
      type: 'alb',
      label: existing.albDnsName ?? `${appName}-${env}-alb`,
      action: blueprint.network.alb.useExisting ? 'reuse' : 'create',
      ownership: blueprint.network.alb.useExisting ? 'reused-external' : 'cloudformation-managed',
      shared: blueprint.network.alb.useExisting,
      dependsOn: albDeps,
    });
  }

  // 7. Compute (ECS Fargate or EC2)
  if (blueprint.compute.type === 'ecs-fargate') {
    validateFargateCpuMemory(blueprint.compute.cpu, blueprint.compute.memory);

    if (blueprint.compute.image && !blueprint.compute.image.externalImageUri) {
      graph.addNode({
        id: 'ecr-repo',
        type: 'ecr',
        label: blueprint.compute.image.repository,
        action: blueprint.compute.image.useExistingEcr ? 'reuse' : 'create',
        ownership: blueprint.compute.image.useExistingEcr
          ? 'reused-external'
          : 'cloudformation-managed',
        dependsOn: [],
      });
    }

    graph.addNode({
      id: 'ecs-cluster',
      type: 'ecs-cluster',
      label: existing.ecsClusterName ?? `${appName}-${env}-cluster`,
      action: blueprint.compute.useExistingCluster ? 'reuse' : 'create',
      ownership: blueprint.compute.useExistingCluster
        ? 'reused-external'
        : 'cloudformation-managed',
      shared: blueprint.compute.useExistingCluster,
      dependsOn: [],
    });

    const iamDeps: string[] = [];
    if (blueprint.database?.enabled) iamDeps.push('rds-db');
    if (blueprint.storage?.enabled) iamDeps.push('s3-bucket');

    graph.addNode({
      id: 'ecs-iam-roles',
      type: 'iam-role',
      label: `${appName}-${env}-ecs-roles`,
      action: 'create',
      ownership: 'cloudformation-managed',
      dependsOn: iamDeps,
    });

    const tdDeps = ['ecs-iam-roles'];
    if (graph.getNode('ecr-repo')) tdDeps.push('ecr-repo');
    graph.addNode({
      id: 'ecs-task-def',
      type: 'ecs-task-definition',
      label: `${appName}-${env}`,
      action: 'create',
      ownership: 'cloudformation-managed',
      dependsOn: tdDeps,
    });

    const svcDeps = ['ecs-cluster', 'ecs-task-def', 'subnets', 'app-sg'];
    if (blueprint.network.alb?.enabled) svcDeps.push('alb', 'target-group');
    graph.addNode({
      id: 'ecs-service',
      type: 'ecs-service',
      label: `${appName}-${env}-service`,
      action: 'create',
      ownership: 'cloudformation-managed',
      dependsOn: svcDeps,
    });
  } else {
    const ec2Deps = ['subnets', 'app-sg'];
    if (blueprint.network.alb?.enabled) ec2Deps.push('alb', 'target-group');
    if (blueprint.database?.enabled) ec2Deps.push('rds-db');
    graph.addNode({
      id: 'ec2-app',
      type: 'ec2',
      label: `${appName}-${env}-ec2`,
      action: 'create',
      ownership: 'application-managed',
      dependsOn: ec2Deps,
    });
  }

  // 8. Route 53 DNS
  if (
    blueprint.network.alb?.domain?.enabled &&
    blueprint.network.alb.domain.hostname &&
    existing.hostedZoneId
  ) {
    graph.addNode({
      id: 'route53-record',
      type: 'route53-record',
      label: blueprint.network.alb.domain.hostname,
      action: 'create',
      ownership: 'cloudformation-managed',
      dependsOn: ['alb'],
    });
  }

  return graph;
}

export function createDeploymentManifest(options: {
  blueprint: ApplicationBlueprint;
  accountId: string;
  stackName?: string;
  orchestrationMode: DeploymentManifest['orchestrationMode'];
  resources: ManagedResourceRef[];
  endpoints: DeploymentManifest['endpoints'];
  status: DeploymentManifest['status'];
}): DeploymentManifest {
  const now = new Date().toISOString();
  return {
    version: '1.0',
    deploymentId: randomUUID(),
    applicationName: options.blueprint.application.name,
    environment: options.blueprint.application.environment,
    accountId: options.accountId,
    region: options.blueprint.application.region,
    orchestrationMode: options.orchestrationMode,
    stackName: options.stackName,
    blueprintName: options.blueprint.application.name,
    status: options.status,
    createdAt: now,
    updatedAt: now,
    resources: options.resources,
    endpoints: options.endpoints,
    tags: {
      Application: options.blueprint.application.name,
      Environment: options.blueprint.application.environment,
      ManagedBy: 'aws-infrastructure-manager',
      ...options.blueprint.application.tags,
    },
  };
}
