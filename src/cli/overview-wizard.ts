import ora from 'ora';
import { collectLiveInfrastructureOverview } from '../aws/discovery/live-overview.js';
import { type DashboardServerHandle, startDashboardServer } from '../dashboard/server.js';
import type { AppContext } from './app.js';
import { showInfo, showKeyValue, showSuccess, showTable, showWarning } from './display.js';
import { promptConfirm, promptSelect } from './prompts.js';

let activeDashboard: DashboardServerHandle | null = null;

export async function runLiveOverviewWizard(ctx: AppContext): Promise<void> {
  while (true) {
    const state = ctx.session.requireActive();
    const spinner = ora(`Collecting live running infrastructure in ${state.region}...`).start();
    const overview = await collectLiveInfrastructureOverview({
      sessionState: state,
      clients: ctx.clients,
      configManager: ctx.configManager,
    });
    spinner.stop();

    for (const err of overview.errors) {
      showWarning(err);
    }

    showKeyValue(
      `Live AWS Infrastructure Summary (${overview.session.accountId} / ${overview.session.region})`,
      [
        [
          'Running EC2 Instances',
          `${overview.summary.runningEc2Count} / ${overview.summary.totalEc2Count}`,
        ],
        [
          'ECS Clusters / Services',
          `${overview.summary.ecsClustersCount} cluster(s) / ${overview.summary.ecsServicesCount} service(s)`,
        ],
        ['ECS Running Tasks', overview.summary.ecsRunningTasksCount],
        ['RDS Databases', overview.summary.rdsInstancesCount],
        ['Lambda Functions', overview.summary.lambdaFunctionsCount],
        [
          'SQS Queues / SNS Topics',
          `${overview.summary.sqsQueuesCount} queue(s) / ${overview.summary.snsTopicsCount} topic(s)`,
        ],
        ['CloudFront Distributions', overview.summary.cloudFrontDistributionsCount],
        ['Application Load Balancers', overview.summary.albCount],
        ['S3 Buckets (Account)', overview.summary.s3BucketsCount],
        ['VPCs (Region)', overview.summary.vpcsCount],
        ['Managed CFN Stacks', overview.summary.managedStacksCount],
        ['Local Deployments', overview.summary.localDeploymentsCount],
        [
          'Local Web Dashboard',
          activeDashboard ? `Running at ${activeDashboard.url}` : 'Not running',
        ],
      ],
    );

    if (overview.ecsServices.length > 0) {
      showTable(
        'Running ECS Services',
        ['Cluster', 'Service', 'Status', 'Running/Desired', 'Launch Type', 'Task Def'],
        overview.ecsServices.map((s) => [
          s.clusterName,
          s.serviceName,
          s.status,
          `${s.runningCount}/${s.desiredCount}`,
          s.launchType,
          s.taskDefinition,
        ]),
      );
    }

    if (overview.ec2Instances.length > 0) {
      showTable(
        'EC2 Instances',
        ['Instance ID', 'Name', 'Type', 'State', 'Private IP', 'Public IP'],
        overview.ec2Instances.map((i) => [
          i.instanceId,
          i.name,
          i.instanceType,
          i.state,
          i.privateIp,
          i.publicIp,
        ]),
      );
    }

    if (overview.rdsDatabases.length > 0) {
      showTable(
        'RDS Databases',
        ['Identifier', 'Engine', 'Class', 'Status', 'Endpoint', 'Multi-AZ'],
        overview.rdsDatabases.map((d) => [
          d.identifier,
          `${d.engine} ${d.engineVersion}`,
          d.instanceClass,
          d.status,
          d.endpoint,
          d.multiAz ? 'Yes' : 'No',
        ]),
      );
    }

    if (overview.loadBalancers.length > 0) {
      showTable(
        'Application Load Balancers & Target Health',
        ['ALB Name', 'Scheme', 'State', 'DNS Name', 'Target Groups'],
        overview.loadBalancers.map((lb) => [
          lb.name,
          lb.scheme,
          lb.state,
          lb.dnsName,
          lb.targetGroups
            .map((tg) => `${tg.name} (${tg.healthyCount}/${tg.totalTargets} healthy)`)
            .join(', ') || '-',
        ]),
      );
    }

    if (overview.cloudFormationStacks.length > 0) {
      showTable(
        'Managed CloudFormation Stacks',
        ['Stack Name', 'Status', 'Last Updated'],
        overview.cloudFormationStacks.map((st) => [st.stackName, st.status, st.lastUpdated]),
      );
    }

    if (overview.lambdaFunctions.length > 0) {
      showTable(
        'AWS Lambda Functions',
        ['Name', 'Runtime', 'Memory (MB)', 'Timeout (s)'],
        overview.lambdaFunctions.map((f) => [f.name, f.runtime, f.memoryMb, f.timeoutSec]),
      );
    }

    if (overview.sqsQueues.length > 0 || overview.snsTopics.length > 0) {
      showTable(
        'SQS Queues',
        ['Queue', 'Type', 'Available', 'In-Flight', 'DLQ'],
        overview.sqsQueues.map((q) => [
          q.name,
          q.isFifo ? 'FIFO' : 'Standard',
          q.messagesAvailable,
          q.messagesInFlight,
          q.hasDlq ? 'Yes' : 'No',
        ]),
      );
    }

    if (overview.cloudFrontDistributions.length > 0) {
      showTable(
        'CloudFront Distributions',
        ['ID', 'Domain', 'Aliases', 'Status', 'Enabled'],
        overview.cloudFrontDistributions.map((cf) => [
          cf.id,
          cf.domainName,
          cf.aliases.join(', ') || '-',
          cf.status,
          cf.enabled ? 'Yes' : 'No',
        ]),
      );
    }

    const next = await promptSelect({
      message: 'Live Overview Actions:',
      options: [
        { value: 'refresh', label: 'Refresh Live Status' },
        activeDashboard
          ? { value: 'stop-web', label: `Stop Local Web Control Plane (${activeDashboard.url})` }
          : {
              value: 'start-web',
              label: 'Launch Full Local Web Control Plane (http://127.0.0.1:4310)',
            },
        { value: 'back', label: 'Back to Main Menu' },
      ],
    });

    if (next === 'back') return;
    if (next === 'refresh') continue;
    if (next === 'start-web') {
      const ok = await promptConfirm(
        'Start full local Web Control Plane on http://127.0.0.1:4310?',
        true,
      );
      if (ok) {
        activeDashboard = await startDashboardServer({
          session: ctx.session,
          clients: ctx.clients,
          configManager: ctx.configManager,
          blueprintManager: ctx.blueprintManager,
          logger: ctx.logger,
        });
        showSuccess(`Local Web Control Plane running at ${activeDashboard.url}`);
      }
    } else if (next === 'stop-web' && activeDashboard) {
      await activeDashboard.stop();
      activeDashboard = null;
      showInfo('Local web dashboard stopped.');
    }
  }
}
