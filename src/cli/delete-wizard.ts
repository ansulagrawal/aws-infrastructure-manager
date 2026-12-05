import * as p from '@clack/prompts';
import { DeletionSafetyEngine } from '../core/deletion-engine.js';
import { DeploymentMonitor } from '../orchestration/deployment-monitor.js';
import { StackManager } from '../orchestration/stack-manager.js';
import { runAlbWizard } from '../resources/alb/alb-wizard.js';
import { runEc2Wizard } from '../resources/ec2/ec2-wizard.js';
import { runEcsWizard } from '../resources/ecs/ecs-wizard.js';
import { runNetworkingWizard } from '../resources/networking/networking-wizard.js';
import { runRdsWizard } from '../resources/rds/rds-wizard.js';
import { runS3Wizard } from '../resources/s3/s3-wizard.js';
import type { AppContext } from './app.js';
import { showInfo, showSuccess, showTable, showWarning } from './display.js';
import { promptConfirm, promptMultiSelect, promptSelect } from './prompts.js';

export async function runDeleteInfrastructureWizard(ctx: AppContext): Promise<void> {
  const choice = await promptSelect({
    message: 'Safe Infrastructure Deletion:',
    options: [
      {
        value: 'stack',
        label: 'Delete Managed Application Stack (with dependency & retention protection)',
      },
      {
        value: 'individual',
        label: 'Delete Individual Resource (S3 / EC2 / RDS / ECS / ALB / VPC)',
      },
      { value: 'back', label: 'Back' },
    ],
  });

  if (choice === 'back') return;

  if (choice === 'individual') {
    const svc = await promptSelect({
      message: 'Select service:',
      options: [
        { value: 's3', label: 'Amazon S3' },
        { value: 'ec2', label: 'Amazon EC2' },
        { value: 'rds', label: 'Amazon RDS' },
        { value: 'ecs', label: 'Amazon ECS' },
        { value: 'alb', label: 'ALB & Target Groups' },
        { value: 'vpc', label: 'Networking (VPC / SG)' },
      ],
    });
    if (svc === 's3') await runS3Wizard(ctx);
    else if (svc === 'ec2') await runEc2Wizard(ctx);
    else if (svc === 'rds') await runRdsWizard(ctx);
    else if (svc === 'ecs') await runEcsWizard(ctx);
    else if (svc === 'alb') await runAlbWizard(ctx);
    else if (svc === 'vpc') await runNetworkingWizard(ctx);
    return;
  }

  const manifests = ctx.configManager.listDeployments();
  if (manifests.length === 0) {
    showInfo('No local application deployment manifests found.');
    return;
  }

  const chosen = await promptSelect({
    message: 'Select application deployment to remove/delete:',
    options: manifests.map((m) => ({
      value: `${m.environment}:${m.applicationName}`,
      label: `${m.applicationName} (${m.environment})`,
      hint: `${m.resources.length} tracked resource(s) | ${m.stackName ?? m.orchestrationMode}`,
    })),
  });
  const [env, appName] = chosen.split(':');
  const manifest = ctx.configManager.loadDeployment(env!, appName!)!;
  const safetyEngine = new DeletionSafetyEngine(ctx.configManager);
  const analysis = safetyEngine.analyzeManifestDeletion(manifest);

  if (analysis.sharedResourcesToRetain.length > 0) {
    showTable(
      'Shared / External Resources Protected from Deletion',
      ['Type', 'Resource ID', 'Reason / Dependents'],
      analysis.sharedResourcesToRetain.map((s) => [
        s.resource.type,
        s.resource.id,
        s.otherDependents.length > 0
          ? `Used by: ${s.otherDependents.join(', ')}`
          : `Ownership: ${s.resource.ownership}`,
      ]),
    );
  }

  const mode = await promptSelect<'delete-stack' | 'untrack-only'>({
    message: 'Deletion mode:',
    options: [
      {
        value: 'delete-stack',
        label: 'Delete CloudFormation stack (with option to retain S3/RDS stateful resources)',
      },
      {
        value: 'untrack-only',
        label: 'Remove from local management ONLY (keep all AWS resources intact)',
      },
    ],
  });

  if (mode === 'untrack-only') {
    const ok = await promptConfirm(
      `Mark "${appName}" (${env}) as untracked locally without touching AWS?`,
      false,
    );
    if (!ok) return;
    ctx.configManager.saveDeployment({
      ...manifest,
      status: 'deleted',
      updatedAt: new Date().toISOString(),
    });
    for (const s of analysis.sharedResourcesToRetain) {
      ctx.configManager.removeSharedDependent(
        s.resource.id,
        manifest.accountId,
        manifest.region,
        `${env}/${appName}`,
      );
    }
    showSuccess('Application removed from active management; AWS resources were preserved.');
    return;
  }

  if (!manifest.stackName) {
    showWarning(
      'This deployment has no CloudFormation stack; delete individual resources safely via their service wizards.',
    );
    return;
  }

  const stackMgr = new StackManager(ctx.clients.cloudFormation());
  const monitor = new DeploymentMonitor(stackMgr);
  const stackResources = await stackMgr.listStackResources(manifest.stackName);

  const retainCandidates = stackResources.filter(
    (r) =>
      r.ResourceType === 'AWS::S3::Bucket' ||
      r.ResourceType === 'AWS::RDS::DBInstance' ||
      r.ResourceType === 'AWS::SecretsManager::Secret',
  );

  let retainLogicalIds: string[] = [];
  if (retainCandidates.length > 0) {
    showWarning(
      'Stateful resources detected in stack (S3 / RDS / Secrets). Retaining prevents accidental data loss.',
    );
    retainLogicalIds = await promptMultiSelect({
      message:
        'Select stateful resources to RETAIN (leave unselected only if you want them deleted per stack DeletionPolicy):',
      options: retainCandidates.map((r) => ({
        value: r.LogicalResourceId ?? '',
        label: `${r.LogicalResourceId} (${r.ResourceType})`,
        hint: r.PhysicalResourceId,
      })),
      initialValues: retainCandidates.map((r) => r.LogicalResourceId ?? ''),
      required: false,
    });
  }

  await ctx.safety.confirmDestructive({
    actionLabel: 'Delete CloudFormation Stack',
    resourceType: 'cloudformation-stack',
    resourceId: manifest.stackName,
    consequences: [
      `Deletes CloudFormation stack ${manifest.stackName}.`,
      `Retained resources: ${retainLogicalIds.join(', ') || 'None (stack DeletionPolicies still apply)'}.`,
      'Shared/external resources outside the stack will NOT be deleted.',
    ],
  });

  await ctx.executor.execute({
    operation: 'DeleteApplicationStack',
    resourceType: 'cloudformation-stack',
    resourceId: manifest.stackName,
    fn: async (spinner) => {
      await stackMgr.deleteStack(manifest.stackName!, retainLogicalIds);
      await monitor.waitForStackCompletion({
        stackName: manifest.stackName!,
        operation: 'DELETE',
        onEvent: (msg) => {
          spinner.text = msg;
        },
      });
    },
  });

  ctx.configManager.saveDeployment({
    ...manifest,
    status: 'deleted',
    updatedAt: new Date().toISOString(),
  });

  for (const s of analysis.sharedResourcesToRetain) {
    ctx.configManager.removeSharedDependent(
      s.resource.id,
      manifest.accountId,
      manifest.region,
      `${env}/${appName}`,
    );
  }

  showSuccess(`Stack ${manifest.stackName} deleted safely.`);
}
