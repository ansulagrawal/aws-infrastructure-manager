import * as p from '@clack/prompts';
import ora from 'ora';
import type { DeploymentManifest } from '../config/schemas/index.js';
import { ChangePlanner } from '../core/change-planner.js';
import { SubnetManager } from '../networking/subnet-manager.js';
import { ChangeSetManager } from '../orchestration/change-set-manager.js';
import { DeploymentMonitor } from '../orchestration/deployment-monitor.js';
import { StackManager } from '../orchestration/stack-manager.js';
import { generateApplicationStackTemplate } from '../orchestration/templates/application-stack-template.js';
import { AlbManager } from '../resources/alb/alb-manager.js';
import { runAlbWizard } from '../resources/alb/alb-wizard.js';
import { Ec2Manager } from '../resources/ec2/ec2-manager.js';
import { runEc2Wizard } from '../resources/ec2/ec2-wizard.js';
import { runEcsWizard } from '../resources/ecs/ecs-wizard.js';
import { RdsManager } from '../resources/rds/rds-manager.js';
import { runRdsWizard } from '../resources/rds/rds-wizard.js';
import { S3Manager } from '../resources/s3/s3-manager.js';
import { runS3Wizard } from '../resources/s3/s3-wizard.js';
import type { AppContext } from './app.js';
import { showInfo, showKeyValue, showSuccess, showTable, showWarning } from './display.js';
import { promptConfirm, promptSelect, promptText } from './prompts.js';

export async function runUpdateInfrastructureWizard(ctx: AppContext): Promise<void> {
  const mode = await promptSelect({
    message: 'Update Infrastructure:',
    options: [
      {
        value: 'stack-blueprint',
        label: 'Update Application Stack from Blueprint (CloudFormation Change Set)',
      },
      { value: 'reconcile', label: 'Reconcile Deployment Manifest Against Live AWS State' },
      { value: 'drift', label: 'Detect CloudFormation Stack Drift' },
      { value: 'individual', label: 'Update an Individual Resource (S3 / EC2 / RDS / ECS / ALB)' },
      { value: 'back', label: 'Back' },
    ],
  });

  if (mode === 'back') return;

  if (mode === 'individual') {
    const svc = await promptSelect({
      message: 'Select service to update:',
      options: [
        { value: 'ecs', label: 'Amazon ECS Fargate Service' },
        { value: 'rds', label: 'Amazon RDS Database' },
        { value: 'ec2', label: 'Amazon EC2 Instance' },
        { value: 'alb', label: 'Application Load Balancer / Listeners' },
        { value: 's3', label: 'Amazon S3 Bucket' },
      ],
    });
    if (svc === 'ecs') await runEcsWizard(ctx);
    else if (svc === 'rds') await runRdsWizard(ctx);
    else if (svc === 'ec2') await runEc2Wizard(ctx);
    else if (svc === 'alb') await runAlbWizard(ctx);
    else if (svc === 's3') await runS3Wizard(ctx);
    return;
  }

  const stackMgr = new StackManager(ctx.clients.cloudFormation());

  if (mode === 'reconcile') {
    const manifests = ctx.configManager.listDeployments();
    if (manifests.length === 0) {
      showInfo('No local deployment manifests found to reconcile.');
      return;
    }
    const chosen = await promptSelect({
      message: 'Select deployment manifest to reconcile:',
      options: manifests.map((m) => ({
        value: `${m.environment}:${m.applicationName}`,
        label: `${m.applicationName} (${m.environment})`,
      })),
    });
    const [env, appName] = chosen.split(':');
    const manifest = ctx.configManager.loadDeployment(env!, appName!)!;
    const spinner = ora(
      `Reconciling ${manifest.resources.length} resource(s) against AWS...`,
    ).start();
    const report = await reconcileManifestWithAws(ctx, manifest);
    spinner.stop();
    showTable(
      `Reconciliation Report: ${manifest.applicationName} (${manifest.environment})`,
      ['Type', 'Resource ID', 'Ownership', 'Live AWS State'],
      report.map((r) => [r.type, r.id, r.ownership, r.liveStatus]),
    );
    return;
  }

  if (mode === 'drift') {
    const stacks = await stackMgr.listManagedStacks();
    if (stacks.length === 0) {
      showInfo('No CloudFormation stacks managed by this tool were found in the active region.');
      return;
    }
    const stackName = await promptSelect({
      message: 'Select stack to check for drift:',
      options: stacks.map((s) => ({
        value: s.StackName ?? '',
        label: `${s.StackName} (${s.StackStatus})`,
      })),
    });
    const spinner = ora(`Detecting drift on ${stackName}...`).start();
    const drift = await stackMgr.detectDrift(stackName);
    spinner.stop();
    showKeyValue(`Drift Report: ${stackName}`, [
      ['Drift Status', drift.driftStatus],
      ['Drifted Resources', drift.driftedCount],
    ]);
    return;
  }

  // Update Application Stack from Blueprint
  const manifests = ctx.configManager.listDeployments();
  if (manifests.length === 0) {
    showInfo('No saved deployment manifests found. Deploy or import an application first.');
    return;
  }

  const selectedKey = await promptSelect({
    message: 'Select deployed application to update:',
    options: manifests.map((m) => ({
      value: `${m.environment}:${m.applicationName}`,
      label: `${m.applicationName} (${m.environment})`,
      hint: m.stackName ?? m.orchestrationMode,
    })),
  });
  const [env, appName] = selectedKey.split(':');
  const manifest = ctx.configManager.loadDeployment(env!, appName!)!;

  if (!manifest.stackName) {
    showWarning(
      'This deployment uses direct SDK orchestration; update individual resources via their service wizards.',
    );
    return;
  }

  const bp = ctx.blueprintManager.loadApplicationBlueprint(
    manifest.blueprintName ?? manifest.applicationName,
  );
  const updatedBp = structuredClone(bp);

  if (updatedBp.compute.type === 'ecs-fargate') {
    updatedBp.compute.desiredCount = Number(
      await promptText({
        message: 'Desired ECS task count:',
        defaultValue: String(bp.compute.desiredCount),
      }),
    );
    if (updatedBp.compute.image) {
      updatedBp.compute.image.tag = await promptText({
        message: 'Container image tag:',
        defaultValue: bp.compute.image?.tag ?? 'latest',
      });
    }
    updatedBp.compute.cpu = Number(
      await promptText({ message: 'Fargate CPU:', defaultValue: String(bp.compute.cpu) }),
    );
    updatedBp.compute.memory = Number(
      await promptText({
        message: 'Fargate Memory (MB):',
        defaultValue: String(bp.compute.memory),
      }),
    );
  }

  const planner = new ChangePlanner();
  const classified = planner.planDiff(bp, updatedBp);
  if (classified.length === 0) {
    showInfo('No configuration changes detected.');
    return;
  }

  showTable(
    'Classified Infrastructure Change Plan',
    ['Path', 'Change', 'Classification', 'Risk Note'],
    classified.map((c) => [c.path, c.kind, c.classification, c.riskNote ?? '-']),
  );

  const azs = await new SubnetManager(ctx.clients.ec2()).listAvailabilityZones();
  const cfn = generateApplicationStackTemplate({
    blueprint: updatedBp,
    existing: {
      vpcId: updatedBp.network.vpcId,
      publicSubnetIds: updatedBp.network.publicSubnetIds,
      privateAppSubnetIds: updatedBp.network.privateAppSubnetIds,
      privateDbSubnetIds: updatedBp.network.privateDbSubnetIds,
      ecsClusterName: updatedBp.compute.clusterName,
      albArn: updatedBp.network.alb?.existingAlbArn,
    },
    availabilityZones: azs,
  });

  const csMgr = new ChangeSetManager(ctx.clients.cloudFormation());
  const monitor = new DeploymentMonitor(stackMgr);
  const csName = `upd-${Date.now()}`;

  const preview = await csMgr.createAndDescribeChangeSet({
    stackName: manifest.stackName,
    changeSetName: csName,
    changeSetType: 'UPDATE',
    templateBody: cfn.templateBody,
    parameters: cfn.parameters,
  });

  if (!preview.hasChanges) {
    showInfo('CloudFormation reports no infrastructure differences.');
    await csMgr.deleteChangeSet(manifest.stackName, csName).catch(() => {});
    return;
  }

  showTable(
    `CloudFormation Change Set (${manifest.stackName})`,
    ['Action', 'Logical ID', 'Resource Type', 'Replacement'],
    preview.changes.map((c) => [c.action, c.logicalResourceId, c.resourceType, c.replacement]),
  );

  const ok = await promptConfirm(`Execute update Change Set on ${manifest.stackName}?`, false);
  if (!ok) {
    await csMgr.deleteChangeSet(manifest.stackName, csName).catch(() => {});
    return;
  }

  await ctx.executor.execute({
    operation: 'UpdateApplicationStack',
    resourceType: 'cloudformation-stack',
    resourceId: manifest.stackName,
    changesSummary: classified,
    fn: async (spinner) => {
      await csMgr.executeChangeSet(manifest.stackName!, csName);
      return await monitor.waitForStackCompletion({
        stackName: manifest.stackName!,
        operation: 'UPDATE',
        onEvent: (msg) => {
          spinner.text = msg;
        },
      });
    },
  });

  ctx.blueprintManager.saveApplicationBlueprint(
    manifest.blueprintName ?? manifest.applicationName,
    updatedBp,
  );
  ctx.configManager.saveDeployment({
    ...manifest,
    updatedAt: new Date().toISOString(),
  });
  showSuccess(`Stack ${manifest.stackName} updated and verified!`);
}

export async function reconcileManifestWithAws(
  ctx: AppContext,
  manifest: DeploymentManifest,
): Promise<Array<{ type: string; id: string; ownership: string; liveStatus: string }>> {
  const ec2Mgr = new Ec2Manager(ctx.clients.ec2(manifest.region));
  const rdsMgr = new RdsManager(ctx.clients.rds(manifest.region));
  const s3Mgr = new S3Manager((r) => ctx.clients.s3(r));
  const albMgr = new AlbManager(ctx.clients.elbv2(manifest.region));
  const stackMgr = new StackManager(ctx.clients.cloudFormation(manifest.region));

  const results: Array<{ type: string; id: string; ownership: string; liveStatus: string }> = [];

  if (manifest.stackName) {
    const st = await stackMgr.describeStack(manifest.stackName).catch(() => null);
    results.push({
      type: 'cloudformation-stack',
      id: manifest.stackName,
      ownership: 'cloudformation-managed',
      liveStatus: st ? (st.StackStatus ?? 'EXISTS') : 'MISSING',
    });
  }

  for (const res of manifest.resources) {
    let liveStatus = 'TRACKED';
    try {
      if (res.type === 'ec2') {
        const info = await ec2Mgr.inspectInstance(res.id);
        liveStatus = info.instance.State?.Name ?? 'unknown';
      } else if (res.type === 'rds') {
        const db = await rdsMgr.getInstance(res.id);
        liveStatus = db ? (db.DBInstanceStatus ?? 'exists') : 'MISSING';
      } else if (res.type === 's3') {
        const b = await s3Mgr.inspectBucket(res.id);
        liveStatus = `exists (${b.region}, versioning=${b.versioning})`;
      } else if (res.type === 'alb') {
        const lb = await albMgr.inspectLoadBalancer(res.id);
        liveStatus = lb.loadBalancer.State?.Code ?? 'active';
      }
    } catch {
      liveStatus = 'MISSING / INACCESSIBLE';
    }
    results.push({
      type: res.type,
      id: res.id,
      ownership: res.ownership,
      liveStatus,
    });
  }

  return results;
}
