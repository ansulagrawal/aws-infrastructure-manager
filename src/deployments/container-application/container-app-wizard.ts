import * as p from '@clack/prompts';
import ora from 'ora';
import { CostEstimator } from '../../aws/providers/cost-estimator.js';
import { PricingProvider } from '../../aws/providers/pricing-provider.js';
import type { AppContext } from '../../cli/app.js';
import { showInfo, showKeyValue, showSuccess, showTable, showWarning } from '../../cli/display.js';
import { promptConfirm, promptSelect, promptText } from '../../cli/prompts.js';
import { resolveOrgDefaults } from '../../config/org-defaults.js';
import type { ApplicationBlueprint, ManagedResourceRef } from '../../config/schemas/index.js';
import { SubnetManager } from '../../networking/subnet-manager.js';
import { VpcManager } from '../../networking/vpc-manager.js';
import { ChangeSetManager } from '../../orchestration/change-set-manager.js';
import { DeploymentMonitor } from '../../orchestration/deployment-monitor.js';
import { StackManager } from '../../orchestration/stack-manager.js';
import {
  generateApplicationStackTemplate,
  type StackTemplateInput,
} from '../../orchestration/templates/application-stack-template.js';
import { AcmManager } from '../../resources/acm/acm-manager.js';
import { AlbManager } from '../../resources/alb/alb-manager.js';
import { EcrManager } from '../../resources/ecr/ecr-manager.js';
import { EcsManager, FARGATE_CPU_MEMORY_MATRIX } from '../../resources/ecs/ecs-manager.js';
import { RdsManager, type SupportedRdsEngine } from '../../resources/rds/rds-manager.js';
import {
  isZoneAuthoritativeForDomain,
  Route53Manager,
} from '../../resources/route53/route53-manager.js';
import { S3Manager } from '../../resources/s3/s3-manager.js';
import { formatUsd } from '../../utils/format.js';
import {
  domainNameSchema,
  resourceNameSchema,
  s3BucketNameSchema,
} from '../../utils/validation.js';
import { buildBlueprintDependencyGraph, createDeploymentManifest } from '../stack-planner.js';

export async function runContainerApplicationWizard(ctx: AppContext): Promise<void> {
  const active = ctx.session.requireActive();
  const region = active.region;

  const vpcMgr = new VpcManager(ctx.clients.ec2());
  const subnetMgr = new SubnetManager(ctx.clients.ec2());
  const ecsMgr = new EcsManager(ctx.clients.ecs());
  const ecrMgr = new EcrManager(ctx.clients.ecr());
  const albMgr = new AlbManager(ctx.clients.elbv2());
  const acmMgr = new AcmManager(ctx.clients.acm(), region);
  const r53Mgr = new Route53Manager(ctx.clients.route53());
  const rdsMgr = new RdsManager(ctx.clients.rds(), ctx.clients.secretsManager());
  const s3Mgr = new S3Manager((r) => ctx.clients.s3(r));
  const pricing = new PricingProvider(ctx.clients.pricing());

  p.note(
    'This wizard orchestrates an interconnected ECS Fargate application stack via AWS CloudFormation Change Sets, reusing existing infrastructure where selected.',
    'Deploy Complete Containerized Application',
  );

  const org = resolveOrgDefaults(ctx.configManager.loadSettings().organization);

  // 1. Application Basics
  const appName = await promptText({
    message: 'Application name:',
    defaultValue: `${org.companySlug}-api`,
    validate: (v) => {
      const r = resourceNameSchema.safeParse(v.trim());
      return r.success ? undefined : r.error.issues[0]?.message;
    },
  });
  const environment = await promptSelect<'development' | 'staging' | 'production' | 'sandbox'>({
    message: 'Environment:',
    options: [
      { value: 'production', label: 'production' },
      { value: 'staging', label: 'staging' },
      { value: 'development', label: 'development' },
      { value: 'sandbox', label: 'sandbox' },
    ],
  });

  // 2. Container & ECR
  const imageSource = await promptSelect<'existing-ecr' | 'new-ecr' | 'external'>({
    message: 'Container image source:',
    options: [
      { value: 'existing-ecr', label: 'Reuse existing ECR repository' },
      { value: 'new-ecr', label: 'Create new ECR repository' },
      {
        value: 'external',
        label: 'Use external container image URI (e.g. Docker Hub / GHCR / public ECR)',
      },
    ],
  });

  let ecrRepoName = appName;
  let _ecrRepoUri: string | undefined;
  let externalImageUri: string | undefined;
  let imageTag = 'latest';

  if (imageSource === 'existing-ecr') {
    const repos = await ecrMgr.listRepositories();
    if (repos.length > 0) {
      const chosen = await promptSelect({
        message: 'Select existing ECR repository:',
        options: repos.map((r) => ({
          value: r.repositoryName ?? '',
          label: r.repositoryName ?? '',
          hint: r.repositoryUri,
        })),
      });
      ecrRepoName = chosen;
      _ecrRepoUri = repos.find((r) => r.repositoryName === chosen)?.repositoryUri;
    } else {
      showWarning('No ECR repositories found; creating a new ECR repository.');
    }
    imageTag = await promptText({ message: 'Image tag:', defaultValue: 'latest' });
  } else if (imageSource === 'new-ecr') {
    ecrRepoName = await promptText({ message: 'New ECR repository name:', defaultValue: appName });
    imageTag = await promptText({ message: 'Image tag:', defaultValue: 'latest' });
  } else {
    externalImageUri = await promptText({
      message: 'Full container image URI (e.g. public.ecr.aws/nginx/nginx:latest):',
    });
  }

  const containerPort = Number(
    await promptText({ message: 'Container port:', defaultValue: '3000' }),
  );
  const healthCheckPath = await promptText({
    message: 'ALB health check path:',
    defaultValue: '/health',
  });
  const cpu = Number(
    await promptSelect({
      message: 'Fargate CPU:',
      options: Object.keys(FARGATE_CPU_MEMORY_MATRIX).map((c) => ({
        value: c,
        label: `${c} (${Number(c) / 1024} vCPU)`,
      })),
      initialValue: '512',
    }),
  );
  const memOpts = FARGATE_CPU_MEMORY_MATRIX[cpu] ?? [1024];
  const memory = Number(
    await promptSelect({
      message: 'Fargate Memory (MB):',
      options: memOpts.map((m) => ({ value: String(m), label: `${m} MB` })),
      initialValue: String(memOpts[0]),
    }),
  );
  const desiredCount = Number(
    await promptText({
      message: 'Desired task count:',
      defaultValue: environment === 'production' ? '2' : '1',
    }),
  );

  // 3. Networking (Reuse existing VPC or create new)
  const existing: NonNullable<StackTemplateInput['existing']> = {};
  const vpcs = await vpcMgr.listVpcs();
  const useExistingVpc =
    vpcs.length > 0 &&
    (await promptConfirm(
      'Reuse an existing VPC? (No = create new isolated VPC with public/private subnets)',
      false,
    ));

  let publicSubnetIds: string[] | undefined;
  let privateAppSubnetIds: string[] | undefined;
  let privateDbSubnetIds: string[] | undefined;

  if (useExistingVpc) {
    const vpcId = await promptSelect({
      message: 'Select existing VPC:',
      options: vpcs.map((v) => ({
        value: v.vpcId,
        label: `${v.vpcId} (${v.name ?? v.cidrBlock})`,
      })),
    });
    existing.vpcId = vpcId;
    const subs = await subnetMgr.listSubnets(vpcId);
    const pubs = subs.filter((s) => s.tier === 'public').map((s) => s.subnetId);
    const privs = subs.filter((s) => s.tier === 'private').map((s) => s.subnetId);
    publicSubnetIds = pubs.length >= 2 ? pubs.slice(0, 2) : subs.slice(0, 2).map((s) => s.subnetId);
    privateAppSubnetIds = privs.length >= 2 ? privs.slice(0, 2) : publicSubnetIds;
    privateDbSubnetIds = privs.length >= 2 ? privs.slice(0, 2) : privateAppSubnetIds;
    existing.publicSubnetIds = publicSubnetIds;
    existing.privateAppSubnetIds = privateAppSubnetIds;
    existing.privateDbSubnetIds = privateDbSubnetIds;
  }

  // 4. ECS Cluster
  const clusters = await ecsMgr.listClusters();
  const useExistingCluster =
    clusters.length > 0 && (await promptConfirm('Reuse an existing ECS Cluster?', false));
  if (useExistingCluster) {
    existing.ecsClusterName = await promptSelect({
      message: 'Select existing ECS Cluster:',
      options: clusters.map((c) => ({ value: c.clusterName ?? '', label: c.clusterName ?? '' })),
    });
  }

  // 5. ALB, Domain & SSL
  const enableAlb = await promptConfirm('Deploy behind an Application Load Balancer (ALB)?', true);
  let albScheme: 'internet-facing' | 'internal' = 'internet-facing';
  let useExistingAlb = false;
  let domainEnabled = false;
  let hostname: string | undefined;
  let enableHttps = false;

  if (enableAlb) {
    const existingAlbs = await albMgr.listLoadBalancers();
    useExistingAlb =
      existingAlbs.length > 0 &&
      (await promptConfirm('Reuse an existing ALB? (No = create dedicated ALB)', false));
    if (useExistingAlb) {
      const albArn = await promptSelect({
        message: 'Select existing ALB:',
        options: existingAlbs.map((lb) => ({
          value: lb.LoadBalancerArn ?? '',
          label: `${lb.LoadBalancerName} (${lb.DNSName})`,
        })),
      });
      const alb = existingAlbs.find((lb) => lb.LoadBalancerArn === albArn)!;
      existing.albArn = alb.LoadBalancerArn;
      existing.albDnsName = alb.DNSName;
      existing.albCanonicalHostedZoneId = alb.CanonicalHostedZoneId;
      existing.albSecurityGroupId = alb.SecurityGroups?.[0];
    } else {
      albScheme = await promptSelect<'internet-facing' | 'internal'>({
        message: 'ALB Scheme:',
        options: [
          { value: 'internet-facing', label: 'Internet-facing' },
          { value: 'internal', label: 'Internal' },
        ],
      });
    }

    domainEnabled = await promptConfirm(
      'Map a custom domain / subdomain (e.g. api.example.com)?',
      false,
    );
    if (domainEnabled) {
      hostname = await promptText({
        message: 'Hostname (e.g. api.example.com):',
        validate: (v) => {
          const r = domainNameSchema.safeParse(v.trim());
          return r.success ? undefined : r.error.issues[0]?.message;
        },
      });
      const zones = await r53Mgr.listHostedZones();
      const authZone = zones.find((z) => z.Name && isZoneAuthoritativeForDomain(z.Name, hostname!));
      if (authZone?.Id) {
        existing.hostedZoneId = authZone.Id;
        showInfo(`Matched authoritative Route 53 Hosted Zone: ${authZone.Name}`);
      } else {
        showWarning(
          `No authoritative Route 53 Hosted Zone found for ${hostname}. After deployment, create a CNAME record at your external DNS provider pointing to the ALB DNS name.`,
        );
      }

      enableHttps = await promptConfirm('Configure HTTPS :443 with an ACM SSL Certificate?', true);
      if (enableHttps) {
        const certs = (await acmMgr.listCertificates()).filter((c) => c.Status === 'ISSUED');
        if (
          certs.length > 0 &&
          (await promptConfirm('Select an existing ISSUED ACM certificate?', true))
        ) {
          existing.acmCertificateArn = await promptSelect({
            message: 'Select ACM Certificate:',
            options: certs.map((c) => ({
              value: c.CertificateArn ?? '',
              label: `${c.DomainName} (${c.CertificateArn})`,
            })),
          });
        } else {
          showWarning(
            'No ISSUED ACM certificate selected; HTTP :80 listener will be created so deployment does not fail waiting on DNS propagation. You can request/attach an ACM cert via Domains & SSL.',
          );
          enableHttps = false;
        }
      }
    }
  }

  // 6. RDS Database
  const enableDb = await promptConfirm('Provision or connect an RDS database?', false);
  let useExistingDb = false;
  let dbEngine: SupportedRdsEngine = 'postgres';
  let dbClass = 'db.t4g.micro';
  let dbMultiAz = false;

  if (enableDb) {
    const existingDbs = await rdsMgr.listInstances();
    useExistingDb =
      existingDbs.length > 0 &&
      (await promptConfirm('Connect to an existing RDS instance?', false));
    if (useExistingDb) {
      const dbId = await promptSelect({
        message: 'Select existing RDS instance:',
        options: existingDbs.map((d) => ({
          value: d.DBInstanceIdentifier ?? '',
          label: `${d.DBInstanceIdentifier} (${d.Engine})`,
        })),
      });
      const db = existingDbs.find((d) => d.DBInstanceIdentifier === dbId)!;
      existing.rdsEndpoint = db.Endpoint?.Address;
      existing.rdsSecretArn = db.MasterUserSecret?.SecretArn;
      dbEngine = (db.Engine as SupportedRdsEngine) ?? 'postgres';
    } else {
      dbEngine = await promptSelect<SupportedRdsEngine>({
        message: 'RDS Engine:',
        options: [
          { value: 'postgres', label: 'PostgreSQL' },
          { value: 'mysql', label: 'MySQL' },
          { value: 'mariadb', label: 'MariaDB' },
        ],
      });
      dbClass = await promptText({ message: 'DB Instance class:', defaultValue: 'db.t4g.micro' });
      dbMultiAz = await promptConfirm('Enable Multi-AZ?', environment === 'production');
    }
  }

  // 7. S3 Bucket
  const enableS3 = await promptConfirm('Create or connect an S3 storage bucket?', false);
  let useExistingS3 = false;
  let bucketName: string | undefined;
  if (enableS3) {
    const buckets = await s3Mgr.listBuckets();
    useExistingS3 =
      buckets.length > 0 && (await promptConfirm('Connect an existing S3 bucket?', false));
    if (useExistingS3) {
      bucketName = await promptSelect({
        message: 'Select S3 bucket:',
        options: buckets.map((b) => ({ value: b.name, label: b.name })),
      });
      existing.s3BucketName = bucketName;
    } else {
      bucketName = await promptText({
        message: 'New globally-unique S3 bucket name:',
        defaultValue: `${appName}-${environment}-assets-${active.accountId.slice(-4)}`,
        validate: (v) => {
          const r = s3BucketNameSchema.safeParse(v.trim());
          return r.success ? undefined : r.error.issues[0]?.message;
        },
      });
    }
  }

  const blueprint: ApplicationBlueprint = {
    application: { name: appName, environment, region },
    network: {
      useExistingVpc,
      vpcId: existing.vpcId,
      preset: environment === 'production' ? 'highly-available' : 'simple',
      publicSubnetIds,
      privateAppSubnetIds,
      privateDbSubnetIds,
      alb: enableAlb
        ? {
            enabled: true,
            useExisting: useExistingAlb,
            existingAlbArn: existing.albArn,
            type: 'application',
            scheme: albScheme,
            listeners: enableHttps
              ? [
                  { port: 80, protocol: 'HTTP', action: 'redirect-https' },
                  {
                    port: 443,
                    protocol: 'HTTPS',
                    action: 'forward',
                    certificate: existing.acmCertificateArn,
                  },
                ]
              : [{ port: 80, protocol: 'HTTP', action: 'forward' }],
            domain: domainEnabled
              ? {
                  enabled: true,
                  hostname,
                  hostedZoneId: existing.hostedZoneId,
                  externalDnsProvider: !existing.hostedZoneId,
                }
              : undefined,
          }
        : undefined,
    },
    compute: {
      type: 'ecs-fargate',
      useExistingCluster,
      clusterName: existing.ecsClusterName,
      image: {
        repository: ecrRepoName,
        tag: imageTag,
        useExistingEcr: imageSource === 'existing-ecr',
        externalImageUri,
      },
      cpu,
      memory,
      desiredCount,
      containerPort,
      healthCheckPath,
      environmentVariables: { NODE_ENV: environment },
      secretReferences: {},
    },
    database: enableDb
      ? {
          enabled: true,
          useExisting: useExistingDb,
          engine: dbEngine === 'sqlserver-ex' ? 'postgres' : dbEngine,
          instanceClass: dbClass,
          allocatedStorageGb: 20,
          databaseName: appName.replace(/[^a-zA-Z0-9]/g, ''),
          masterUsername: 'appadmin',
          publiclyAccessible: false,
          multiAz: dbMultiAz,
          encryption: true,
          backupRetention: 7,
          deletionProtection: environment === 'production',
          useSecretsManager: true,
        }
      : undefined,
    storage: enableS3
      ? {
          enabled: true,
          useExisting: useExistingS3,
          bucketName,
          versioning: true,
          encryption: 'AES256',
        }
      : undefined,
    security: { publicAccess: false, useSecretsManager: true },
    deployment: { automaticRollback: true, orchestration: 'cloudformation' },
  };

  // Build dependency graph & preview
  const graph = buildBlueprintDependencyGraph(blueprint, existing);
  p.note(graph.renderAsciiPlan(), 'Infrastructure Dependency & Creation Plan');

  const settings = ctx.configManager.loadSettings();
  if (settings.showCostEstimates) {
    const estimator = new CostEstimator(ctx.clients.pricing());
    const costReport = await estimator.estimateBlueprintDeployment(blueprint);
    showTable(
      `Estimated Monthly Cost (${region}) — Approximate`,
      ['Component', 'Configuration', 'Monthly (USD)', 'Notes'],
      costReport.items.map((i) => [
        i.component,
        i.configuration,
        formatUsd(i.estimatedMonthlyUsd),
        i.note,
      ]),
    );
    for (const w of costReport.costWarnings) {
      showWarning(`Cost Notice: ${w}`);
    }
    if (costReport.totalKnownMonthlyUsd > 0) {
      showInfo(
        `Estimated Known Monthly Subtotal: ${formatUsd(costReport.totalKnownMonthlyUsd)}${costReport.hasUnavailableItems ? ' (some SKUs unavailable; usage-based charges extra)' : ''}`,
      );
    }
  } else {
    void pricing;
  }

  const azs = await subnetMgr.listAvailabilityZones();
  const cfnData = generateApplicationStackTemplate({
    blueprint,
    existing,
    availabilityZones: azs,
  });

  const stackName = `aws-infra-${appName}-${environment}`.replace(/[^a-zA-Z0-9-]/g, '-');
  const stackMgr = new StackManager(ctx.clients.cloudFormation());
  const csMgr = new ChangeSetManager(ctx.clients.cloudFormation());
  const monitor = new DeploymentMonitor(stackMgr);

  const existingStack = await stackMgr.describeStack(stackName);
  const csType = existingStack ? 'UPDATE' : 'CREATE';
  const changeSetName = `cs-${Date.now()}`;

  const previewSpinner = ora(
    `Creating CloudFormation Change Set (${csType}) for ${stackName}...`,
  ).start();
  const preview = await csMgr.createAndDescribeChangeSet({
    stackName,
    changeSetName,
    changeSetType: csType,
    templateBody: cfnData.templateBody,
    parameters: cfnData.parameters,
    tags: { Application: appName, Environment: environment },
  });
  previewSpinner.stop();

  showTable(
    `CloudFormation Change Set Preview (${stackName})`,
    ['Action', 'Logical ID', 'Resource Type', 'Replacement'],
    preview.changes.map((c) => [c.action, c.logicalResourceId, c.resourceType, c.replacement]),
  );

  const confirmDeploy = await promptConfirm(
    `Execute CloudFormation Change Set on AWS Account ${active.accountId} (${region})?`,
    false,
  );
  if (!confirmDeploy) {
    await csMgr.deleteChangeSet(stackName, changeSetName).catch(() => {});
    showInfo('Deployment cancelled; Change Set deleted.');
    return;
  }

  // Save blueprint locally before executing
  ctx.blueprintManager.saveApplicationBlueprint(appName, blueprint);

  let finalStack: Awaited<ReturnType<typeof monitor.waitForStackCompletion>>;
  try {
    finalStack = await ctx.executor.execute({
      operation: csType === 'CREATE' ? 'DeployApplicationStack' : 'UpdateApplicationStack',
      resourceType: 'cloudformation-stack',
      resourceId: stackName,
      changesSummary: preview.changes,
      fn: async (spinner) => {
        await csMgr.executeChangeSet(stackName, changeSetName);
        return await monitor.waitForStackCompletion({
          stackName,
          operation: csType,
          onEvent: (msg) => {
            spinner.text = msg;
          },
        });
      },
    });
  } catch (err) {
    // Surface recent CloudFormation failure events & partial resources for safe recovery
    const events = await stackMgr.getRecentStackEvents(stackName, 10).catch(() => []);
    const failedEvents = events.filter((e) => e.ResourceStatus?.includes('FAILED'));
    if (failedEvents.length > 0) {
      showTable(
        `CloudFormation Failure Diagnostics (${stackName})`,
        ['Logical ID', 'Type', 'Status', 'Reason'],
        failedEvents.map((e) => [
          e.LogicalResourceId,
          e.ResourceType,
          e.ResourceStatus,
          e.ResourceStatusReason ?? '-',
        ]),
      );
    }
    const partialResources = await stackMgr.listStackResources(stackName).catch(() => []);
    const remaining = partialResources.filter((r) => r.ResourceStatus !== 'DELETE_COMPLETE');
    if (remaining.length > 0) {
      showWarning(
        `Stack ${stackName} still has ${remaining.length} resource(s). Use "Delete Infrastructure" -> "Delete Managed Application Stack" to clean up or retain stateful resources.`,
      );
    }
    throw err;
  }

  // Verify deployed resources & record manifest
  const stackResources = await stackMgr.listStackResources(stackName);
  const outputs = Object.fromEntries(
    (finalStack?.Outputs ?? []).map((o) => [o.OutputKey ?? '', o.OutputValue ?? '']),
  );

  const resourceRefs: ManagedResourceRef[] = stackResources.map((sr) => ({
    id: sr.PhysicalResourceId ?? sr.LogicalResourceId ?? '',
    type: mapCfnTypeToManagedType(sr.ResourceType ?? ''),
    name: sr.LogicalResourceId,
    ownership: 'cloudformation-managed',
    stackName,
    shared: false,
    region,
  }));

  if (existing.vpcId) {
    resourceRefs.push({
      id: existing.vpcId,
      type: 'vpc',
      ownership: 'reused-external',
      shared: true,
      region,
    });
    ctx.configManager.registerSharedResource({
      resourceId: existing.vpcId,
      type: 'vpc',
      accountId: active.accountId,
      region,
      dependents: [`${environment}/${appName}`],
      registeredAt: new Date().toISOString(),
    });
  }

  const manifest = createDeploymentManifest({
    blueprint,
    accountId: active.accountId,
    stackName,
    orchestrationMode: 'cloudformation',
    resources: resourceRefs,
    endpoints: {
      albDnsName: outputs['AlbDnsName'] ?? existing.albDnsName,
      domainUrl: outputs['DomainUrl'],
      rdsEndpoint: outputs['RdsEndpoint'] ?? existing.rdsEndpoint,
      ecrRepositoryUri: outputs['EcrRepositoryUri'] ?? existing.ecrRepositoryUri,
      s3BucketName: outputs['S3BucketName'] ?? existing.s3BucketName,
    },
    status: 'deployed',
  });

  const manifestPath = ctx.configManager.saveDeployment(manifest);

  showKeyValue('Deployment Complete & Verified', [
    ['Stack Name', stackName],
    ['Stack Status', finalStack?.StackStatus],
    ['ALB DNS Name', manifest.endpoints.albDnsName ?? '-'],
    [
      'Domain URL',
      manifest.endpoints.domainUrl ??
        (hostname ? `Configure external DNS CNAME -> ${manifest.endpoints.albDnsName}` : '-'),
    ],
    ['RDS Endpoint', manifest.endpoints.rdsEndpoint ?? '-'],
    ['ECR Repo URI', manifest.endpoints.ecrRepositoryUri ?? '-'],
    ['S3 Bucket', manifest.endpoints.s3BucketName ?? '-'],
    ['Manifest Saved', manifestPath],
  ]);

  showSuccess(`Application "${appName}" (${environment}) deployed successfully!`);
}

function mapCfnTypeToManagedType(cfnType: string): ManagedResourceRef['type'] {
  if (cfnType.includes('::VPC')) return 'vpc';
  if (cfnType.includes('::Subnet')) return 'subnet';
  if (cfnType.includes('::InternetGateway')) return 'igw';
  if (cfnType.includes('::NatGateway')) return 'nat';
  if (cfnType.includes('::RouteTable')) return 'route-table';
  if (cfnType.includes('::SecurityGroup')) return 'security-group';
  if (cfnType.includes('::S3::Bucket')) return 's3';
  if (cfnType.includes('::RDS::')) return 'rds';
  if (cfnType.includes('::SecretsManager::')) return 'secrets-manager';
  if (cfnType.includes('::ECR::')) return 'ecr';
  if (cfnType.includes('::ECS::Cluster')) return 'ecs-cluster';
  if (cfnType.includes('::ECS::TaskDefinition')) return 'ecs-task-definition';
  if (cfnType.includes('::ECS::Service')) return 'ecs-service';
  if (cfnType.includes('::LoadBalancer')) return 'alb';
  if (cfnType.includes('::TargetGroup')) return 'target-group';
  if (cfnType.includes('::Listener')) return 'listener';
  if (cfnType.includes('::Route53::RecordSet')) return 'route53-record';
  if (cfnType.includes('::IAM::Role')) return 'iam-role';
  return 'cloudformation-stack';
}
