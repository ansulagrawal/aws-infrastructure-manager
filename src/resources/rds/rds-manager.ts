import { randomBytes } from 'node:crypto';
import {
  CreateDBClusterCommand,
  CreateDBInstanceCommand,
  CreateDBSnapshotCommand,
  CreateDBSubnetGroupCommand,
  type DBCluster,
  type DBInstance,
  type DBSubnetGroup,
  DeleteDBInstanceCommand,
  DescribeDBClustersCommand,
  DescribeDBEngineVersionsCommand,
  DescribeDBInstancesCommand,
  DescribeDBSubnetGroupsCommand,
  DescribeOrderableDBInstanceOptionsCommand,
  ModifyDBInstanceCommand,
  type RDSClient,
  RebootDBInstanceCommand,
  RestoreDBInstanceFromDBSnapshotCommand,
  StartDBInstanceCommand,
  StopDBInstanceCommand,
} from '@aws-sdk/client-rds';
import {
  CreateSecretCommand,
  DescribeSecretCommand,
  GetSecretValueCommand,
  type SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { pollWithBackoff } from '../../core/execution-engine.js';
import { classifyAwsError, SafetyViolationError, ValidationError } from '../../utils/errors.js';
import { toAwsTags } from '../../utils/format.js';

export type SupportedRdsEngine =
  | 'postgres'
  | 'mysql'
  | 'mariadb'
  | 'sqlserver-ex'
  | 'aurora-postgresql'
  | 'aurora-mysql';

export function getDefaultPortForEngine(engine: string): number {
  if (engine.includes('postgres')) return 5432;
  if (engine.includes('mysql') || engine.includes('mariadb')) return 3306;
  if (engine.includes('sqlserver')) return 1433;
  return 5432;
}

export function generateStrongPassword(length = 24): string {
  // Exclude RDS-disallowed chars '/', '@', '"', ' '
  const charset = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!#$%&*()-_=+';
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += charset[bytes[i]! % charset.length];
  }
  return out;
}

export interface CreateRdsConfig {
  identifier: string;
  engine: SupportedRdsEngine;
  engineVersion?: string;
  environment: string;
  instanceClass: string;
  storageType: 'gp3' | 'gp2' | 'io1';
  allocatedStorageGb: number;
  maxAllocatedStorageGb?: number;
  databaseName: string;
  masterUsername: string;
  credentialMode: 'rds-managed-secret' | 'secrets-manager-custom' | 'manual-password';
  manualPassword?: string;
  multiAz: boolean;
  subnetIds: string[];
  existingSubnetGroupName?: string;
  securityGroupIds: string[];
  publiclyAccessible: boolean;
  storageEncrypted: boolean;
  kmsKeyId?: string;
  backupRetentionPeriod: number;
  deletionProtection: boolean;
  iamDatabaseAuth?: boolean;
  performanceInsights?: boolean;
  preferredMaintenanceWindow?: string;
  tags?: Record<string, string>;
}

export interface RdsModifyPlan {
  identifier: string;
  instanceClass?: string;
  allocatedStorageGb?: number;
  maxAllocatedStorageGb?: number;
  engineVersion?: string;
  backupRetentionPeriod?: number;
  preferredMaintenanceWindow?: string;
  securityGroupIds?: string[];
  dbParameterGroupName?: string;
  optionGroupName?: string;
  deletionProtection?: boolean;
  applyImmediately: boolean;
}

export interface RdsChangeImpact {
  requiresReboot: boolean;
  potentialDowntime: boolean;
  notes: string[];
}

export function assessRdsModificationImpact(plan: RdsModifyPlan): RdsChangeImpact {
  const notes: string[] = [];
  let requiresReboot = false;
  let potentialDowntime = false;

  if (plan.instanceClass) {
    requiresReboot = true;
    potentialDowntime = true;
    notes.push(
      'Changing DB instance class triggers a compute restart (brief failover in Multi-AZ).',
    );
  }
  if (plan.engineVersion) {
    requiresReboot = true;
    potentialDowntime = true;
    notes.push('Engine version upgrade causes database downtime during upgrade.');
  }
  if (plan.dbParameterGroupName) {
    requiresReboot = true;
    notes.push('Changing parameter group requires a manual DB reboot for static parameters.');
  }
  if (plan.allocatedStorageGb) {
    notes.push('Storage increase applies online, though storage cannot be shrunk in-place.');
  }
  if (plan.applyImmediately) {
    notes.push(
      'ApplyImmediately=true: changes will execute right away rather than waiting for maintenance window.',
    );
  } else {
    notes.push('ApplyImmediately=false: disruptive changes wait for the next maintenance window.');
  }

  return { requiresReboot, potentialDowntime, notes };
}

export class RdsManager {
  constructor(
    private readonly rds: RDSClient,
    private readonly secretsManager?: SecretsManagerClient,
  ) {}

  public async listInstances(): Promise<DBInstance[]> {
    try {
      const res = await this.rds.send(new DescribeDBInstancesCommand({}));
      return res.DBInstances ?? [];
    } catch (error) {
      throw classifyAwsError(error, 'List RDS instances');
    }
  }

  public async listClusters(): Promise<DBCluster[]> {
    try {
      const res = await this.rds.send(new DescribeDBClustersCommand({}));
      return res.DBClusters ?? [];
    } catch (error) {
      throw classifyAwsError(error, 'List Aurora clusters');
    }
  }

  public async getInstance(identifier: string): Promise<DBInstance | null> {
    try {
      const res = await this.rds.send(
        new DescribeDBInstancesCommand({ DBInstanceIdentifier: identifier }),
      );
      return res.DBInstances?.[0] ?? null;
    } catch (error) {
      const classified = classifyAwsError(error, `Inspect RDS ${identifier}`);
      if (classified.code === 'AWS_NOT_FOUND') return null;
      throw classified;
    }
  }

  public async discoverEngineVersions(engine: SupportedRdsEngine): Promise<string[]> {
    try {
      const res = await this.rds.send(
        new DescribeDBEngineVersionsCommand({
          Engine: engine,
          DefaultOnly: false,
        }),
      );
      return (res.DBEngineVersions ?? [])
        .map((v) => v.EngineVersion)
        .filter((v): v is string => Boolean(v))
        .reverse()
        .slice(0, 12);
    } catch (error) {
      throw classifyAwsError(error, `Discover versions for ${engine}`);
    }
  }

  public async discoverInstanceClasses(
    engine: SupportedRdsEngine,
    engineVersion?: string,
  ): Promise<string[]> {
    try {
      const res = await this.rds.send(
        new DescribeOrderableDBInstanceOptionsCommand({
          Engine: engine,
          EngineVersion: engineVersion,
          MaxRecords: 50,
        }),
      );
      const classes = new Set<string>();
      for (const opt of res.OrderableDBInstanceOptions ?? []) {
        if (opt.DBInstanceClass) classes.add(opt.DBInstanceClass);
      }
      return Array.from(classes).sort();
    } catch (error) {
      throw classifyAwsError(error, `Discover instance classes for ${engine}`);
    }
  }

  public async listSubnetGroups(): Promise<DBSubnetGroup[]> {
    try {
      const res = await this.rds.send(new DescribeDBSubnetGroupsCommand({}));
      return res.DBSubnetGroups ?? [];
    } catch (error) {
      throw classifyAwsError(error, 'List DB subnet groups');
    }
  }

  public async createDbSubnetGroup(options: {
    name: string;
    description: string;
    subnetIds: string[];
    tags?: Record<string, string>;
  }): Promise<string> {
    if (options.subnetIds.length < 2) {
      throw new ValidationError(
        'RDS DB Subnet Group requires at least 2 subnets in different Availability Zones.',
      );
    }
    try {
      const res = await this.rds.send(
        new CreateDBSubnetGroupCommand({
          DBSubnetGroupName: options.name,
          DBSubnetGroupDescription: options.description,
          SubnetIds: options.subnetIds,
          Tags: toAwsTags({ ManagedBy: 'aws-infrastructure-manager', ...options.tags }),
        }),
      );
      return res.DBSubnetGroup?.DBSubnetGroupName ?? options.name;
    } catch (error) {
      throw classifyAwsError(error, `Create DB subnet group ${options.name}`);
    }
  }

  public async storeCredentialsSecret(options: {
    secretName: string;
    username: string;
    password: string;
    engine: string;
    databaseName: string;
    port: number;
    host?: string;
  }): Promise<string> {
    if (!this.secretsManager) {
      throw new ValidationError('SecretsManagerClient is required to store DB credentials.');
    }
    try {
      const res = await this.secretsManager.send(
        new CreateSecretCommand({
          Name: options.secretName,
          Description: `Database credentials for ${options.secretName} managed by aws-infrastructure-manager`,
          SecretString: JSON.stringify({
            username: options.username,
            password: options.password,
            engine: options.engine,
            dbname: options.databaseName,
            port: options.port,
            ...(options.host ? { host: options.host } : {}),
          }),
          Tags: toAwsTags({ ManagedBy: 'aws-infrastructure-manager' }),
        }),
      );
      if (!res.ARN) throw new Error('CreateSecret did not return an ARN.');
      return res.ARN;
    } catch (error) {
      throw classifyAwsError(error, `Create Secrets Manager secret ${options.secretName}`);
    }
  }

  public async describeSecretMetadata(
    secretArnOrId: string,
  ): Promise<{ arn: string; name: string } | null> {
    if (!this.secretsManager) return null;
    try {
      const res = await this.secretsManager.send(
        new DescribeSecretCommand({ SecretId: secretArnOrId }),
      );
      return { arn: res.ARN ?? secretArnOrId, name: res.Name ?? secretArnOrId };
    } catch {
      return null;
    }
  }

  public async createDatabase(config: CreateRdsConfig): Promise<{
    identifier: string;
    endpoint?: string;
    port: number;
    secretArn?: string;
    isAuroraCluster: boolean;
  }> {
    if (config.environment === 'production' && !config.deletionProtection) {
      throw new SafetyViolationError(
        'Production RDS databases should have deletion protection enabled by default.',
      );
    }

    const subnetGroupName =
      config.existingSubnetGroupName ??
      (await this.createDbSubnetGroup({
        name: `${config.identifier}-subnet-group`,
        description: `Subnet group for ${config.identifier}`,
        subnetIds: config.subnetIds,
        tags: { Environment: config.environment },
      }));

    const port = getDefaultPortForEngine(config.engine);
    const awsTags = toAwsTags({
      Name: config.identifier,
      Environment: config.environment,
      ManagedBy: 'aws-infrastructure-manager',
      ...config.tags,
    });

    let masterUserPassword: string | undefined;
    let manageMasterUserPassword = false;
    let secretArn: string | undefined;

    if (config.credentialMode === 'rds-managed-secret') {
      manageMasterUserPassword = true;
    } else {
      masterUserPassword =
        config.credentialMode === 'manual-password' && config.manualPassword
          ? config.manualPassword
          : generateStrongPassword();

      if (config.credentialMode === 'secrets-manager-custom' && this.secretsManager) {
        secretArn = await this.storeCredentialsSecret({
          secretName: `${config.environment}/${config.identifier}/db-credentials`,
          username: config.masterUsername,
          password: masterUserPassword,
          engine: config.engine,
          databaseName: config.databaseName,
          port,
        });
      }
    }

    const isAurora = config.engine === 'aurora-postgresql' || config.engine === 'aurora-mysql';

    try {
      if (isAurora) {
        const clusterRes = await this.rds.send(
          new CreateDBClusterCommand({
            DBClusterIdentifier: config.identifier,
            Engine: config.engine,
            EngineVersion: config.engineVersion,
            DatabaseName: config.databaseName,
            MasterUsername: config.masterUsername,
            ManageMasterUserPassword: manageMasterUserPassword || undefined,
            MasterUserPassword: manageMasterUserPassword ? undefined : masterUserPassword,
            DBSubnetGroupName: subnetGroupName,
            VpcSecurityGroupIds: config.securityGroupIds,
            StorageEncrypted: config.storageEncrypted,
            KmsKeyId: config.kmsKeyId,
            BackupRetentionPeriod: config.backupRetentionPeriod,
            DeletionProtection: config.deletionProtection,
            EnableIAMDatabaseAuthentication: config.iamDatabaseAuth,
            Port: port,
            Tags: awsTags,
          }),
        );

        await this.rds.send(
          new CreateDBInstanceCommand({
            DBInstanceIdentifier: `${config.identifier}-writer`,
            DBClusterIdentifier: config.identifier,
            Engine: config.engine,
            DBInstanceClass: config.instanceClass,
            PubliclyAccessible: config.publiclyAccessible,
            Tags: awsTags,
          }),
        );

        const readyCluster = await pollWithBackoff({
          label: `Aurora cluster ${config.identifier}`,
          initialDelayMs: 10000,
          timeoutMs: 1200000,
          check: async () => {
            const c = await this.rds.send(
              new DescribeDBClustersCommand({ DBClusterIdentifier: config.identifier }),
            );
            const cluster = c.DBClusters?.[0];
            const status = cluster?.Status;
            if (status === 'failed')
              return { done: false, failed: true, reason: 'Aurora cluster creation failed' };
            return {
              done: status === 'available',
              statusText: `Cluster status: ${status}`,
              value: cluster,
            };
          },
        });

        return {
          identifier: config.identifier,
          endpoint: readyCluster.Endpoint ?? clusterRes.DBCluster?.Endpoint,
          port,
          secretArn: secretArn ?? readyCluster.MasterUserSecret?.SecretArn,
          isAuroraCluster: true,
        };
      }

      const instRes = await this.rds.send(
        new CreateDBInstanceCommand({
          DBInstanceIdentifier: config.identifier,
          Engine: config.engine,
          EngineVersion: config.engineVersion,
          DBInstanceClass: config.instanceClass,
          StorageType: config.storageType,
          AllocatedStorage: config.allocatedStorageGb,
          MaxAllocatedStorage: config.maxAllocatedStorageGb,
          DBName: config.engine.startsWith('sqlserver') ? undefined : config.databaseName,
          MasterUsername: config.masterUsername,
          ManageMasterUserPassword: manageMasterUserPassword || undefined,
          MasterUserPassword: manageMasterUserPassword ? undefined : masterUserPassword,
          DBSubnetGroupName: subnetGroupName,
          VpcSecurityGroupIds: config.securityGroupIds,
          PubliclyAccessible: config.publiclyAccessible,
          MultiAZ: config.multiAz,
          StorageEncrypted: config.storageEncrypted,
          KmsKeyId: config.kmsKeyId,
          BackupRetentionPeriod: config.backupRetentionPeriod,
          DeletionProtection: config.deletionProtection,
          EnableIAMDatabaseAuthentication: config.iamDatabaseAuth,
          EnablePerformanceInsights: config.performanceInsights,
          PreferredMaintenanceWindow: config.preferredMaintenanceWindow,
          Port: port,
          Tags: awsTags,
        }),
      );

      const ready = await pollWithBackoff({
        label: `RDS instance ${config.identifier}`,
        initialDelayMs: 10000,
        timeoutMs: 1200000,
        check: async () => {
          const check = await this.getInstance(config.identifier);
          const status = check?.DBInstanceStatus;
          if (status === 'failed' || status === 'incompatible-parameters') {
            return { done: false, failed: true, reason: `RDS entered ${status}` };
          }
          return {
            done: status === 'available',
            statusText: `RDS status: ${status}`,
            value: check ?? instRes.DBInstance,
          };
        },
      });

      return {
        identifier: config.identifier,
        endpoint: ready?.Endpoint?.Address,
        port: ready?.Endpoint?.Port ?? port,
        secretArn: secretArn ?? ready?.MasterUserSecret?.SecretArn,
        isAuroraCluster: false,
      };
    } catch (error) {
      throw classifyAwsError(error, `Create RDS ${config.identifier}`);
    }
  }

  public async modifyInstance(plan: RdsModifyPlan): Promise<DBInstance | undefined> {
    try {
      const res = await this.rds.send(
        new ModifyDBInstanceCommand({
          DBInstanceIdentifier: plan.identifier,
          DBInstanceClass: plan.instanceClass,
          AllocatedStorage: plan.allocatedStorageGb,
          MaxAllocatedStorage: plan.maxAllocatedStorageGb,
          EngineVersion: plan.engineVersion,
          BackupRetentionPeriod: plan.backupRetentionPeriod,
          PreferredMaintenanceWindow: plan.preferredMaintenanceWindow,
          VpcSecurityGroupIds: plan.securityGroupIds,
          DBParameterGroupName: plan.dbParameterGroupName,
          OptionGroupName: plan.optionGroupName,
          DeletionProtection: plan.deletionProtection,
          ApplyImmediately: plan.applyImmediately,
        }),
      );
      return res.DBInstance;
    } catch (error) {
      throw classifyAwsError(error, `Modify RDS ${plan.identifier}`);
    }
  }

  public async startInstance(identifier: string): Promise<void> {
    try {
      await this.rds.send(new StartDBInstanceCommand({ DBInstanceIdentifier: identifier }));
    } catch (error) {
      throw classifyAwsError(error, `Start RDS ${identifier}`);
    }
  }

  public async stopInstance(identifier: string): Promise<void> {
    try {
      await this.rds.send(new StopDBInstanceCommand({ DBInstanceIdentifier: identifier }));
    } catch (error) {
      throw classifyAwsError(error, `Stop RDS ${identifier}`);
    }
  }

  public async rebootInstance(identifier: string): Promise<void> {
    try {
      await this.rds.send(new RebootDBInstanceCommand({ DBInstanceIdentifier: identifier }));
    } catch (error) {
      throw classifyAwsError(error, `Reboot RDS ${identifier}`);
    }
  }

  public async createSnapshot(identifier: string, snapshotId: string): Promise<void> {
    try {
      await this.rds.send(
        new CreateDBSnapshotCommand({
          DBInstanceIdentifier: identifier,
          DBSnapshotIdentifier: snapshotId,
          Tags: toAwsTags({ ManagedBy: 'aws-infrastructure-manager' }),
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Create snapshot ${snapshotId}`);
    }
  }

  public async restoreFromSnapshot(options: {
    targetIdentifier: string;
    snapshotIdentifier: string;
    instanceClass?: string;
    subnetGroupName?: string;
    securityGroupIds?: string[];
  }): Promise<void> {
    try {
      await this.rds.send(
        new RestoreDBInstanceFromDBSnapshotCommand({
          DBInstanceIdentifier: options.targetIdentifier,
          DBSnapshotIdentifier: options.snapshotIdentifier,
          DBInstanceClass: options.instanceClass,
          DBSubnetGroupName: options.subnetGroupName,
          VpcSecurityGroupIds: options.securityGroupIds,
          PubliclyAccessible: false,
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Restore RDS ${options.targetIdentifier}`);
    }
  }

  public async deleteInstanceSafely(options: {
    identifier: string;
    skipFinalSnapshot: boolean;
    finalSnapshotIdentifier?: string;
    disableDeletionProtectionConfirmed?: boolean;
  }): Promise<void> {
    const inst = await this.getInstance(options.identifier);
    if (!inst) {
      throw new ValidationError(`RDS instance ${options.identifier} not found.`);
    }

    if (inst.DeletionProtection && !options.disableDeletionProtectionConfirmed) {
      throw new SafetyViolationError(
        `RDS instance ${options.identifier} has Deletion Protection enabled.`,
        'Explicitly confirm disabling deletion protection before deleting.',
      );
    }

    if (!options.skipFinalSnapshot && !options.finalSnapshotIdentifier) {
      throw new ValidationError(
        'A finalSnapshotIdentifier is required unless skipFinalSnapshot is explicitly confirmed.',
      );
    }

    try {
      if (inst.DeletionProtection && options.disableDeletionProtectionConfirmed) {
        await this.modifyInstance({
          identifier: options.identifier,
          deletionProtection: false,
          applyImmediately: true,
        });
      }

      await this.rds.send(
        new DeleteDBInstanceCommand({
          DBInstanceIdentifier: options.identifier,
          SkipFinalSnapshot: options.skipFinalSnapshot,
          FinalDBSnapshotIdentifier: options.skipFinalSnapshot
            ? undefined
            : options.finalSnapshotIdentifier,
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Delete RDS ${options.identifier}`);
    }
  }
}

export async function verifySecretExists(
  client: SecretsManagerClient,
  secretId: string,
): Promise<boolean> {
  try {
    await client.send(new GetSecretValueCommand({ SecretId: secretId }));
    return true;
  } catch {
    return false;
  }
}
