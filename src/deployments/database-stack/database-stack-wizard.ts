import * as p from '@clack/prompts';
import type { AppContext } from '../../cli/app.js';
import { showInfo, showKeyValue, showSuccess, showWarning } from '../../cli/display.js';
import { promptConfirm, promptSelect, promptText } from '../../cli/prompts.js';
import { SecurityGroupManager } from '../../networking/security-group-manager.js';
import { EcsManager } from '../../resources/ecs/ecs-manager.js';
import { IamManager } from '../../resources/iam/iam-manager.js';
import { getDefaultPortForEngine, RdsManager } from '../../resources/rds/rds-manager.js';
import { runRdsWizard } from '../../resources/rds/rds-wizard.js';
import { RdsEcsConnector } from '../rds-ecs-connector.js';

export async function runDatabaseStackWizard(ctx: AppContext): Promise<void> {
  const mode = await promptSelect({
    message: 'Database Stack & Application Connectivity:',
    options: [
      { value: 'create-standalone', label: 'Deploy Standalone Private RDS Database' },
      {
        value: 'connect-ecs',
        label: 'Connect Existing RDS Database to ECS Fargate Service (SG + Secrets Manager)',
      },
      { value: 'back', label: 'Back' },
    ],
  });

  if (mode === 'back') return;

  if (mode === 'create-standalone') {
    await runRdsWizard(ctx);
    return;
  }

  await connectRdsToEcsWizard(ctx);
}

export async function connectRdsToEcsWizard(ctx: AppContext): Promise<void> {
  const active = ctx.session.requireActive();
  const rdsMgr = new RdsManager(ctx.clients.rds(), ctx.clients.secretsManager());
  const ecsMgr = new EcsManager(ctx.clients.ecs(), ctx.clients.cloudWatchLogs());
  const sgMgr = new SecurityGroupManager(ctx.clients.ec2());
  const iamMgr = new IamManager(ctx.clients.iam());
  const connector = new RdsEcsConnector(rdsMgr, ecsMgr, sgMgr, iamMgr);

  const dbs = await rdsMgr.listInstances();
  if (dbs.length === 0) {
    showWarning('No RDS instances found in the active region.');
    return;
  }

  const rdsIdentifier = await promptSelect({
    message: 'Select target RDS database:',
    options: dbs.map((d) => ({
      value: d.DBInstanceIdentifier ?? '',
      label: `${d.DBInstanceIdentifier} (${d.Engine}, port ${d.Endpoint?.Port ?? getDefaultPortForEngine(d.Engine ?? 'postgres')})`,
      hint: d.Endpoint?.Address,
    })),
  });

  const clusters = await ecsMgr.listClusters();
  if (clusters.length === 0) {
    showWarning('No ECS clusters found in the active region.');
    return;
  }
  const clusterName = await promptSelect({
    message: 'Select ECS Cluster:',
    options: clusters.map((c) => ({ value: c.clusterName ?? '', label: c.clusterName ?? '' })),
  });

  const services = await ecsMgr.listServices(clusterName);
  if (services.length === 0) {
    showWarning(`No ECS services found in cluster ${clusterName}.`);
    return;
  }
  const serviceName = await promptSelect({
    message: 'Select ECS Service to wire to RDS:',
    options: services.map((s) => ({ value: s.serviceName ?? '', label: s.serviceName ?? '' })),
  });

  const selectedDb = dbs.find((d) => d.DBInstanceIdentifier === rdsIdentifier)!;
  let secretArn = selectedDb.MasterUserSecret?.SecretArn;
  if (!secretArn) {
    showInfo(
      'RDS instance does not have a MasterUserSecret ARN attached; provide an existing Secrets Manager ARN.',
    );
    secretArn = await promptText({
      message: 'Secrets Manager ARN (containing username & password JSON keys):',
      validate: (v) =>
        v.startsWith('arn:aws:secretsmanager:') ? undefined : 'Must be a valid Secrets Manager ARN',
    });
  }

  const plan = await connector.prepareConnectionPlan({
    rdsIdentifier,
    ecsClusterName: clusterName,
    ecsServiceName: serviceName,
    secretArn,
  });

  showKeyValue('RDS + ECS Connectivity Plan', [
    ['RDS Endpoint', `${plan.rdsEndpoint}:${plan.rdsPort} (${plan.rdsEngine})`],
    ['VPC Match', `${plan.rdsVpcId} == ${plan.ecsVpcId}`],
    [
      'RDS Security Group',
      `${plan.rdsSecurityGroupId} (allow ${plan.rdsPort} from ${plan.ecsSecurityGroupId})`,
    ],
    ['SG Rule Status', plan.sgRuleAlreadyPresent ? 'Already present' : 'Will be added'],
    ['ECS Execution Role', `${plan.ecsExecutionRoleName} (grant GetSecretValue on Secret ARN)`],
    ['Secrets Manager ARN', plan.secretArn],
    ['Plaintext Secrets in Env', 'NONE (injected via ECS secrets valueFrom)'],
  ]);

  p.note(
    `ECS Task Definition will receive:\n  Env: DB_HOST, DB_PORT, DB_ENGINE\n  Secrets: DB_USERNAME, DB_PASSWORD (from ${plan.secretArn})`,
    'Container Configuration Preview',
  );

  if (
    !(await promptConfirm(
      'Apply SG rule, IAM policy, and roll out updated ECS Task Definition?',
      false,
    ))
  ) {
    return;
  }

  const res = await ctx.executor.execute({
    operation: 'ConnectRdsToEcs',
    resourceType: 'ecs-service',
    resourceId: serviceName,
    changesSummary: plan,
    fn: () =>
      connector.executeConnectionForService(plan, {
        clusterName,
        serviceName,
        region: active.region,
      }),
  });

  showSuccess(
    `Connected ${rdsIdentifier} -> ${serviceName} (Task Def: ${res.newTaskDefinitionArn})`,
  );
}
