import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RdsEcsConnector } from '../deployments/rds-ecs-connector.js';
import {
  buildPresetSecurityGroupRules,
  SecurityGroupManager,
  type SecurityGroupPreset,
  type SecurityGroupRuleSpec,
} from '../networking/security-group-manager.js';
import { SubnetManager } from '../networking/subnet-manager.js';
import { VpcManager, type VpcPresetName } from '../networking/vpc-manager.js';
import { IamDiscovery } from '../permissions/iam-discovery.js';
import type { S3PermissionPreset } from '../permissions/permission-presets.js';
import { generateS3PolicyDocument, MANAGED_SID_PREFIX } from '../permissions/policy-generator.js';
import { AcmManager } from '../resources/acm/acm-manager.js';
import { AlbManager } from '../resources/alb/alb-manager.js';
import { CloudFrontManager } from '../resources/cloudfront/cloudfront-manager.js';
import { CloudWatchLogsManager } from '../resources/cloudwatch/logs-manager.js';
import { Ec2Manager, type LaunchEc2Config, type OsFamily } from '../resources/ec2/ec2-manager.js';
import { EcrManager } from '../resources/ecr/ecr-manager.js';
import { EcsManager } from '../resources/ecs/ecs-manager.js';
import { IamManager } from '../resources/iam/iam-manager.js';
import { LambdaManager } from '../resources/lambda/lambda-manager.js';
import { SqsSnsManager } from '../resources/messaging/sqs-sns-manager.js';
import {
  assessRdsModificationImpact,
  type CreateRdsConfig,
  RdsManager,
  type RdsModifyPlan,
  type SupportedRdsEngine,
} from '../resources/rds/rds-manager.js';
import { Route53Manager } from '../resources/route53/route53-manager.js';
import { type S3CreateConfig, S3Manager } from '../resources/s3/s3-manager.js';
import { SecretsAndSsmManager } from '../resources/secrets-ssm/secrets-ssm-manager.js';
import { TargetGroupManager } from '../resources/target-groups/target-group-manager.js';
import {
  type ApiContext,
  type ApiResponse,
  assertDestructiveApiConfirmation,
  jsonResponse,
  parseJsonBody,
  runLoggedApiOperation,
} from './api-helpers.js';

/**
 * Handles all individual AWS service CRUD, lifecycle, permissions, and operational API routes.
 * Returns null if the URL does not match a service route.
 */
export async function handleServiceApiRoute(
  ctx: ApiContext,
  method: string,
  url: URL,
  bodyText: string,
): Promise<ApiResponse | null> {
  const path = url.pathname;
  const active = ctx.session.requireActive();

  // ---------------- S3 ----------------
  const s3Mgr = new S3Manager((r) => ctx.clients.s3(r));
  if (method === 'GET' && path === '/api/s3/buckets') {
    const regionFilter = url.searchParams.get('region') || undefined;
    return jsonResponse(200, { buckets: await s3Mgr.listBuckets(regionFilter) });
  }
  if (method === 'POST' && path === '/api/s3/buckets') {
    const body = parseJsonBody<S3CreateConfig>(bodyText);
    await runLoggedApiOperation({
      ctx,
      operation: 'CreateS3Bucket',
      resourceType: 's3',
      resourceId: body.bucketName,
      changesSummary: body,
      fn: () => s3Mgr.createBucket(body),
    });
    return jsonResponse(201, { ok: true, bucketName: body.bucketName });
  }
  const s3BucketMatch = path.match(/^\/api\/s3\/buckets\/([^/]+)$/);
  if (s3BucketMatch) {
    const bucketName = decodeURIComponent(s3BucketMatch[1]!);
    if (method === 'GET') {
      const [inspection, contents] = await Promise.all([
        s3Mgr.inspectBucket(bucketName),
        s3Mgr.inspectBucketContents(bucketName),
      ]);
      return jsonResponse(200, { inspection, contents });
    }
    if (method === 'PATCH') {
      const updates = parseJsonBody<Parameters<S3Manager['updateBucketSettings']>[1]>(bodyText);
      await runLoggedApiOperation({
        ctx,
        operation: 'UpdateS3Bucket',
        resourceType: 's3',
        resourceId: bucketName,
        changesSummary: updates,
        fn: () => s3Mgr.updateBucketSettings(bucketName, updates),
      });
      return jsonResponse(200, { ok: true });
    }
    if (method === 'DELETE') {
      const body = parseJsonBody<{
        confirmAccountId?: string;
        confirmText?: string;
        emptyFirst?: boolean;
      }>(bodyText);
      await assertDestructiveApiConfirmation({
        ctx,
        body,
        expectedText: bucketName,
        actionLabel: 'Delete S3 Bucket',
      });
      await runLoggedApiOperation({
        ctx,
        operation: 'DeleteS3Bucket',
        resourceType: 's3',
        resourceId: bucketName,
        fn: async () => {
          if (body.emptyFirst) {
            await s3Mgr.emptyNonLockedObjects(bucketName);
          }
          await s3Mgr.deleteBucket(bucketName);
        },
      });
      return jsonResponse(200, { ok: true });
    }
  }
  const s3PermMatch = path.match(/^\/api\/s3\/buckets\/([^/]+)\/permissions$/);
  if (method === 'POST' && s3PermMatch) {
    const bucketName = decodeURIComponent(s3PermMatch[1]!);
    const body = parseJsonBody<{
      principalKind: 'role' | 'user' | 'group';
      principalName: string;
      principalArn: string;
      preset: S3PermissionPreset;
      policyKind: 'identity-based' | 'bucket-policy';
      objectPrefix?: string;
      requireTls?: boolean;
    }>(bodyText);

    const doc = generateS3PolicyDocument({
      bucketName,
      preset: body.preset,
      policyKind: body.policyKind,
      principalType: body.principalKind,
      principalArn: body.principalArn,
      objectPrefix: body.objectPrefix,
      statementIdSuffix: `${bucketName}${body.principalName}`,
      requireTls: body.requireTls,
    });

    const result = await runLoggedApiOperation({
      ctx,
      operation:
        body.policyKind === 'bucket-policy' ? 'MergeS3BucketPolicy' : 'MergeIamInlineS3Policy',
      resourceType: 's3',
      resourceId: bucketName,
      changesSummary: doc,
      fn: () =>
        body.policyKind === 'bucket-policy'
          ? s3Mgr.mergeAndPutBucketPolicy(bucketName, doc, `${MANAGED_SID_PREFIX}S3`)
          : new IamManager(ctx.clients.iam()).mergeAndPutInlinePolicy({
              principalKind: body.principalKind,
              principalName: body.principalName,
              policyName: `${MANAGED_SID_PREFIX}S3_${bucketName}`,
              incomingPolicy: doc,
            }),
    });
    return jsonResponse(200, { ok: true, result, policyDocument: doc });
  }

  // ---------------- IAM ----------------
  const iamDisc = new IamDiscovery(ctx.clients.iam());
  const iamMgr = new IamManager(ctx.clients.iam());
  if (method === 'GET' && path === '/api/iam/principals') {
    return jsonResponse(200, { principals: await iamDisc.listAllPrincipals() });
  }
  if (method === 'GET' && path === '/api/iam/inspect') {
    const kind = (url.searchParams.get('kind') ?? 'role') as 'role' | 'user' | 'group';
    const name = url.searchParams.get('name') ?? '';
    return jsonResponse(200, await iamDisc.inspectPrincipalPolicies(kind, name));
  }
  if (method === 'POST' && path === '/api/iam/roles') {
    const body = parseJsonBody<{
      roleName: string;
      servicePrincipal: string;
      description?: string;
      managedPolicyArns?: string[];
      createInstanceProfile?: boolean;
    }>(bodyText);
    const created = await runLoggedApiOperation({
      ctx,
      operation: 'CreateIamServiceRole',
      resourceType: 'iam-role',
      resourceId: body.roleName,
      fn: () => iamMgr.createServiceRole(body),
    });
    return jsonResponse(201, { ok: true, ...created });
  }

  // ---------------- Networking & Security Groups ----------------
  const vpcMgr = new VpcManager(ctx.clients.ec2());
  const subnetMgr = new SubnetManager(ctx.clients.ec2());
  const sgMgr = new SecurityGroupManager(ctx.clients.ec2());

  if (method === 'GET' && path === '/api/networking/vpcs') {
    return jsonResponse(200, { vpcs: await vpcMgr.listVpcs() });
  }
  if (method === 'POST' && path === '/api/networking/vpcs') {
    const body = parseJsonBody<{
      name: string;
      environment: string;
      cidrBlock: string;
      preset: VpcPresetName;
      natGatewayMode: 'none' | 'single' | 'per-az';
      createS3GatewayEndpoint?: boolean;
    }>(bodyText);
    const created = await runLoggedApiOperation({
      ctx,
      operation: 'CreateVpcPreset',
      resourceType: 'vpc',
      resourceId: body.name,
      changesSummary: body,
      fn: () => vpcMgr.createVpcFromPreset(body),
    });
    return jsonResponse(201, { ok: true, topology: created });
  }
  const vpcMatch = path.match(/^\/api\/networking\/vpcs\/([^/]+)$/);
  if (vpcMatch) {
    const vpcId = decodeURIComponent(vpcMatch[1]!);
    if (method === 'GET') {
      return jsonResponse(200, await vpcMgr.inspectVpc(vpcId));
    }
    if (method === 'DELETE') {
      const body = parseJsonBody<{ confirmAccountId?: string; confirmText?: string }>(bodyText);
      await assertDestructiveApiConfirmation({
        ctx,
        body,
        expectedText: vpcId,
        actionLabel: 'Delete VPC',
      });
      await runLoggedApiOperation({
        ctx,
        operation: 'DeleteVpc',
        resourceType: 'vpc',
        resourceId: vpcId,
        fn: () => vpcMgr.deleteVpcSafely(vpcId),
      });
      return jsonResponse(200, { ok: true });
    }
  }
  if (method === 'POST' && path === '/api/networking/subnets') {
    const body = parseJsonBody<{
      vpcId: string;
      cidrBlock: string;
      availabilityZone: string;
      name: string;
      mapPublicIpOnLaunch?: boolean;
    }>(bodyText);
    const sub = await runLoggedApiOperation({
      ctx,
      operation: 'CreateSubnet',
      resourceType: 'subnet',
      resourceId: body.name,
      fn: () => subnetMgr.createSubnet(body),
    });
    return jsonResponse(201, { ok: true, subnet: sub });
  }
  if (method === 'GET' && path === '/api/networking/azs') {
    return jsonResponse(200, { availabilityZones: await subnetMgr.listAvailabilityZones() });
  }

  if (method === 'GET' && path === '/api/security-groups') {
    const vpcId = url.searchParams.get('vpcId') || undefined;
    return jsonResponse(200, { securityGroups: await sgMgr.listSecurityGroups(vpcId) });
  }
  if (method === 'POST' && path === '/api/security-groups') {
    const body = parseJsonBody<{
      groupName: string;
      vpcId: string;
      preset?: SecurityGroupPreset;
      description?: string;
      appPort?: number;
      dbPort?: number;
      sourceSecurityGroupId?: string;
      ingressRules?: SecurityGroupRuleSpec[];
      allowRiskyPublicRules?: boolean;
    }>(bodyText);
    const built = body.preset
      ? buildPresetSecurityGroupRules({
          preset: body.preset,
          appPort: body.appPort,
          dbPort: body.dbPort,
          sourceSecurityGroupId: body.sourceSecurityGroupId,
        })
      : {
          description: body.description ?? body.groupName,
          ingress: body.ingressRules ?? [],
          egress: [],
        };

    const groupId = await runLoggedApiOperation({
      ctx,
      operation: 'CreateSecurityGroup',
      resourceType: 'security-group',
      resourceId: body.groupName,
      changesSummary: body,
      fn: () =>
        sgMgr.createSecurityGroup({
          groupName: body.groupName,
          description: built.description,
          vpcId: body.vpcId,
          ingressRules: built.ingress,
          egressRules: built.egress,
          allowRiskyPublicRules: body.allowRiskyPublicRules,
        }),
    });
    return jsonResponse(201, { ok: true, groupId });
  }
  const sgMatch = path.match(/^\/api\/security-groups\/([^/]+)$/);
  if (sgMatch) {
    const groupId = decodeURIComponent(sgMatch[1]!);
    if (method === 'GET') {
      return jsonResponse(200, { securityGroup: await sgMgr.getSecurityGroup(groupId) });
    }
    if (method === 'DELETE') {
      const body = parseJsonBody<{ confirmAccountId?: string; confirmText?: string }>(bodyText);
      await assertDestructiveApiConfirmation({
        ctx,
        body,
        expectedText: groupId,
        actionLabel: 'Delete Security Group',
      });
      await runLoggedApiOperation({
        ctx,
        operation: 'DeleteSecurityGroup',
        resourceType: 'security-group',
        resourceId: groupId,
        fn: () => sgMgr.deleteSecurityGroup(groupId),
      });
      return jsonResponse(200, { ok: true });
    }
  }
  const sgRulesMatch = path.match(/^\/api\/security-groups\/([^/]+)\/rules$/);
  if (sgRulesMatch) {
    const groupId = decodeURIComponent(sgRulesMatch[1]!);
    const body = parseJsonBody<{
      rules: SecurityGroupRuleSpec[];
      allowRiskyPublicRules?: boolean;
    }>(bodyText);
    if (method === 'POST') {
      await runLoggedApiOperation({
        ctx,
        operation: 'AddSecurityGroupIngress',
        resourceType: 'security-group',
        resourceId: groupId,
        changesSummary: body.rules,
        fn: () => sgMgr.addIngressRules(groupId, body.rules, Boolean(body.allowRiskyPublicRules)),
      });
      return jsonResponse(200, { ok: true });
    }
    if (method === 'DELETE') {
      await runLoggedApiOperation({
        ctx,
        operation: 'RemoveSecurityGroupIngress',
        resourceType: 'security-group',
        resourceId: groupId,
        changesSummary: body.rules,
        fn: () => sgMgr.removeIngressRules(groupId, body.rules),
      });
      return jsonResponse(200, { ok: true });
    }
  }

  // ---------------- EC2 ----------------
  const ec2Mgr = new Ec2Manager(ctx.clients.ec2());
  if (method === 'GET' && path === '/api/ec2/instances') {
    return jsonResponse(200, { instances: await ec2Mgr.listInstances() });
  }
  if (method === 'GET' && path === '/api/ec2/amis') {
    const osFamily = (url.searchParams.get('osFamily') ?? 'amazon-linux-2023') as OsFamily;
    const arch = (url.searchParams.get('arch') ?? 'x86_64') as 'x86_64' | 'arm64';
    return jsonResponse(200, { amis: await ec2Mgr.discoverAmis(osFamily, arch) });
  }
  if (method === 'GET' && path === '/api/ec2/keypairs') {
    return jsonResponse(200, { keyPairs: await ec2Mgr.listKeyPairs() });
  }
  if (method === 'POST' && path === '/api/ec2/keypairs') {
    const body = parseJsonBody<{ keyName: string; keyType?: 'ed25519' | 'rsa' }>(bodyText);
    const created = await runLoggedApiOperation({
      ctx,
      operation: 'CreateEc2KeyPair',
      resourceType: 'ec2',
      resourceId: body.keyName,
      fn: () => ec2Mgr.createKeyPair(body.keyName, body.keyType ?? 'ed25519'),
    });
    const pemPath = join(ctx.configManager.getPaths().profiles, `${created.keyName}.pem`);
    writeFileSync(pemPath, created.keyMaterial, { encoding: 'utf8', mode: 0o400 });
    return jsonResponse(201, {
      ok: true,
      keyName: created.keyName,
      keyPairId: created.keyPairId,
      savedPemPath: pemPath,
    });
  }
  if (method === 'POST' && path === '/api/ec2/instances') {
    const body = parseJsonBody<LaunchEc2Config>(bodyText);
    const launched = await runLoggedApiOperation({
      ctx,
      operation: 'LaunchEc2Instances',
      resourceType: 'ec2',
      resourceId: body.name,
      changesSummary: { ...body, userData: body.userData ? '[script]' : undefined },
      fn: () => ec2Mgr.launchInstances(body),
    });
    return jsonResponse(201, { ok: true, instances: launched });
  }
  const ec2IdMatch = path.match(/^\/api\/ec2\/instances\/([^/]+)$/);
  if (ec2IdMatch) {
    const id = decodeURIComponent(ec2IdMatch[1]!);
    if (method === 'GET') {
      return jsonResponse(200, await ec2Mgr.inspectInstance(id));
    }
    if (method === 'PATCH') {
      const body = parseJsonBody<{
        instanceType?: string;
        securityGroupIds?: string[];
        iamProfile?: string;
        detailedMonitoring?: boolean;
        tags?: Record<string, string>;
      }>(bodyText);
      await runLoggedApiOperation({
        ctx,
        operation: 'UpdateEc2Instance',
        resourceType: 'ec2',
        resourceId: id,
        changesSummary: body,
        fn: async () => {
          if (body.instanceType) {
            await ec2Mgr.changeInstanceTypeInPlace({
              instanceId: id,
              newInstanceType: body.instanceType,
              restartAfterChange: true,
            });
          }
          if (body.securityGroupIds) await ec2Mgr.updateSecurityGroups(id, body.securityGroupIds);
          if (body.iamProfile) await ec2Mgr.updateIamInstanceProfile(id, body.iamProfile);
          if (body.detailedMonitoring !== undefined) {
            await ec2Mgr.setDetailedMonitoring(id, body.detailedMonitoring);
          }
          if (body.tags) await ec2Mgr.updateTags(id, body.tags);
        },
      });
      return jsonResponse(200, { ok: true });
    }
  }
  const ec2LifeMatch = path.match(/^\/api\/ec2\/instances\/([^/]+)\/lifecycle$/);
  if (method === 'POST' && ec2LifeMatch) {
    const id = decodeURIComponent(ec2LifeMatch[1]!);
    const body = parseJsonBody<{
      action: 'start' | 'stop' | 'reboot' | 'terminate';
      confirmAccountId?: string;
      confirmText?: string;
    }>(bodyText);

    if (body.action === 'terminate') {
      await assertDestructiveApiConfirmation({
        ctx,
        body,
        expectedText: id,
        actionLabel: 'Terminate EC2 Instance',
      });
    }

    await runLoggedApiOperation({
      ctx,
      operation: `Ec2_${body.action}`,
      resourceType: 'ec2',
      resourceId: id,
      fn: async () => {
        if (body.action === 'start') await ec2Mgr.startInstance(id);
        else if (body.action === 'stop') await ec2Mgr.stopInstance(id);
        else if (body.action === 'reboot') await ec2Mgr.rebootInstance(id);
        else if (body.action === 'terminate') await ec2Mgr.terminateInstance(id);
      },
    });
    return jsonResponse(200, { ok: true, action: body.action });
  }

  // ---------------- RDS & RDS+ECS Connector ----------------
  const rdsMgr = new RdsManager(ctx.clients.rds(), ctx.clients.secretsManager());
  if (method === 'GET' && path === '/api/rds/instances') {
    const [instances, clusters] = await Promise.all([
      rdsMgr.listInstances(),
      rdsMgr.listClusters(),
    ]);
    return jsonResponse(200, { instances, clusters });
  }
  if (method === 'GET' && path === '/api/rds/engines') {
    const engine = (url.searchParams.get('engine') ?? 'postgres') as SupportedRdsEngine;
    const versions = await rdsMgr.discoverEngineVersions(engine);
    return jsonResponse(200, { engine, versions });
  }
  if (method === 'POST' && path === '/api/rds/instances') {
    const body = parseJsonBody<CreateRdsConfig>(bodyText);
    const created = await runLoggedApiOperation({
      ctx,
      operation: 'CreateRdsDatabase',
      resourceType: 'rds',
      resourceId: body.identifier,
      changesSummary: { ...body, manualPassword: body.manualPassword ? '[REDACTED]' : undefined },
      fn: () => rdsMgr.createDatabase(body),
    });
    return jsonResponse(201, { ok: true, ...created });
  }
  const rdsIdMatch = path.match(/^\/api\/rds\/instances\/([^/]+)$/);
  if (rdsIdMatch) {
    const identifier = decodeURIComponent(rdsIdMatch[1]!);
    if (method === 'GET') {
      return jsonResponse(200, { instance: await rdsMgr.getInstance(identifier) });
    }
    if (method === 'PATCH') {
      const plan = parseJsonBody<Omit<RdsModifyPlan, 'identifier'>>(bodyText);
      const fullPlan: RdsModifyPlan = { ...plan, identifier };
      const impact = assessRdsModificationImpact(fullPlan);
      await runLoggedApiOperation({
        ctx,
        operation: 'ModifyRdsInstance',
        resourceType: 'rds',
        resourceId: identifier,
        changesSummary: fullPlan,
        fn: () => rdsMgr.modifyInstance(fullPlan),
      });
      return jsonResponse(200, { ok: true, impact });
    }
    if (method === 'DELETE') {
      const body = parseJsonBody<{
        confirmAccountId?: string;
        confirmText?: string;
        skipFinalSnapshot: boolean;
        finalSnapshotIdentifier?: string;
        disableDeletionProtectionConfirmed?: boolean;
      }>(bodyText);
      await assertDestructiveApiConfirmation({
        ctx,
        body,
        expectedText: identifier,
        actionLabel: 'Delete RDS Database',
      });
      await runLoggedApiOperation({
        ctx,
        operation: 'DeleteRdsInstance',
        resourceType: 'rds',
        resourceId: identifier,
        fn: () =>
          rdsMgr.deleteInstanceSafely({
            identifier,
            skipFinalSnapshot: body.skipFinalSnapshot,
            finalSnapshotIdentifier: body.finalSnapshotIdentifier,
            disableDeletionProtectionConfirmed: body.disableDeletionProtectionConfirmed,
          }),
      });
      return jsonResponse(200, { ok: true });
    }
  }
  const rdsLifeMatch = path.match(/^\/api\/rds\/instances\/([^/]+)\/lifecycle$/);
  if (method === 'POST' && rdsLifeMatch) {
    const identifier = decodeURIComponent(rdsLifeMatch[1]!);
    const body = parseJsonBody<{
      action: 'start' | 'stop' | 'reboot' | 'snapshot';
      snapshotIdentifier?: string;
    }>(bodyText);
    await runLoggedApiOperation({
      ctx,
      operation: `Rds_${body.action}`,
      resourceType: 'rds',
      resourceId: identifier,
      fn: async () => {
        if (body.action === 'start') await rdsMgr.startInstance(identifier);
        else if (body.action === 'stop') await rdsMgr.stopInstance(identifier);
        else if (body.action === 'reboot') await rdsMgr.rebootInstance(identifier);
        else if (body.action === 'snapshot') {
          await rdsMgr.createSnapshot(
            identifier,
            body.snapshotIdentifier ?? `${identifier}-snap-${Date.now()}`,
          );
        }
      },
    });
    return jsonResponse(200, { ok: true });
  }
  if (method === 'POST' && path === '/api/rds/connect-ecs') {
    const body = parseJsonBody<{
      rdsIdentifier: string;
      ecsClusterName: string;
      ecsServiceName: string;
      secretArn?: string;
      execute?: boolean;
    }>(bodyText);
    const connector = new RdsEcsConnector(
      rdsMgr,
      new EcsManager(ctx.clients.ecs(), ctx.clients.cloudWatchLogs()),
      sgMgr,
      iamMgr,
    );
    const plan = await connector.prepareConnectionPlan(body);
    if (!body.execute) {
      return jsonResponse(200, { ok: true, preview: true, plan });
    }
    const result = await runLoggedApiOperation({
      ctx,
      operation: 'ConnectRdsToEcs',
      resourceType: 'ecs-service',
      resourceId: body.ecsServiceName,
      changesSummary: plan,
      fn: () =>
        connector.executeConnectionForService(plan, {
          clusterName: body.ecsClusterName,
          serviceName: body.ecsServiceName,
          region: active.region,
        }),
    });
    return jsonResponse(200, { ok: true, preview: false, plan, ...result });
  }

  // ---------------- ECS & ECR ----------------
  const ecsMgr = new EcsManager(
    ctx.clients.ecs(),
    ctx.clients.cloudWatchLogs(),
    ctx.clients.autoScaling(),
  );
  const ecrMgr = new EcrManager(ctx.clients.ecr());

  if (method === 'GET' && path === '/api/ecs/clusters') {
    return jsonResponse(200, { clusters: await ecsMgr.listClusters() });
  }
  if (method === 'POST' && path === '/api/ecs/clusters') {
    const body = parseJsonBody<{ clusterName: string; containerInsights?: boolean }>(bodyText);
    const cluster = await runLoggedApiOperation({
      ctx,
      operation: 'CreateEcsCluster',
      resourceType: 'ecs-cluster',
      resourceId: body.clusterName,
      fn: () => ecsMgr.createCluster(body.clusterName, body.containerInsights ?? true),
    });
    return jsonResponse(201, { ok: true, cluster });
  }
  if (method === 'GET' && path === '/api/ecs/services') {
    const cluster = url.searchParams.get('cluster') ?? '';
    return jsonResponse(200, { services: await ecsMgr.listServices(cluster) });
  }
  if (method === 'GET' && path === '/api/ecs/tasks') {
    const cluster = url.searchParams.get('cluster') ?? '';
    const service = url.searchParams.get('service') ?? '';
    const [running, stopped] = await Promise.all([
      ecsMgr.listServiceTasks(cluster, service, 'RUNNING'),
      ecsMgr.listServiceTasks(cluster, service, 'STOPPED'),
    ]);
    return jsonResponse(200, { running, stopped });
  }
  if (method === 'PATCH' && path === '/api/ecs/services') {
    const body = parseJsonBody<{
      clusterName: string;
      serviceName: string;
      desiredCount?: number;
      forceNewDeployment?: boolean;
      taskDefinitionArn?: string;
    }>(bodyText);
    const svc = await runLoggedApiOperation({
      ctx,
      operation: 'UpdateEcsService',
      resourceType: 'ecs-service',
      resourceId: body.serviceName,
      changesSummary: body,
      fn: () => ecsMgr.updateService({ ...body, waitUntilStable: false }),
    });
    return jsonResponse(200, { ok: true, service: svc });
  }
  if (method === 'POST' && path === '/api/ecs/services/autoscaling') {
    const body = parseJsonBody<{
      clusterName: string;
      serviceName: string;
      minCapacity: number;
      maxCapacity: number;
      cpuTargetPercent?: number;
      memoryTargetPercent?: number;
    }>(bodyText);
    await runLoggedApiOperation({
      ctx,
      operation: 'ConfigureEcsAutoScaling',
      resourceType: 'ecs-service',
      resourceId: body.serviceName,
      changesSummary: body,
      fn: () => ecsMgr.configureAutoScaling(body),
    });
    return jsonResponse(200, { ok: true });
  }
  if (method === 'POST' && path === '/api/ecs/tasks/stop') {
    const body = parseJsonBody<{ clusterName: string; taskArn: string }>(bodyText);
    await runLoggedApiOperation({
      ctx,
      operation: 'StopEcsTask',
      resourceType: 'ecs-service',
      resourceId: body.taskArn,
      fn: () => ecsMgr.stopTask(body.clusterName, body.taskArn),
    });
    return jsonResponse(200, { ok: true });
  }
  if (method === 'DELETE' && path === '/api/ecs/services') {
    const body = parseJsonBody<{
      clusterName: string;
      serviceName: string;
      confirmAccountId?: string;
      confirmText?: string;
    }>(bodyText);
    await assertDestructiveApiConfirmation({
      ctx,
      body,
      expectedText: body.serviceName,
      actionLabel: 'Delete ECS Service',
    });
    await runLoggedApiOperation({
      ctx,
      operation: 'DeleteEcsService',
      resourceType: 'ecs-service',
      resourceId: body.serviceName,
      fn: () => ecsMgr.deleteService(body.clusterName, body.serviceName),
    });
    return jsonResponse(200, { ok: true });
  }

  if (method === 'GET' && path === '/api/ecr/repositories') {
    return jsonResponse(200, { repositories: await ecrMgr.listRepositories() });
  }
  if (method === 'POST' && path === '/api/ecr/repositories') {
    const body = parseJsonBody<Parameters<EcrManager['createRepository']>[0]>(bodyText);
    const repo = await runLoggedApiOperation({
      ctx,
      operation: 'CreateEcrRepository',
      resourceType: 'ecr',
      resourceId: body.repositoryName,
      changesSummary: body,
      fn: () => ecrMgr.createRepository(body),
    });
    return jsonResponse(201, { ok: true, repository: repo });
  }
  if (method === 'GET' && path === '/api/ecr/images') {
    const repo = url.searchParams.get('repository') ?? '';
    return jsonResponse(200, { images: await ecrMgr.listImages(repo) });
  }
  if (method === 'DELETE' && path === '/api/ecr/repositories') {
    const body = parseJsonBody<{
      repositoryName: string;
      force?: boolean;
      confirmAccountId?: string;
      confirmText?: string;
    }>(bodyText);
    await assertDestructiveApiConfirmation({
      ctx,
      body,
      expectedText: body.repositoryName,
      actionLabel: 'Delete ECR Repository',
    });
    await runLoggedApiOperation({
      ctx,
      operation: 'DeleteEcrRepository',
      resourceType: 'ecr',
      resourceId: body.repositoryName,
      fn: () => ecrMgr.deleteRepository(body.repositoryName, Boolean(body.force)),
    });
    return jsonResponse(200, { ok: true });
  }

  // ---------------- ALB, Target Groups, ACM & Route 53 ----------------
  const albMgr = new AlbManager(ctx.clients.elbv2());
  const tgMgr = new TargetGroupManager(ctx.clients.elbv2());
  const acmMgr = new AcmManager(ctx.clients.acm(), active.region);
  const r53Mgr = new Route53Manager(ctx.clients.route53());

  if (method === 'GET' && path === '/api/alb/load-balancers') {
    return jsonResponse(200, { loadBalancers: await albMgr.listLoadBalancers() });
  }
  if (method === 'GET' && path === '/api/alb/inspect') {
    const arn = url.searchParams.get('arn') ?? '';
    return jsonResponse(200, await albMgr.inspectLoadBalancer(arn));
  }
  if (method === 'POST' && path === '/api/alb/load-balancers') {
    const body = parseJsonBody<Parameters<AlbManager['createAlb']>[0]>(bodyText);
    const lb = await runLoggedApiOperation({
      ctx,
      operation: 'CreateAlb',
      resourceType: 'alb',
      resourceId: body.name,
      changesSummary: body,
      fn: () => albMgr.createAlb(body),
    });
    return jsonResponse(201, { ok: true, loadBalancer: lb });
  }
  if (method === 'POST' && path === '/api/alb/rules') {
    const body = parseJsonBody<Parameters<AlbManager['addListenerRule']>[0]>(bodyText);
    const rule = await runLoggedApiOperation({
      ctx,
      operation: 'CreateAlbListenerRule',
      resourceType: 'listener-rule',
      resourceId: `${body.listenerArn}:${body.priority}`,
      changesSummary: body,
      fn: () => albMgr.addListenerRule(body),
    });
    return jsonResponse(201, { ok: true, rule });
  }
  if (method === 'POST' && path === '/api/alb/listeners') {
    const body = parseJsonBody<{
      loadBalancerArn: string;
      protocol: 'HTTP' | 'HTTPS';
      port?: number;
      action?: 'forward' | 'redirect-https' | 'fixed-response';
      targetGroupArn?: string;
      certificateArn?: string;
    }>(bodyText);
    const listener = await runLoggedApiOperation({
      ctx,
      operation: 'CreateAlbListener',
      resourceType: 'listener',
      resourceId: body.loadBalancerArn,
      changesSummary: body,
      fn: () =>
        body.protocol === 'HTTPS'
          ? albMgr.createHttpsListener({
              loadBalancerArn: body.loadBalancerArn,
              port: body.port,
              certificateArn: body.certificateArn!,
              targetGroupArn: body.targetGroupArn!,
            })
          : albMgr.createHttpListener({
              loadBalancerArn: body.loadBalancerArn,
              port: body.port,
              action: body.action ?? 'redirect-https',
              targetGroupArn: body.targetGroupArn,
            }),
    });
    return jsonResponse(201, { ok: true, listener });
  }
  if (method === 'DELETE' && path === '/api/alb/load-balancers') {
    const body = parseJsonBody<{
      loadBalancerArn: string;
      confirmAccountId?: string;
      confirmText?: string;
    }>(bodyText);
    await assertDestructiveApiConfirmation({
      ctx,
      body,
      expectedText: body.loadBalancerArn,
      actionLabel: 'Delete ALB',
    });
    await runLoggedApiOperation({
      ctx,
      operation: 'DeleteAlb',
      resourceType: 'alb',
      resourceId: body.loadBalancerArn,
      fn: () => albMgr.deleteLoadBalancer(body.loadBalancerArn),
    });
    return jsonResponse(200, { ok: true });
  }
  if (method === 'GET' && path === '/api/target-groups') {
    return jsonResponse(200, { targetGroups: await tgMgr.listTargetGroups() });
  }
  if (method === 'POST' && path === '/api/target-groups') {
    const body = parseJsonBody<Parameters<TargetGroupManager['createTargetGroup']>[0]>(bodyText);
    const tg = await runLoggedApiOperation({
      ctx,
      operation: 'CreateTargetGroup',
      resourceType: 'target-group',
      resourceId: body.name,
      changesSummary: body,
      fn: () => tgMgr.createTargetGroup(body),
    });
    return jsonResponse(201, { ok: true, targetGroup: tg });
  }
  if (method === 'DELETE' && path === '/api/target-groups') {
    const body = parseJsonBody<{
      targetGroupArn: string;
      confirmAccountId?: string;
      confirmText?: string;
    }>(bodyText);
    await assertDestructiveApiConfirmation({
      ctx,
      body,
      expectedText: body.targetGroupArn,
      actionLabel: 'Delete Target Group',
    });
    await runLoggedApiOperation({
      ctx,
      operation: 'DeleteTargetGroup',
      resourceType: 'target-group',
      resourceId: body.targetGroupArn,
      fn: () => tgMgr.deleteTargetGroup(body.targetGroupArn),
    });
    return jsonResponse(200, { ok: true });
  }
  if (method === 'GET' && path === '/api/target-groups/health') {
    const arn = url.searchParams.get('arn') ?? '';
    return jsonResponse(200, { health: await tgMgr.inspectTargetHealth(arn) });
  }
  if (method === 'GET' && path === '/api/acm/certificates') {
    return jsonResponse(200, { certificates: await acmMgr.listCertificates() });
  }
  if (method === 'POST' && path === '/api/acm/certificates') {
    const body = parseJsonBody<{ domainName: string; subjectAlternativeNames?: string[] }>(
      bodyText,
    );
    const req = await runLoggedApiOperation({
      ctx,
      operation: 'RequestAcmCertificate',
      resourceType: 'acm-certificate',
      resourceId: body.domainName,
      fn: () => acmMgr.requestCertificate(body),
    });
    return jsonResponse(201, { ok: true, ...req });
  }
  if (method === 'GET' && path === '/api/route53/zones') {
    return jsonResponse(200, { zones: await r53Mgr.listHostedZones() });
  }
  if (method === 'POST' && path === '/api/route53/zones') {
    const body = parseJsonBody<{ domainName: string; comment?: string }>(bodyText);
    const zone = await runLoggedApiOperation({
      ctx,
      operation: 'CreateHostedZone',
      resourceType: 'route53-zone',
      resourceId: body.domainName,
      fn: () => r53Mgr.createHostedZone(body.domainName, body.comment),
    });
    return jsonResponse(201, { ok: true, zone });
  }
  if (method === 'GET' && path === '/api/route53/records') {
    const zoneId = url.searchParams.get('zoneId') ?? '';
    return jsonResponse(200, { records: await r53Mgr.listRecords(zoneId) });
  }
  if (method === 'POST' && path === '/api/route53/alias') {
    const body = parseJsonBody<Parameters<Route53Manager['upsertAlbAliasRecord']>[0]>(bodyText);
    await runLoggedApiOperation({
      ctx,
      operation: 'UpsertRoute53AlbAlias',
      resourceType: 'route53-record',
      resourceId: body.domainName,
      changesSummary: body,
      fn: () => r53Mgr.upsertAlbAliasRecord(body),
    });
    return jsonResponse(200, { ok: true });
  }

  // ---------------- Lambda, CloudWatch Logs, Secrets/SSM, SQS/SNS, CloudFront ----------------
  const lambdaMgr = new LambdaManager(ctx.clients.lambda());
  if (method === 'GET' && path === '/api/lambda/functions') {
    return jsonResponse(200, { functions: await lambdaMgr.listFunctions() });
  }
  const lambdaMatch = path.match(/^\/api\/lambda\/functions\/([^/]+)$/);
  if (lambdaMatch) {
    const fnName = decodeURIComponent(lambdaMatch[1]!);
    if (method === 'GET') {
      return jsonResponse(200, await lambdaMgr.inspectFunction(fnName));
    }
    if (method === 'PATCH') {
      const body = parseJsonBody<{
        memorySize?: number;
        timeoutSeconds?: number;
        environmentVariables?: Record<string, string>;
      }>(bodyText);
      const updated = await runLoggedApiOperation({
        ctx,
        operation: 'UpdateLambdaConfiguration',
        resourceType: 'lambda',
        resourceId: fnName,
        changesSummary: body,
        fn: () =>
          lambdaMgr.updateConfiguration({ ...body, functionName: fnName, mergeEnvironment: true }),
      });
      return jsonResponse(200, { ok: true, config: updated });
    }
    if (method === 'DELETE') {
      const body = parseJsonBody<{ confirmAccountId?: string; confirmText?: string }>(bodyText);
      await assertDestructiveApiConfirmation({
        ctx,
        body,
        expectedText: fnName,
        actionLabel: 'Delete Lambda Function',
      });
      await runLoggedApiOperation({
        ctx,
        operation: 'DeleteLambdaFunction',
        resourceType: 'lambda',
        resourceId: fnName,
        fn: () => lambdaMgr.deleteFunction(fnName),
      });
      return jsonResponse(200, { ok: true });
    }
  }
  const lambdaInvokeMatch = path.match(/^\/api\/lambda\/functions\/([^/]+)\/invoke$/);
  if (method === 'POST' && lambdaInvokeMatch) {
    const fnName = decodeURIComponent(lambdaInvokeMatch[1]!);
    const body = parseJsonBody<{ payload?: string }>(bodyText);
    const res = await runLoggedApiOperation({
      ctx,
      operation: 'InvokeLambdaTest',
      resourceType: 'lambda',
      resourceId: fnName,
      fn: () => lambdaMgr.invokeTest(fnName, body.payload ?? '{}'),
    });
    return jsonResponse(200, res);
  }

  const logsMgr = new CloudWatchLogsManager(ctx.clients.cloudWatchLogs());
  if (method === 'GET' && path === '/api/logs/groups') {
    const prefix = url.searchParams.get('prefix') || undefined;
    return jsonResponse(200, { groups: await logsMgr.listLogGroups(prefix) });
  }
  if (method === 'GET' && path === '/api/logs/events') {
    const logGroupName = url.searchParams.get('logGroup') ?? '';
    const minutesBack = Number(url.searchParams.get('minutes') ?? 60);
    const filterPattern = url.searchParams.get('pattern') || undefined;
    return jsonResponse(200, {
      events: await logsMgr.queryLogs({ logGroupName, minutesBack, filterPattern, limit: 100 }),
    });
  }
  if (method === 'POST' && path === '/api/logs/retention') {
    const body = parseJsonBody<{ logGroupName: string; retentionInDays: number }>(bodyText);
    await runLoggedApiOperation({
      ctx,
      operation: 'SetCloudWatchLogRetention',
      resourceType: 'cloudwatch-logs',
      resourceId: body.logGroupName,
      changesSummary: body,
      fn: () => logsMgr.setRetention(body.logGroupName, body.retentionInDays),
    });
    return jsonResponse(200, { ok: true });
  }

  const secMgr = new SecretsAndSsmManager(ctx.clients.secretsManager(), ctx.clients.ssm());
  if (method === 'GET' && path === '/api/secrets') {
    return jsonResponse(200, { secrets: await secMgr.listSecrets() });
  }
  if (method === 'POST' && path === '/api/secrets') {
    const body = parseJsonBody<{ name: string; description?: string; secretString: string }>(
      bodyText,
    );
    const res = await runLoggedApiOperation({
      ctx,
      operation: 'CreateSecret',
      resourceType: 'secrets-manager',
      resourceId: body.name,
      fn: () => secMgr.createSecret(body),
    });
    return jsonResponse(201, { ok: true, ...res });
  }
  if (method === 'POST' && path === '/api/secrets/reveal') {
    const body = parseJsonBody<{ secretId: string; confirmReveal: boolean }>(bodyText);
    if (!body.confirmReveal) {
      return jsonResponse(400, { ok: false, error: 'Explicit confirmReveal=true required.' });
    }
    return jsonResponse(200, { value: await secMgr.getSecretValue(body.secretId) });
  }
  if (method === 'GET' && path === '/api/ssm/parameters') {
    const prefix = url.searchParams.get('prefix') || undefined;
    return jsonResponse(200, { parameters: await secMgr.listParameters(prefix) });
  }
  if (method === 'POST' && path === '/api/ssm/parameters') {
    const body = parseJsonBody<{
      name: string;
      value: string;
      type: 'String' | 'StringList' | 'SecureString';
    }>(bodyText);
    const version = await runLoggedApiOperation({
      ctx,
      operation: 'PutSsmParameter',
      resourceType: 'ssm-parameter',
      resourceId: body.name,
      fn: () => secMgr.putParameter(body),
    });
    return jsonResponse(201, { ok: true, version });
  }
  if (method === 'POST' && path === '/api/ssm/parameters/reveal') {
    const body = parseJsonBody<{ name: string; withDecryption?: boolean; confirmReveal: boolean }>(
      bodyText,
    );
    if (!body.confirmReveal) {
      return jsonResponse(400, { ok: false, error: 'Explicit confirmReveal=true required.' });
    }
    return jsonResponse(
      200,
      await secMgr.getParameterValue(body.name, Boolean(body.withDecryption)),
    );
  }
  if (method === 'DELETE' && path === '/api/sqs/queues') {
    const body = parseJsonBody<{
      queueUrl: string;
      confirmAccountId?: string;
      confirmText?: string;
    }>(bodyText);
    const queueName = body.queueUrl.split('/').pop() ?? body.queueUrl;
    await assertDestructiveApiConfirmation({
      ctx,
      body,
      expectedText: queueName,
      actionLabel: 'Delete SQS Queue',
    });
    await runLoggedApiOperation({
      ctx,
      operation: 'DeleteSqsQueue',
      resourceType: 'sqs',
      resourceId: queueName,
      fn: () => msgMgr.deleteQueue(body.queueUrl),
    });
    return jsonResponse(200, { ok: true });
  }
  if (method === 'POST' && path === '/api/sns/subscribe') {
    const body = parseJsonBody<{
      topicArn: string;
      protocol: 'sqs' | 'email' | 'https' | 'lambda';
      endpoint: string;
    }>(bodyText);
    const subscriptionArn = await runLoggedApiOperation({
      ctx,
      operation: 'SubscribeSnsTopic',
      resourceType: 'sns',
      resourceId: body.topicArn,
      fn: () => msgMgr.subscribe(body),
    });
    return jsonResponse(201, { ok: true, subscriptionArn });
  }

  const msgMgr = new SqsSnsManager(ctx.clients.sqs(), ctx.clients.sns());
  if (method === 'GET' && path === '/api/sqs/queues') {
    return jsonResponse(200, { queues: await msgMgr.listQueues() });
  }
  if (method === 'POST' && path === '/api/sqs/queues') {
    const body = parseJsonBody<{ name: string; fifo: boolean; createDeadLetterQueue: boolean }>(
      bodyText,
    );
    const res = await runLoggedApiOperation({
      ctx,
      operation: 'CreateSqsQueue',
      resourceType: 'sqs',
      resourceId: body.name,
      changesSummary: body,
      fn: () => msgMgr.createQueue(body),
    });
    return jsonResponse(201, { ok: true, ...res });
  }
  if (method === 'POST' && path === '/api/sqs/send') {
    const body = parseJsonBody<{ queueUrl: string; messageBody: string; messageGroupId?: string }>(
      bodyText,
    );
    const messageId = await runLoggedApiOperation({
      ctx,
      operation: 'SendSqsMessage',
      resourceType: 'sqs',
      resourceId: body.queueUrl,
      fn: () => msgMgr.sendMessage(body.queueUrl, body.messageBody, body.messageGroupId),
    });
    return jsonResponse(200, { ok: true, messageId });
  }
  if (method === 'POST' && path === '/api/sqs/purge') {
    const body = parseJsonBody<{
      queueUrl: string;
      confirmAccountId?: string;
      confirmText?: string;
    }>(bodyText);
    const queueName = body.queueUrl.split('/').pop() ?? body.queueUrl;
    await assertDestructiveApiConfirmation({
      ctx,
      body,
      expectedText: queueName,
      actionLabel: 'Purge SQS Queue',
    });
    await runLoggedApiOperation({
      ctx,
      operation: 'PurgeSqsQueue',
      resourceType: 'sqs',
      resourceId: queueName,
      fn: () => msgMgr.purgeQueue(body.queueUrl),
    });
    return jsonResponse(200, { ok: true });
  }
  if (method === 'GET' && path === '/api/sns/topics') {
    return jsonResponse(200, { topics: await msgMgr.listTopics() });
  }
  if (method === 'POST' && path === '/api/sns/topics') {
    const body = parseJsonBody<{ name: string }>(bodyText);
    const topicArn = await runLoggedApiOperation({
      ctx,
      operation: 'CreateSnsTopic',
      resourceType: 'sns',
      resourceId: body.name,
      fn: () => msgMgr.createTopic(body.name),
    });
    return jsonResponse(201, { ok: true, topicArn });
  }
  if (method === 'POST' && path === '/api/sns/publish') {
    const body = parseJsonBody<{ topicArn: string; subject: string; message: string }>(bodyText);
    const messageId = await runLoggedApiOperation({
      ctx,
      operation: 'PublishSnsMessage',
      resourceType: 'sns',
      resourceId: body.topicArn,
      fn: () => msgMgr.publish(body.topicArn, body.subject, body.message),
    });
    return jsonResponse(200, { ok: true, messageId });
  }

  const cfMgr = new CloudFrontManager(ctx.clients.cloudFront());
  if (method === 'GET' && path === '/api/cloudfront/distributions') {
    return jsonResponse(200, { distributions: await cfMgr.listDistributions() });
  }
  if (method === 'POST' && path === '/api/cloudfront/invalidate') {
    const body = parseJsonBody<{ distributionId: string; paths: string[] }>(bodyText);
    const res = await runLoggedApiOperation({
      ctx,
      operation: 'CreateCloudFrontInvalidation',
      resourceType: 'cloudfront',
      resourceId: body.distributionId,
      changesSummary: body.paths,
      fn: () => cfMgr.createInvalidation(body.distributionId, body.paths),
    });
    return jsonResponse(201, { ok: true, ...res });
  }

  return null;
}
