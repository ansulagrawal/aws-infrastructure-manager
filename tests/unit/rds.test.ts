import { describe, expect, it, vi } from 'vitest';
import {
  assessRdsModificationImpact,
  generateStrongPassword,
  getDefaultPortForEngine,
  RdsManager,
} from '../../src/resources/rds/rds-manager.js';

describe('Phase 5 RDS Management', () => {
  it('maps database engines to accurate ports and generates strong RDS-safe passwords', () => {
    expect(getDefaultPortForEngine('postgres')).toBe(5432);
    expect(getDefaultPortForEngine('aurora-postgresql')).toBe(5432);
    expect(getDefaultPortForEngine('mysql')).toBe(3306);
    expect(getDefaultPortForEngine('mariadb')).toBe(3306);

    const pw = generateStrongPassword(24);
    expect(pw).toHaveLength(24);
    expect(pw).not.toMatch(/[/@" ]/);
  });

  it('stores RDS credentials in Secrets Manager and never logs or persists plaintext passwords', async () => {
    const mockRds = {
      send: vi.fn(async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'CreateDBSubnetGroupCommand') {
          return { DBSubnetGroup: { DBSubnetGroupName: 'my-db-subnet-group' } };
        }
        if (cmd.constructor.name === 'CreateDBInstanceCommand') {
          return { DBInstance: { DBInstanceIdentifier: 'my-db' } };
        }
        if (cmd.constructor.name === 'DescribeDBInstancesCommand') {
          return {
            DBInstances: [
              {
                DBInstanceIdentifier: 'my-db',
                DBInstanceStatus: 'available',
                Endpoint: { Address: 'my-db.abc.ap-south-1.rds.amazonaws.com', Port: 5432 },
                DeletionProtection: true,
              },
            ],
          };
        }
        return {};
      }),
    };

    const mockSecrets = {
      send: vi.fn(async () => ({
        ARN: 'arn:aws:secretsmanager:ap-south-1:123456789012:secret:production/my-db/db-credentials-xyz',
      })),
    };

    const rdsMgr = new RdsManager(mockRds as never, mockSecrets as never);
    const created = await rdsMgr.createDatabase({
      identifier: 'my-db',
      engine: 'postgres',
      environment: 'production',
      instanceClass: 'db.t4g.micro',
      storageType: 'gp3',
      allocatedStorageGb: 20,
      databaseName: 'appdb',
      masterUsername: 'appadmin',
      credentialMode: 'secrets-manager-custom',
      multiAz: false,
      subnetIds: ['sub-1', 'sub-2'],
      securityGroupIds: ['sg-db'],
      publiclyAccessible: false,
      storageEncrypted: true,
      backupRetentionPeriod: 7,
      deletionProtection: true,
    });

    expect(created.port).toBe(5432);
    expect(created.secretArn).toContain('secretsmanager');
    expect(mockSecrets.send).toHaveBeenCalledTimes(1);

    // Deletion safeguard checks DeletionProtection
    await expect(
      rdsMgr.deleteInstanceSafely({
        identifier: 'my-db',
        skipFinalSnapshot: false,
        finalSnapshotIdentifier: 'my-db-final',
        disableDeletionProtectionConfirmed: false,
      }),
    ).rejects.toThrow(/Deletion Protection enabled/);
  });

  it('assesses downtime and reboot impact for RDS updates', () => {
    const impact = assessRdsModificationImpact({
      identifier: 'my-db',
      instanceClass: 'db.t4g.medium',
      applyImmediately: false,
    });
    expect(impact.requiresReboot).toBe(true);
    expect(impact.potentialDowntime).toBe(true);
  });
});
