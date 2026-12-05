import type { SecurityGroupManager } from '../networking/security-group-manager.js';
import { generateLeastPrivilegeSecretsPolicy } from '../permissions/policy-generator.js';
import type { EcsManager } from '../resources/ecs/ecs-manager.js';
import type { IamManager } from '../resources/iam/iam-manager.js';
import { getDefaultPortForEngine, type RdsManager } from '../resources/rds/rds-manager.js';
import { DependencyError, ValidationError } from '../utils/errors.js';

export interface ConnectRdsToEcsInput {
  rdsIdentifier: string;
  ecsClusterName: string;
  ecsServiceName: string;
  secretArn?: string;
}

export interface ConnectRdsToEcsPlan {
  rdsIdentifier: string;
  rdsEndpoint: string;
  rdsEngine: string;
  rdsPort: number;
  rdsVpcId: string;
  rdsSecurityGroupId: string;
  ecsVpcId: string;
  ecsSecurityGroupId: string;
  ecsExecutionRoleName: string;
  secretArn: string;
  sgRuleAlreadyPresent: boolean;
}

export class RdsEcsConnector {
  constructor(
    private readonly rdsMgr: RdsManager,
    private readonly ecsMgr: EcsManager,
    private readonly sgMgr: SecurityGroupManager,
    private readonly iamMgr: IamManager,
  ) {}

  public async prepareConnectionPlan(input: ConnectRdsToEcsInput): Promise<ConnectRdsToEcsPlan> {
    const db = await this.rdsMgr.getInstance(input.rdsIdentifier);
    if (!db) {
      throw new ValidationError(`RDS instance '${input.rdsIdentifier}' not found.`);
    }
    if (!db.Endpoint?.Address) {
      throw new ValidationError(
        `RDS instance '${input.rdsIdentifier}' does not have an available endpoint yet.`,
      );
    }

    const rdsVpcId = db.DBSubnetGroup?.VpcId;
    const rdsSgId = db.VpcSecurityGroups?.[0]?.VpcSecurityGroupId;
    if (!rdsVpcId || !rdsSgId) {
      throw new DependencyError(
        `RDS instance '${input.rdsIdentifier}' is missing VPC or Security Group metadata.`,
      );
    }

    const services = await this.ecsMgr.listServices(input.ecsClusterName);
    const svc = services.find((s) => s.serviceName === input.ecsServiceName);
    if (!svc) {
      throw new ValidationError(
        `ECS service '${input.ecsServiceName}' not found in cluster '${input.ecsClusterName}'.`,
      );
    }

    const ecsSgId = svc.networkConfiguration?.awsvpcConfiguration?.securityGroups?.[0];
    if (!ecsSgId) {
      throw new DependencyError(
        `ECS service '${input.ecsServiceName}' has no awsvpc security group configured.`,
      );
    }

    const ecsSg = await this.sgMgr.getSecurityGroup(ecsSgId);
    const ecsVpcId = ecsSg?.VpcId;
    if (!ecsVpcId) {
      throw new DependencyError(`Could not determine VPC for ECS security group '${ecsSgId}'.`);
    }

    if (ecsVpcId !== rdsVpcId) {
      throw new DependencyError(
        `VPC mismatch: ECS service is in ${ecsVpcId} while RDS '${input.rdsIdentifier}' is in ${rdsVpcId}.`,
        'Deploy ECS and RDS in the same VPC, or configure VPC Peering / Transit Gateway.',
      );
    }

    const secretArn = input.secretArn ?? db.MasterUserSecret?.SecretArn;
    if (!secretArn) {
      throw new ValidationError(
        `No Secrets Manager ARN found for RDS '${input.rdsIdentifier}'. Create or select a Secrets Manager secret rather than using plaintext passwords.`,
      );
    }

    const td = svc.taskDefinition
      ? await this.ecsMgr.describeTaskDefinition(svc.taskDefinition)
      : null;
    const execRoleArn = td?.executionRoleArn;
    if (!execRoleArn) {
      throw new ValidationError(
        `ECS task definition for '${input.ecsServiceName}' has no executionRoleArn.`,
      );
    }
    const ecsExecutionRoleName = execRoleArn.split('/').pop() ?? execRoleArn;

    const rdsPort = db.Endpoint.Port ?? getDefaultPortForEngine(db.Engine ?? 'postgres');
    const rdsSg = await this.sgMgr.getSecurityGroup(rdsSgId);
    const sgRuleAlreadyPresent = Boolean(
      rdsSg?.IpPermissions?.some(
        (perm) =>
          perm.FromPort === rdsPort &&
          perm.ToPort === rdsPort &&
          perm.UserIdGroupPairs?.some((g) => g.GroupId === ecsSgId),
      ),
    );

    return {
      rdsIdentifier: input.rdsIdentifier,
      rdsEndpoint: db.Endpoint.Address,
      rdsEngine: db.Engine ?? 'postgres',
      rdsPort,
      rdsVpcId,
      rdsSecurityGroupId: rdsSgId,
      ecsVpcId,
      ecsSecurityGroupId: ecsSgId,
      ecsExecutionRoleName,
      secretArn,
      sgRuleAlreadyPresent,
    };
  }

  public async executeConnection(
    plan: ConnectRdsToEcsPlan,
    region: string,
  ): Promise<{
    newTaskDefinitionArn: string;
  }> {
    // 1. Ensure RDS SG allows inbound DB port ONLY from ECS SG
    if (!plan.sgRuleAlreadyPresent) {
      await this.sgMgr.addIngressRules(plan.rdsSecurityGroupId, [
        {
          protocol: 'tcp',
          fromPort: plan.rdsPort,
          toPort: plan.rdsPort,
          sourceSecurityGroupId: plan.ecsSecurityGroupId,
          description: `Allow ${plan.rdsEngine} from ECS SG ${plan.ecsSecurityGroupId}`,
        },
      ]);
    }

    // 2. Grant ECS Execution Role least-privilege access to the Secrets Manager ARN
    const secretPolicy = generateLeastPrivilegeSecretsPolicy([plan.secretArn]);
    await this.iamMgr.mergeAndPutInlinePolicy({
      principalKind: 'role',
      principalName: plan.ecsExecutionRoleName,
      policyName: `AwsInfraMgr_RdsSecret_${plan.rdsIdentifier}`,
      incomingPolicy: secretPolicy,
    });

    // 3. Register updated Task Definition injecting DB_HOST/DB_PORT and Secrets Manager DB_USERNAME/DB_PASSWORD
    const services = await this.ecsMgr.listServices(plan.ecsVpcId).catch(() => []);
    void services; // clusterName required on update; caller passes cluster & service
    throw new ValidationError(
      'Use executeConnectionForService() with clusterName and serviceName.',
    );
  }

  public async executeConnectionForService(
    plan: ConnectRdsToEcsPlan,
    options: { clusterName: string; serviceName: string; region: string },
  ): Promise<{ newTaskDefinitionArn: string }> {
    if (!plan.sgRuleAlreadyPresent) {
      await this.sgMgr.addIngressRules(plan.rdsSecurityGroupId, [
        {
          protocol: 'tcp',
          fromPort: plan.rdsPort,
          toPort: plan.rdsPort,
          sourceSecurityGroupId: plan.ecsSecurityGroupId,
          description: `Allow ${plan.rdsEngine} from ECS SG ${plan.ecsSecurityGroupId}`,
        },
      ]);
    }

    const secretPolicy = generateLeastPrivilegeSecretsPolicy([plan.secretArn]);
    await this.iamMgr.mergeAndPutInlinePolicy({
      principalKind: 'role',
      principalName: plan.ecsExecutionRoleName,
      policyName: `AwsInfraMgr_RdsSecret_${plan.rdsIdentifier}`,
      incomingPolicy: secretPolicy,
    });

    const svcs = await this.ecsMgr.listServices(options.clusterName);
    const svc = svcs.find((s) => s.serviceName === options.serviceName);
    const currTd = svc?.taskDefinition
      ? await this.ecsMgr.describeTaskDefinition(svc.taskDefinition)
      : null;

    if (!currTd || !currTd.containerDefinitions?.[0]) {
      throw new ValidationError(
        `Could not load task definition for service '${options.serviceName}'.`,
      );
    }

    const newTd = await this.ecsMgr.registerTaskDefinition({
      family: currTd.family ?? options.serviceName,
      cpu: Number(currTd.cpu ?? 512),
      memoryMb: Number(currTd.memory ?? 1024),
      architecture: (currTd.runtimePlatform?.cpuArchitecture as 'X86_64' | 'ARM64') ?? 'X86_64',
      executionRoleArn: currTd.executionRoleArn!,
      taskRoleArn: currTd.taskRoleArn,
      logGroupName:
        currTd.containerDefinitions[0].logConfiguration?.options?.['awslogs-group'] ??
        `/ecs/${options.serviceName}`,
      logRegion:
        currTd.containerDefinitions[0].logConfiguration?.options?.['awslogs-region'] ??
        options.region,
      containers: currTd.containerDefinitions.map((c, idx) => {
        const envMap = Object.fromEntries(
          (c.environment ?? []).map((e) => [e.name!, e.value ?? '']),
        );
        const secMap = Object.fromEntries(
          (c.secrets ?? []).map((s) => [s.name!, s.valueFrom ?? '']),
        );
        if (idx === 0) {
          envMap['DB_HOST'] = plan.rdsEndpoint;
          envMap['DB_PORT'] = String(plan.rdsPort);
          envMap['DB_ENGINE'] = plan.rdsEngine;
          secMap['DB_USERNAME'] = `${plan.secretArn}:username::`;
          secMap['DB_PASSWORD'] = `${plan.secretArn}:password::`;
        }
        return {
          name: c.name!,
          image: c.image!,
          portMappings: (c.portMappings ?? []).map((pm) => ({
            containerPort: pm.containerPort ?? 3000,
            protocol: (pm.protocol as 'tcp' | 'udp') ?? 'tcp',
          })),
          essential: c.essential,
          environment: envMap,
          secrets: secMap,
        };
      }),
    });

    await this.ecsMgr.updateService({
      clusterName: options.clusterName,
      serviceName: options.serviceName,
      taskDefinitionArn: newTd.taskDefinitionArn,
      waitUntilStable: true,
    });

    return { newTaskDefinitionArn: newTd.taskDefinitionArn! };
  }
}
