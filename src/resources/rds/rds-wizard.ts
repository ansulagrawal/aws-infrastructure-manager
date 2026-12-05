import * as p from '@clack/prompts';
import ora from 'ora';
import { PricingProvider } from '../../aws/providers/pricing-provider.js';
import type { AppContext } from '../../cli/app.js';
import { showInfo, showKeyValue, showSuccess, showTable, showWarning } from '../../cli/display.js';
import { promptConfirm, promptPassword, promptSelect, promptText } from '../../cli/prompts.js';
import { assertNetworkCompatibility } from '../../networking/dependency-validator.js';
import {
  buildPresetSecurityGroupRules,
  SecurityGroupManager,
} from '../../networking/security-group-manager.js';
import { SubnetManager } from '../../networking/subnet-manager.js';
import { VpcManager } from '../../networking/vpc-manager.js';
import { formatUsd } from '../../utils/format.js';
import { selectExistingVpc } from '../networking/networking-wizard.js';
import { selectExistingSg } from '../security-groups/sg-wizard.js';
import {
  assessRdsModificationImpact,
  type CreateRdsConfig,
  getDefaultPortForEngine,
  RdsManager,
  type SupportedRdsEngine,
} from './rds-manager.js';

export async function runRdsWizard(ctx: AppContext): Promise<void> {
  const rdsMgr = new RdsManager(ctx.clients.rds(), ctx.clients.secretsManager());

  while (true) {
    const action = await promptSelect({
      message: 'Amazon RDS Database Management:',
      options: [
        { value: 'list', label: 'Discover & List RDS Instances / Aurora Clusters' },
        { value: 'create', label: 'Create RDS Database Wizard' },
        { value: 'inspect', label: 'Inspect RDS Database' },
        { value: 'update', label: 'Update RDS Database Configuration' },
        {
          value: 'lifecycle',
          label: 'Lifecycle (Start / Stop / Reboot / Snapshot / Restore / Delete)',
        },
        { value: 'back', label: 'Back' },
      ],
    });

    if (action === 'back') return;

    if (action === 'list') {
      const spinner = ora('Discovering RDS databases...').start();
      const [instances, clusters] = await Promise.all([
        rdsMgr.listInstances(),
        rdsMgr.listClusters(),
      ]);
      spinner.stop();
      showTable(
        'RDS Instances',
        ['Identifier', 'Engine', 'Version', 'Class', 'Status', 'Endpoint', 'Multi-AZ', 'Public'],
        instances.map((d) => [
          d.DBInstanceIdentifier,
          d.Engine,
          d.EngineVersion,
          d.DBInstanceClass,
          d.DBInstanceStatus,
          d.Endpoint?.Address ?? '-',
          d.MultiAZ ? 'Yes' : 'No',
          d.PubliclyAccessible ? 'YES' : 'No',
        ]),
      );
      if (clusters.length > 0) {
        showTable(
          'Aurora Clusters',
          ['Cluster ID', 'Engine', 'Version', 'Status', 'Endpoint'],
          clusters.map((c) => [
            c.DBClusterIdentifier,
            c.Engine,
            c.EngineVersion,
            c.Status,
            c.Endpoint ?? '-',
          ]),
        );
      }
      continue;
    }

    if (action === 'create') {
      await createRdsFlow(ctx, rdsMgr);
      continue;
    }

    if (action === 'inspect') {
      const id = await selectExistingDb(rdsMgr);
      const db = await rdsMgr.getInstance(id);
      if (!db) {
        showWarning(`RDS instance ${id} not found.`);
        continue;
      }
      showKeyValue(`RDS Instance: ${id}`, [
        ['Engine', `${db.Engine} ${db.EngineVersion}`],
        ['Instance Class', db.DBInstanceClass],
        ['Status', db.DBInstanceStatus],
        ['Endpoint', db.Endpoint ? `${db.Endpoint.Address}:${db.Endpoint.Port}` : 'Pending'],
        ['Multi-AZ', db.MultiAZ],
        ['Publicly Accessible', db.PubliclyAccessible],
        [
          'Storage',
          `${db.AllocatedStorage} GiB ${db.StorageType} (encrypted=${db.StorageEncrypted})`,
        ],
        ['Subnet Group', db.DBSubnetGroup?.DBSubnetGroupName],
        [
          'Security Groups',
          (db.VpcSecurityGroups ?? []).map((g) => g.VpcSecurityGroupId).join(', '),
        ],
        ['Backup Retention', `${db.BackupRetentionPeriod} days`],
        ['Deletion Protection', db.DeletionProtection],
        ['Secrets Manager ARN', db.MasterUserSecret?.SecretArn ?? 'N/A'],
      ]);
      continue;
    }

    if (action === 'update') {
      await updateRdsFlow(ctx, rdsMgr);
      continue;
    }

    if (action === 'lifecycle') {
      await lifecycleRdsFlow(ctx, rdsMgr);
    }
  }
}

async function selectExistingDb(rdsMgr: RdsManager): Promise<string> {
  const dbs = await rdsMgr.listInstances();
  if (dbs.length === 0) {
    return promptText({ message: 'Enter DB Instance Identifier:' });
  }
  return promptSelect({
    message: 'Select RDS Instance:',
    options: dbs.map((d) => ({
      value: d.DBInstanceIdentifier ?? '',
      label: `${d.DBInstanceIdentifier} (${d.Engine} ${d.EngineVersion})`,
      hint: `${d.DBInstanceClass} | ${d.DBInstanceStatus}`,
    })),
  });
}

async function createRdsFlow(ctx: AppContext, rdsMgr: RdsManager): Promise<void> {
  const active = ctx.session.requireActive();
  const defaults = ctx.configManager.loadDefaults();
  const vpcMgr = new VpcManager(ctx.clients.ec2());
  const subnetMgr = new SubnetManager(ctx.clients.ec2());
  const sgMgr = new SecurityGroupManager(ctx.clients.ec2());
  const pricing = new PricingProvider(ctx.clients.pricing());

  const identifier = await promptText({
    message: 'Database identifier:',
    defaultValue: 'app-postgres-db',
  });
  const environment = await promptSelect({
    message: 'Environment:',
    options: [
      { value: 'development', label: 'development' },
      { value: 'staging', label: 'staging' },
      { value: 'production', label: 'production' },
    ],
  });

  const engine = await promptSelect<SupportedRdsEngine>({
    message: 'Database engine:',
    options: [
      { value: 'postgres', label: 'PostgreSQL (Recommended)' },
      { value: 'mysql', label: 'MySQL' },
      { value: 'mariadb', label: 'MariaDB' },
      { value: 'aurora-postgresql', label: 'Aurora PostgreSQL' },
      { value: 'aurora-mysql', label: 'Aurora MySQL' },
      { value: 'sqlserver-ex', label: 'SQL Server Express' },
    ],
  });

  const verSpinner = ora(`Discovering ${engine} engine versions...`).start();
  const versions = await rdsMgr.discoverEngineVersions(engine);
  verSpinner.stop();
  const engineVersion =
    versions.length > 0
      ? await promptSelect({
          message: 'Engine version:',
          options: versions.map((v) => ({ value: v, label: v })),
        })
      : await promptText({
          message: 'Engine version (leave blank for AWS default):',
          defaultValue: '',
        });

  const classSpinner = ora('Discovering orderable DB instance classes...').start();
  const classes = await rdsMgr.discoverInstanceClasses(engine, engineVersion || undefined);
  classSpinner.stop();

  const instanceClass =
    classes.length > 0
      ? await promptSelect({
          message: 'DB instance class:',
          options: classes.slice(0, 20).map((c) => ({ value: c, label: c })),
          initialValue: classes.includes('db.t4g.micro') ? 'db.t4g.micro' : classes[0],
        })
      : await promptText({ message: 'DB instance class:', defaultValue: 'db.t4g.micro' });

  const storageType = await promptSelect<'gp3' | 'gp2' | 'io1'>({
    message: 'Storage type:',
    options: [
      { value: 'gp3', label: 'gp3 (General Purpose SSD — recommended)' },
      { value: 'gp2', label: 'gp2' },
      { value: 'io1', label: 'io1 (Provisioned IOPS)' },
    ],
  });
  const allocatedStorageGb = Number(
    await promptText({ message: 'Allocated storage (GiB):', defaultValue: '20' }),
  );
  const maxAutoscaling = Number(
    await promptText({
      message: 'Max autoscaling storage (GiB, 0 to disable):',
      defaultValue: '100',
    }),
  );
  const databaseName = await promptText({
    message: 'Initial database name:',
    defaultValue: 'appdb',
  });
  const masterUsername = await promptText({
    message: 'Master username:',
    defaultValue: 'appadmin',
  });

  const credentialMode = await promptSelect<
    'rds-managed-secret' | 'secrets-manager-custom' | 'manual-password'
  >({
    message: 'Database master password management (never stored in YAML or logged):',
    options: [
      {
        value: 'rds-managed-secret',
        label: 'AWS RDS Managed Secret in Secrets Manager (Recommended)',
      },
      {
        value: 'secrets-manager-custom',
        label: 'Generate strong random password & store in Secrets Manager',
      },
      {
        value: 'manual-password',
        label: 'Provide password manually via secure prompt (never persisted locally)',
      },
    ],
  });

  let manualPassword: string | undefined;
  if (credentialMode === 'manual-password') {
    manualPassword = await promptPassword({
      message: 'Master password (min 8 chars):',
      validate: (v) => (v.length >= 8 ? undefined : 'Password must be at least 8 characters'),
    });
  }

  const multiAz = await promptConfirm(
    'Enable Multi-AZ standby replica? (Recommended for production; doubles compute/storage cost)',
    environment === 'production',
  );

  // Networking
  const vpcId = await selectExistingVpc(vpcMgr);
  const subnets = await subnetMgr.listSubnets(vpcId);
  const privateSubnets = subnets.filter((s) => s.tier === 'private');
  const candidateSubnets = privateSubnets.length >= 2 ? privateSubnets : subnets;
  const chosenSubnetIds = candidateSubnets.slice(0, 3).map((s) => s.subnetId);
  const warnings = assertNetworkCompatibility({
    vpcId,
    dbSubnets: candidateSubnets.slice(0, 3),
  });
  for (const w of warnings) showWarning(w);

  const publiclyAccessible = await promptConfirm(
    'Make database publicly accessible? (Secure default: NO)',
    defaults.rds.publiclyAccessible,
  );
  if (publiclyAccessible) {
    showWarning('Publicly accessible RDS databases increase attack surface significantly.');
  }

  const sgChoice = await promptSelect({
    message: 'Database Security Group:',
    options: [
      {
        value: 'create',
        label: `Create new RDS Security Group (port ${getDefaultPortForEngine(engine)} from App SG)`,
      },
      { value: 'existing', label: 'Select existing Security Group' },
    ],
  });

  let securityGroupIds: string[];
  if (sgChoice === 'existing') {
    securityGroupIds = [await selectExistingSg(sgMgr, vpcId)];
  } else {
    const linkAppSg = await promptConfirm(
      'Restrict database inbound traffic to an existing application Security Group?',
      true,
    );
    const appSgId = linkAppSg ? await selectExistingSg(sgMgr, vpcId) : undefined;
    const preset = buildPresetSecurityGroupRules({
      preset: 'rds',
      dbPort: getDefaultPortForEngine(engine),
      sourceSecurityGroupId: appSgId,
    });
    const sgId = await ctx.executor.execute({
      operation: 'CreateRdsSecurityGroup',
      resourceType: 'security-group',
      resourceId: `${identifier}-db-sg`,
      fn: () =>
        sgMgr.createSecurityGroup({
          groupName: `${identifier}-db-sg`,
          description: preset.description,
          vpcId,
          ingressRules: preset.ingress,
          egressRules: preset.egress,
        }),
    });
    securityGroupIds = [sgId];
  }

  const storageEncrypted = await promptConfirm(
    'Enable storage encryption at rest?',
    defaults.rds.storageEncrypted,
  );
  const backupRetentionPeriod = Number(
    await promptText({
      message: 'Automated backup retention (days, 1-35):',
      defaultValue: String(defaults.rds.backupRetentionPeriod),
    }),
  );
  const deletionProtection = await promptConfirm(
    'Enable deletion protection?',
    environment === 'production' ? true : defaults.rds.deletionProtection,
  );

  const cost = await pricing.estimateRdsMonthlyCost({
    instanceClass,
    region: active.region,
    databaseEngine: engine,
    multiAz,
  });

  const config: CreateRdsConfig = {
    identifier,
    engine,
    engineVersion: engineVersion || undefined,
    environment,
    instanceClass,
    storageType,
    allocatedStorageGb,
    maxAllocatedStorageGb: maxAutoscaling > allocatedStorageGb ? maxAutoscaling : undefined,
    databaseName,
    masterUsername,
    credentialMode,
    manualPassword,
    multiAz,
    subnetIds: chosenSubnetIds,
    securityGroupIds,
    publiclyAccessible,
    storageEncrypted,
    backupRetentionPeriod,
    deletionProtection,
    iamDatabaseAuth: true,
    performanceInsights: environment === 'production',
  };

  showKeyValue('RDS Database Creation Summary', [
    ['Account / Region', `${active.accountId} / ${active.region}`],
    ['Identifier / Env', `${identifier} (${environment})`],
    [
      'Engine / Port',
      `${engine} ${engineVersion || 'default'} (port ${getDefaultPortForEngine(engine)})`,
    ],
    ['Instance Class', `${instanceClass} (Multi-AZ: ${multiAz})`],
    ['Storage', `${allocatedStorageGb} GiB ${storageType} (encrypted=${storageEncrypted})`],
    ['Subnets', chosenSubnetIds.join(', ')],
    ['Security Groups', securityGroupIds.join(', ')],
    ['Publicly Accessible', publiclyAccessible],
    ['Credential Mode', credentialMode],
    ['Deletion Protection', deletionProtection],
    ['Estimated Compute Cost', `${formatUsd(cost.monthlyUsd)}/mo (${cost.note})`],
  ]);

  const confirm = await promptConfirm(
    `Provision RDS database "${identifier}"? (Takes several minutes)`,
    false,
  );
  if (!confirm) return;

  const created = await ctx.executor.execute({
    operation: 'CreateRdsDatabase',
    resourceType: 'rds',
    resourceId: identifier,
    changesSummary: { ...config, manualPassword: config.manualPassword ? '[REDACTED]' : undefined },
    fn: () => rdsMgr.createDatabase(config),
  });

  showSuccess(
    `RDS ${created.identifier} available at ${created.endpoint}:${created.port}${created.secretArn ? ` (Secret: ${created.secretArn})` : ''}`,
  );
}

async function updateRdsFlow(ctx: AppContext, rdsMgr: RdsManager): Promise<void> {
  const identifier = await selectExistingDb(rdsMgr);
  const current = await rdsMgr.getInstance(identifier);
  if (!current) {
    showWarning(`RDS instance ${identifier} not found.`);
    return;
  }

  const newClass = await promptText({
    message: 'DB instance class:',
    defaultValue: current.DBInstanceClass ?? 'db.t4g.micro',
  });
  const newStorage = Number(
    await promptText({
      message: 'Allocated storage (GiB):',
      defaultValue: String(current.AllocatedStorage ?? 20),
    }),
  );
  const newRetention = Number(
    await promptText({
      message: 'Backup retention days:',
      defaultValue: String(current.BackupRetentionPeriod ?? 7),
    }),
  );

  const applyImmediately = await promptConfirm(
    'Apply changes IMMEDIATELY? (No = apply during maintenance window; safer for production)',
    false,
  );

  const plan = {
    identifier,
    instanceClass: newClass !== current.DBInstanceClass ? newClass : undefined,
    allocatedStorageGb: newStorage > (current.AllocatedStorage ?? 0) ? newStorage : undefined,
    backupRetentionPeriod:
      newRetention !== current.BackupRetentionPeriod ? newRetention : undefined,
    applyImmediately,
  };

  const impact = assessRdsModificationImpact(plan);
  p.note(
    [
      `Requires Reboot: ${impact.requiresReboot}`,
      `Potential Downtime: ${impact.potentialDowntime}`,
      ...impact.notes.map((n) => `• ${n}`),
    ].join('\n'),
    'RDS Modification Impact Analysis',
  );

  const ok = await promptConfirm(`Apply modifications to ${identifier}?`, false);
  if (!ok) return;

  await ctx.executor.execute({
    operation: 'ModifyRdsInstance',
    resourceType: 'rds',
    resourceId: identifier,
    changesSummary: plan,
    fn: () => rdsMgr.modifyInstance(plan),
  });
  showSuccess(`RDS modification submitted for ${identifier}.`);
}

async function lifecycleRdsFlow(ctx: AppContext, rdsMgr: RdsManager): Promise<void> {
  const identifier = await selectExistingDb(rdsMgr);
  const action = await promptSelect<
    'start' | 'stop' | 'reboot' | 'snapshot' | 'restore' | 'delete'
  >({
    message: `RDS Lifecycle (${identifier}):`,
    options: [
      { value: 'start', label: 'Start DB Instance' },
      { value: 'stop', label: 'Stop DB Instance' },
      { value: 'reboot', label: 'Reboot DB Instance' },
      { value: 'snapshot', label: 'Create Manual DB Snapshot' },
      { value: 'restore', label: 'Restore DB Instance from Snapshot' },
      { value: 'delete', label: 'Delete DB Instance (DESTRUCTIVE)' },
    ],
  });

  if (action === 'start') {
    await ctx.executor.execute({
      operation: 'StartRdsInstance',
      resourceType: 'rds',
      resourceId: identifier,
      fn: () => rdsMgr.startInstance(identifier),
    });
  } else if (action === 'stop') {
    await ctx.executor.execute({
      operation: 'StopRdsInstance',
      resourceType: 'rds',
      resourceId: identifier,
      fn: () => rdsMgr.stopInstance(identifier),
    });
  } else if (action === 'reboot') {
    await ctx.executor.execute({
      operation: 'RebootRdsInstance',
      resourceType: 'rds',
      resourceId: identifier,
      fn: () => rdsMgr.rebootInstance(identifier),
    });
  } else if (action === 'snapshot') {
    const snapId = await promptText({
      message: 'Snapshot identifier:',
      defaultValue: `${identifier}-snap-${Date.now()}`,
    });
    await ctx.executor.execute({
      operation: 'CreateRdsSnapshot',
      resourceType: 'rds',
      resourceId: snapId,
      fn: () => rdsMgr.createSnapshot(identifier, snapId),
    });
  } else if (action === 'restore') {
    const snapId = await promptText({ message: 'Source Snapshot Identifier:' });
    const targetId = await promptText({ message: 'New restored DB Identifier:' });
    await ctx.executor.execute({
      operation: 'RestoreRdsFromSnapshot',
      resourceType: 'rds',
      resourceId: targetId,
      fn: () =>
        rdsMgr.restoreFromSnapshot({ targetIdentifier: targetId, snapshotIdentifier: snapId }),
    });
  } else if (action === 'delete') {
    const db = await rdsMgr.getInstance(identifier);
    if (!db) {
      showWarning(`RDS instance ${identifier} not found.`);
      return;
    }

    let disableProtection = false;
    if (db.DeletionProtection) {
      showWarning(`RDS instance ${identifier} currently has Deletion Protection ENABLED.`);
      disableProtection = await promptConfirm(
        'Disable deletion protection first in order to delete this database?',
        false,
      );
      if (!disableProtection) {
        showInfo('Deletion aborted; deletion protection remains enabled.');
        return;
      }
    }

    const createFinalSnapshot = await promptConfirm(
      'Create a final DB snapshot before deletion? (STRONGLY RECOMMENDED to prevent permanent data loss)',
      true,
    );
    const finalSnapshotIdentifier = createFinalSnapshot
      ? await promptText({
          message: 'Final snapshot identifier:',
          defaultValue: `${identifier}-final-${Date.now()}`,
        })
      : undefined;

    await ctx.safety.confirmDestructive({
      actionLabel: 'Delete RDS Database',
      resourceType: 'rds',
      resourceId: identifier,
      consequences: [
        `Deletes RDS instance ${identifier} (${db.Engine}).`,
        createFinalSnapshot
          ? `Creates final snapshot "${finalSnapshotIdentifier}".`
          : 'SKIPS FINAL SNAPSHOT — ALL DATA AND AUTOMATED BACKUPS MAY BE PERMANENTLY LOST!',
      ],
    });

    await ctx.executor.execute({
      operation: 'DeleteRdsInstance',
      resourceType: 'rds',
      resourceId: identifier,
      fn: () =>
        rdsMgr.deleteInstanceSafely({
          identifier,
          skipFinalSnapshot: !createFinalSnapshot,
          finalSnapshotIdentifier,
          disableDeletionProtectionConfirmed: disableProtection,
        }),
    });
    showSuccess(`RDS deletion initiated for ${identifier}.`);
  }
}
