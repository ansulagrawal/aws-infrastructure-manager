import { randomUUID } from 'node:crypto';
import ora from 'ora';
import { InfrastructureDiscovery } from '../aws/discovery/infrastructure-discovery.js';
import type { ManagedResourceRef } from '../config/schemas/index.js';
import type { AppContext } from './app.js';
import { showInfo, showSuccess, showTable } from './display.js';
import { promptConfirm, promptMultiSelect, promptSelect, promptText } from './prompts.js';

export async function runDiscoveryAndImportWizard(ctx: AppContext): Promise<void> {
  const active = ctx.session.requireActive();
  const discovery = new InfrastructureDiscovery(ctx.clients, active.region);

  const types = await promptMultiSelect<ManagedResourceRef['type']>({
    message: 'Select resource types to discover:',
    options: [
      { value: 'vpc', label: 'VPCs' },
      { value: 'security-group', label: 'Security Groups' },
      { value: 's3', label: 'S3 Buckets' },
      { value: 'ec2', label: 'EC2 Instances' },
      { value: 'rds', label: 'RDS Databases' },
      { value: 'ecr', label: 'ECR Repositories' },
      { value: 'ecs-cluster', label: 'ECS Clusters' },
      { value: 'alb', label: 'Application Load Balancers' },
      { value: 'target-group', label: 'Target Groups' },
      { value: 'acm-certificate', label: 'ACM Certificates' },
      { value: 'route53-zone', label: 'Route 53 Hosted Zones' },
    ],
    initialValues: ['vpc', 's3', 'ec2', 'rds', 'ecs-cluster', 'alb'],
  });

  const nameFilter = await promptText({
    message: 'Filter by name/ID substring (optional):',
    defaultValue: '',
  });

  const spinner = ora(`Discovering infrastructure in ${active.region}...`).start();
  const [found, relationships] = await Promise.all([
    discovery.discoverAll({
      resourceTypes: types,
      nameContains: nameFilter || undefined,
    }),
    discovery.discoverApplicationRelationships().catch(() => []),
  ]);
  spinner.stop();

  showTable(
    `Discovered Resources (${active.region})`,
    ['Type', 'Name', 'ID', 'Details'],
    found.map((f) => [f.type, f.name ?? '-', f.id, f.details]),
  );

  if (relationships.length > 0) {
    showTable(
      'Discovered Application Relationships (ECS -> Target Group -> ALB -> Route 53)',
      ['App / Service', 'ECS Cluster', 'Target Group', 'ALB', 'Domains', 'VPC'],
      relationships.map((r) => [
        r.applicationHint,
        r.ecsCluster ?? '-',
        r.targetGroup ?? '-',
        r.alb ?? '-',
        r.dnsDomains.join(', ') || '-',
        r.vpcId ?? '-',
      ]),
    );
  }

  if (found.length === 0) return;

  const shouldImport = await promptConfirm(
    'Import selected discovered resources into a local application management manifest (non-destructive; AWS resources will NOT be modified)?',
    false,
  );
  if (!shouldImport) return;

  const selectedIndices = await promptMultiSelect({
    message: 'Select resources to import:',
    options: found.map((f, idx) => ({
      value: String(idx),
      label: `[${f.type}] ${f.name ?? f.id}`,
      hint: f.details,
    })),
    required: true,
  });

  const appName = await promptText({
    message: 'Local application configuration name:',
    defaultValue: nameFilter || 'imported-app',
  });
  const environment = await promptSelect<'development' | 'staging' | 'production'>({
    message: 'Environment:',
    options: [
      { value: 'production', label: 'production' },
      { value: 'staging', label: 'staging' },
      { value: 'development', label: 'development' },
    ],
  });

  const now = new Date().toISOString();
  const resources: ManagedResourceRef[] = selectedIndices.map((idxStr) => {
    const item = found[Number(idxStr)]!;
    return {
      id: item.id,
      arn: item.arn,
      name: item.name,
      type: item.type,
      ownership: 'reused-external',
      shared: false,
      region: item.region === 'global' ? active.region : item.region,
    };
  });

  const path = ctx.configManager.saveDeployment({
    version: '1.0',
    deploymentId: randomUUID(),
    applicationName: appName,
    environment,
    accountId: active.accountId,
    region: active.region,
    orchestrationMode: 'direct-sdk',
    status: 'deployed',
    createdAt: now,
    updatedAt: now,
    resources,
    endpoints: {},
    tags: { Imported: 'true', ManagedBy: 'aws-infrastructure-manager' },
  });

  showSuccess(
    `Imported ${resources.length} existing resource(s) into ${path} without modifying AWS.`,
  );
  showInfo(
    'Imported resources are marked as "reused-external" so they are never accidentally overwritten or deleted.',
  );
}
