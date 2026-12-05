import * as p from '@clack/prompts';
import YAML from 'yaml';
import type { AppContext } from '../../cli/app.js';
import { showInfo, showSuccess, showTable } from '../../cli/display.js';
import { promptConfirm, promptSelect, promptText } from '../../cli/prompts.js';
import { SubnetManager } from '../../networking/subnet-manager.js';
import { ChangeSetManager } from '../../orchestration/change-set-manager.js';
import { DeploymentMonitor } from '../../orchestration/deployment-monitor.js';
import { StackManager } from '../../orchestration/stack-manager.js';
import { generateApplicationStackTemplate } from '../../orchestration/templates/application-stack-template.js';
import { runS3Wizard } from '../../resources/s3/s3-wizard.js';
import { runContainerApplicationWizard } from '../container-application/container-app-wizard.js';
import { runDatabaseStackWizard } from '../database-stack/database-stack-wizard.js';
import { runEc2ApplicationWizard } from '../ec2-application/ec2-app-wizard.js';
import { buildBlueprintDependencyGraph, createDeploymentManifest } from '../stack-planner.js';

export async function runInfrastructureDeploymentMenu(ctx: AppContext): Promise<void> {
  while (true) {
    const choice = await promptSelect({
      message: 'What would you like to deploy?',
      options: [
        {
          value: 'container-app',
          label: 'Containerized Application (ECS Fargate + ECR + ALB + SSL + Route53 + RDS + S3)',
        },
        {
          value: 'ec2-app',
          label: 'EC2 Application (EC2 + ALB + Target Group + ACM + Route 53)',
        },
        {
          value: 'database',
          label: 'Standalone Database (RDS PostgreSQL / MySQL / Aurora)',
        },
        {
          value: 'storage',
          label: 'Storage Bucket (Amazon S3)',
        },
        {
          value: 'blueprint',
          label: 'Deploy / Manage Reusable Application Blueprints',
        },
        {
          value: 'back',
          label: 'Back',
        },
      ],
    });

    if (choice === 'back') return;

    if (choice === 'container-app') {
      await runContainerApplicationWizard(ctx);
    } else if (choice === 'ec2-app') {
      await runEc2ApplicationWizard(ctx);
    } else if (choice === 'database') {
      await runDatabaseStackWizard(ctx);
    } else if (choice === 'storage') {
      await runS3Wizard(ctx);
    } else if (choice === 'blueprint') {
      await runBlueprintWizard(ctx);
    }
  }
}

export async function runBlueprintWizard(ctx: AppContext): Promise<void> {
  const op = await promptSelect({
    message: 'Application Blueprints:',
    options: [
      { value: 'list', label: 'List & Preview Saved Blueprints' },
      { value: 'import', label: 'Import Blueprint from YAML File' },
      { value: 'clone', label: 'Clone Blueprint' },
      { value: 'export', label: 'Export Blueprint to YAML File' },
      { value: 'deploy', label: 'Deploy Saved Blueprint via CloudFormation' },
      { value: 'back', label: 'Back' },
    ],
  });

  if (op === 'back') return;

  if (op === 'list') {
    const names = ctx.blueprintManager.listBlueprints('applications');
    if (names.length === 0) {
      showInfo('No saved application blueprints yet.');
      return;
    }
    const name = await promptSelect({
      message: 'Select blueprint to preview:',
      options: names.map((n) => ({ value: n, label: n })),
    });
    const bp = ctx.blueprintManager.loadApplicationBlueprint(name);
    p.note(YAML.stringify(bp), `Blueprint: ${name}`);
    const graph = buildBlueprintDependencyGraph(bp);
    p.note(graph.renderAsciiPlan(), 'Dependency Graph');
    return;
  }

  if (op === 'import') {
    const path = await promptText({ message: 'Path to YAML blueprint file:' });
    const res = ctx.blueprintManager.importApplicationBlueprint(path);
    showSuccess(`Imported and validated blueprint "${res.name}" to ${res.path}`);
    return;
  }

  if (op === 'clone') {
    const names = ctx.blueprintManager.listBlueprints('applications');
    if (names.length === 0) {
      showInfo('No blueprints available to clone.');
      return;
    }
    const source = await promptSelect({
      message: 'Source blueprint:',
      options: names.map((n) => ({ value: n, label: n })),
    });
    const target = await promptText({ message: 'New blueprint / application name:' });
    const saved = ctx.blueprintManager.cloneApplicationBlueprint(source, target);
    showSuccess(`Cloned "${source}" -> "${target}" at ${saved}`);
    return;
  }

  if (op === 'export') {
    const names = ctx.blueprintManager.listBlueprints('applications');
    if (names.length === 0) return;
    const source = await promptSelect({
      message: 'Blueprint to export:',
      options: names.map((n) => ({ value: n, label: n })),
    });
    const dest = await promptText({
      message: 'Destination YAML file path:',
      defaultValue: `./${source}-blueprint.yaml`,
    });
    ctx.blueprintManager.exportApplicationBlueprint(source, dest);
    showSuccess(`Exported blueprint "${source}" to ${dest}`);
    return;
  }

  if (op === 'deploy') {
    const names = ctx.blueprintManager.listBlueprints('applications');
    if (names.length === 0) {
      showInfo('No saved blueprints found.');
      return;
    }
    const name = await promptSelect({
      message: 'Select blueprint to deploy:',
      options: names.map((n) => ({ value: n, label: n })),
    });
    const bp = ctx.blueprintManager.loadApplicationBlueprint(name);
    const active = ctx.session.requireActive();

    const graph = buildBlueprintDependencyGraph(bp, { vpcId: bp.network.vpcId });
    p.note(graph.renderAsciiPlan(), `Blueprint Plan: ${name}`);

    const azs = await new SubnetManager(ctx.clients.ec2()).listAvailabilityZones();
    const cfn = generateApplicationStackTemplate({
      blueprint: bp,
      existing: {
        vpcId: bp.network.vpcId,
        publicSubnetIds: bp.network.publicSubnetIds,
        privateAppSubnetIds: bp.network.privateAppSubnetIds,
        privateDbSubnetIds: bp.network.privateDbSubnetIds,
      },
      availabilityZones: azs,
    });

    const stackName = `aws-infra-${bp.application.name}-${bp.application.environment}`.replace(
      /[^a-zA-Z0-9-]/g,
      '-',
    );
    const stackMgr = new StackManager(ctx.clients.cloudFormation());
    const csMgr = new ChangeSetManager(ctx.clients.cloudFormation());
    const monitor = new DeploymentMonitor(stackMgr);
    const existing = await stackMgr.describeStack(stackName);
    const csType = existing ? 'UPDATE' : 'CREATE';
    const csName = `bp-${Date.now()}`;

    const preview = await csMgr.createAndDescribeChangeSet({
      stackName,
      changeSetName: csName,
      changeSetType: csType,
      templateBody: cfn.templateBody,
      parameters: cfn.parameters,
    });

    showTable(
      `Change Set Preview (${stackName})`,
      ['Action', 'Logical ID', 'Type', 'Replacement'],
      preview.changes.map((c) => [c.action, c.logicalResourceId, c.resourceType, c.replacement]),
    );

    if (
      !(await promptConfirm(`Deploy blueprint "${name}" to account ${active.accountId}?`, false))
    ) {
      await csMgr.deleteChangeSet(stackName, csName).catch(() => {});
      return;
    }

    await ctx.executor.execute({
      operation: 'DeployBlueprintStack',
      resourceType: 'cloudformation-stack',
      resourceId: stackName,
      fn: async (spinner) => {
        await csMgr.executeChangeSet(stackName, csName);
        return await monitor.waitForStackCompletion({
          stackName,
          operation: csType,
          onEvent: (msg) => {
            spinner.text = msg;
          },
        });
      },
    });

    const manifest = createDeploymentManifest({
      blueprint: bp,
      accountId: active.accountId,
      stackName,
      orchestrationMode: 'cloudformation',
      resources: [],
      endpoints: {},
      status: 'deployed',
    });
    ctx.configManager.saveDeployment(manifest);
    showSuccess(`Blueprint "${name}" deployed cleanly!`);
  }
}
