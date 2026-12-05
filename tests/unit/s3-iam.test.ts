import { describe, expect, it, vi } from 'vitest';
import {
  generateS3PolicyDocument,
  MANAGED_SID_PREFIX,
} from '../../src/permissions/policy-generator.js';
import { mergePolicyDocuments } from '../../src/permissions/policy-merger.js';
import { S3Manager } from '../../src/resources/s3/s3-manager.js';

describe('Phase 2 S3 & IAM Policies', () => {
  it('generates separate bucket and object ARNs and rejects IAM groups in bucket policies', () => {
    const doc = generateS3PolicyDocument({
      bucketName: 'acme-api-assets',
      preset: 'read-write',
      policyKind: 'bucket-policy',
      principalType: 'role',
      principalArn: 'arn:aws:iam::123456789012:role/acme-api-role',
      requireTls: true,
    });

    expect(doc.Statement).toHaveLength(3);
    expect(doc.Statement[0]?.Resource).toBe('arn:aws:s3:::acme-api-assets');
    expect(doc.Statement[1]?.Resource).toBe('arn:aws:s3:::acme-api-assets/*');
    expect(doc.Statement[2]?.Effect).toBe('Deny');

    expect(() =>
      generateS3PolicyDocument({
        bucketName: 'acme-api-assets',
        preset: 'read-only',
        policyKind: 'bucket-policy',
        principalType: 'group',
        principalArn: 'arn:aws:iam::123456789012:group/devs',
      }),
    ).toThrow(/IAM groups cannot be referenced as bucket policy principals/);
  });

  it('merges policies while preserving unrelated existing statements', () => {
    const existing = {
      Version: '2012-10-17' as const,
      Statement: [
        {
          Sid: 'ExistingThirdPartyAudit',
          Effect: 'Allow' as const,
          Principal: { AWS: 'arn:aws:iam::999999999999:root' },
          Action: 's3:GetObject',
          Resource: 'arn:aws:s3:::acme-api-assets/*',
        },
        {
          Sid: `${MANAGED_SID_PREFIX}S3Bucket_acmeapiassets`,
          Effect: 'Allow' as const,
          Action: ['s3:ListBucket'],
          Resource: 'arn:aws:s3:::acme-api-assets',
        },
      ],
    };

    const incoming = generateS3PolicyDocument({
      bucketName: 'acme-api-assets',
      preset: 'read-only',
      policyKind: 'identity-based',
      statementIdSuffix: 'acmeapiassets',
    });

    const merged = mergePolicyDocuments(existing, incoming);
    expect(merged.preservedStatementsCount).toBe(1);
    expect(merged.replacedManagedCount).toBe(1);
    expect(merged.merged.Statement.some((s) => s.Sid === 'ExistingThirdPartyAudit')).toBe(true);
    expect(merged.merged.Statement.some((s) => s.Sid?.startsWith(MANAGED_SID_PREFIX))).toBe(true);
  });

  it('creates S3 bucket with secure defaults and refuses deleting non-empty or Object-Locked buckets', async () => {
    const commandsSent: string[] = [];
    const mockS3Client = {
      send: vi.fn(
        async (cmd: { constructor: { name: string }; input?: Record<string, unknown> }) => {
          commandsSent.push(cmd.constructor.name);
          if (cmd.constructor.name === 'GetBucketLocationCommand') {
            return { LocationConstraint: 'ap-south-1' };
          }
          if (cmd.constructor.name === 'ListObjectsV2Command') {
            return {
              KeyCount: 2,
              Contents: [{ Key: 'a.txt' }, { Key: 'b.txt' }],
              IsTruncated: false,
            };
          }
          if (cmd.constructor.name === 'ListObjectVersionsCommand') {
            return {
              Versions: [{ Key: 'a.txt', VersionId: 'v1' }],
              DeleteMarkers: [],
              IsTruncated: false,
            };
          }
          if (cmd.constructor.name === 'GetObjectLockConfigurationCommand') {
            return { ObjectLockConfiguration: { ObjectLockEnabled: 'Enabled' } };
          }
          return {};
        },
      ),
    };

    const s3Mgr = new S3Manager(() => mockS3Client as never);
    await s3Mgr.createBucket({
      bucketName: 'my-secure-bucket',
      region: 'ap-south-1',
      versioning: true,
      encryption: 'AES256',
      blockPublicAccess: true,
      objectOwnership: 'BucketOwnerEnforced',
    });

    expect(commandsSent).toContain('CreateBucketCommand');
    expect(commandsSent).toContain('PutPublicAccessBlockCommand');
    expect(commandsSent).toContain('PutBucketOwnershipControlsCommand');
    expect(commandsSent).toContain('PutBucketVersioningCommand');
    expect(commandsSent).toContain('PutBucketEncryptionCommand');

    await expect(s3Mgr.deleteBucket('my-secure-bucket')).rejects.toThrow(/not empty/);
    await expect(s3Mgr.emptyNonLockedObjects('my-secure-bucket')).rejects.toThrow(
      /Object Lock enabled/,
    );
  });
});
