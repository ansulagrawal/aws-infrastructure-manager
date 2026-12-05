import {
  type BucketLocationConstraint,
  type CORSRule,
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteBucketCorsCommand,
  DeleteBucketLifecycleCommand,
  DeleteBucketWebsiteCommand,
  DeleteObjectsCommand,
  GetBucketAccelerateConfigurationCommand,
  GetBucketCorsCommand,
  GetBucketEncryptionCommand,
  GetBucketLifecycleConfigurationCommand,
  GetBucketLocationCommand,
  GetBucketLoggingCommand,
  GetBucketNotificationConfigurationCommand,
  GetBucketOwnershipControlsCommand,
  GetBucketPolicyCommand,
  GetBucketReplicationCommand,
  GetBucketTaggingCommand,
  GetBucketVersioningCommand,
  GetBucketWebsiteCommand,
  GetObjectLockConfigurationCommand,
  GetPublicAccessBlockCommand,
  type LifecycleRule,
  ListBucketsCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  type NotificationConfiguration,
  PutBucketAccelerateConfigurationCommand,
  PutBucketCorsCommand,
  PutBucketEncryptionCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketLoggingCommand,
  PutBucketNotificationConfigurationCommand,
  PutBucketOwnershipControlsCommand,
  PutBucketPolicyCommand,
  PutBucketReplicationCommand,
  PutBucketTaggingCommand,
  PutBucketVersioningCommand,
  PutBucketWebsiteCommand,
  PutPublicAccessBlockCommand,
  type ReplicationConfiguration,
  type S3Client,
} from '@aws-sdk/client-s3';
import type { IamPolicyDocument } from '../../permissions/policy-generator.js';
import { mergePolicyDocuments, type PolicyMergeResult } from '../../permissions/policy-merger.js';
import { AwsInfraError, classifyAwsError } from '../../utils/errors.js';
import { normalizeTags, toAwsTags } from '../../utils/format.js';

export interface S3CreateConfig {
  bucketName: string;
  region: string;
  environment?: string;
  description?: string;
  tags?: Record<string, string>;
  versioning: boolean;
  encryption: 'AES256' | 'aws:kms';
  kmsKeyId?: string;
  blockPublicAccess: boolean;
  objectOwnership: 'BucketOwnerEnforced' | 'BucketOwnerPreferred' | 'ObjectWriter';
  objectLockEnabled?: boolean;
  lifecycleRules?: LifecycleRule[];
  corsRules?: CORSRule[];
  accessLogging?: { targetBucket: string; targetPrefix: string };
  notifications?: NotificationConfiguration;
  replication?: ReplicationConfiguration;
}

export interface S3BucketInspection {
  bucketName: string;
  region: string;
  versioning: 'Enabled' | 'Suspended' | 'Disabled';
  encryption: { algorithm: string; kmsKeyId?: string } | null;
  publicAccessBlock: {
    blockPublicAcls: boolean;
    ignorePublicAcls: boolean;
    blockPublicPolicy: boolean;
    restrictPublicBuckets: boolean;
  } | null;
  objectOwnership: string | null;
  objectLockEnabled: boolean;
  lifecycleRulesCount: number;
  lifecycleRules: LifecycleRule[];
  corsRules: CORSRule[];
  accessLogging: { targetBucket?: string; targetPrefix?: string } | null;
  websiteEnabled: boolean;
  transferAcceleration: string | null;
  hasPolicy: boolean;
  policyDocument: IamPolicyDocument | null;
  hasReplication: boolean;
  tags: Record<string, string>;
}

export interface S3BucketContentsSummary {
  objectCountSampled: number;
  versionCountSampled: number;
  deleteMarkerCountSampled: number;
  isTruncated: boolean;
  objectLockEnabled: boolean;
}

export class S3Manager {
  constructor(private readonly s3Factory: (region?: string) => S3Client) {}

  private async safeCall<T>(fn: () => Promise<T>): Promise<T | null> {
    try {
      return await fn();
    } catch (error) {
      const code = (error as { name?: string })?.name;
      if (
        code === 'NoSuchBucketPolicy' ||
        code === 'NoSuchLifecycleConfiguration' ||
        code === 'NoSuchCORSConfiguration' ||
        code === 'NoSuchTagSet' ||
        code === 'ServerSideEncryptionConfigurationNotFoundError' ||
        code === 'NoSuchPublicAccessBlockConfiguration' ||
        code === 'OwnershipControlsNotFoundError' ||
        code === 'ObjectLockConfigurationNotFoundError' ||
        code === 'NoSuchWebsiteConfiguration' ||
        code === 'ReplicationConfigurationNotFoundError'
      ) {
        return null;
      }
      throw error;
    }
  }

  public async listBuckets(
    regionFilter?: string,
  ): Promise<Array<{ name: string; creationDate?: Date; region?: string }>> {
    try {
      const client = this.s3Factory();
      const res = await client.send(new ListBucketsCommand({}));
      const buckets = res.Buckets ?? [];

      const enriched = await Promise.all(
        buckets.map(async (b) => {
          const name = b.Name ?? '';
          let region: string | undefined;
          try {
            const loc = await client.send(new GetBucketLocationCommand({ Bucket: name }));
            region = loc.LocationConstraint || 'us-east-1';
          } catch {
            region = undefined;
          }
          return { name, creationDate: b.CreationDate, region };
        }),
      );

      if (regionFilter) {
        return enriched.filter((b) => b.region === regionFilter);
      }
      return enriched;
    } catch (error) {
      throw classifyAwsError(error, 'List S3 buckets');
    }
  }

  public async getBucketRegion(bucketName: string): Promise<string> {
    try {
      const res = await this.s3Factory().send(new GetBucketLocationCommand({ Bucket: bucketName }));
      return res.LocationConstraint || 'us-east-1';
    } catch (error) {
      throw classifyAwsError(error, `Get region for bucket ${bucketName}`);
    }
  }

  public async createBucket(config: S3CreateConfig): Promise<void> {
    const client = this.s3Factory(config.region);
    try {
      await client.send(
        new CreateBucketCommand({
          Bucket: config.bucketName,
          ObjectLockEnabledForBucket: config.objectLockEnabled || undefined,
          CreateBucketConfiguration:
            config.region === 'us-east-1'
              ? undefined
              : { LocationConstraint: config.region as BucketLocationConstraint },
        }),
      );

      // Secure default: Public Access Block
      if (config.blockPublicAccess) {
        await client.send(
          new PutPublicAccessBlockCommand({
            Bucket: config.bucketName,
            PublicAccessBlockConfiguration: {
              BlockPublicAcls: true,
              IgnorePublicAcls: true,
              BlockPublicPolicy: true,
              RestrictPublicBuckets: true,
            },
          }),
        );
      }

      // Object Ownership (ACLs disabled by default)
      await client.send(
        new PutBucketOwnershipControlsCommand({
          Bucket: config.bucketName,
          OwnershipControls: {
            Rules: [{ ObjectOwnership: config.objectOwnership }],
          },
        }),
      );

      // Versioning
      if (config.versioning || config.objectLockEnabled) {
        await client.send(
          new PutBucketVersioningCommand({
            Bucket: config.bucketName,
            VersioningConfiguration: { Status: 'Enabled' },
          }),
        );
      }

      // Encryption
      await client.send(
        new PutBucketEncryptionCommand({
          Bucket: config.bucketName,
          ServerSideEncryptionConfiguration: {
            Rules: [
              {
                ApplyServerSideEncryptionByDefault: {
                  SSEAlgorithm: config.encryption,
                  KMSMasterKeyID: config.encryption === 'aws:kms' ? config.kmsKeyId : undefined,
                },
                BucketKeyEnabled: config.encryption === 'aws:kms',
              },
            ],
          },
        }),
      );

      // Tags
      const tags: Record<string, string> = {
        ManagedBy: 'aws-infrastructure-manager',
        ...(config.environment ? { Environment: config.environment } : {}),
        ...(config.description ? { Description: config.description.slice(0, 250) } : {}),
        ...config.tags,
      };
      if (Object.keys(tags).length > 0) {
        await client.send(
          new PutBucketTaggingCommand({
            Bucket: config.bucketName,
            Tagging: { TagSet: toAwsTags(tags) },
          }),
        );
      }

      if (config.lifecycleRules && config.lifecycleRules.length > 0) {
        await client.send(
          new PutBucketLifecycleConfigurationCommand({
            Bucket: config.bucketName,
            LifecycleConfiguration: { Rules: config.lifecycleRules },
          }),
        );
      }

      if (config.corsRules && config.corsRules.length > 0) {
        await client.send(
          new PutBucketCorsCommand({
            Bucket: config.bucketName,
            CORSConfiguration: { CORSRules: config.corsRules },
          }),
        );
      }

      if (config.accessLogging) {
        await client.send(
          new PutBucketLoggingCommand({
            Bucket: config.bucketName,
            BucketLoggingStatus: {
              LoggingEnabled: {
                TargetBucket: config.accessLogging.targetBucket,
                TargetPrefix: config.accessLogging.targetPrefix,
              },
            },
          }),
        );
      }

      if (config.notifications) {
        await client.send(
          new PutBucketNotificationConfigurationCommand({
            Bucket: config.bucketName,
            NotificationConfiguration: config.notifications,
          }),
        );
      }

      if (config.replication) {
        await client.send(
          new PutBucketReplicationCommand({
            Bucket: config.bucketName,
            ReplicationConfiguration: config.replication,
          }),
        );
      }
    } catch (error) {
      throw classifyAwsError(error, `Create S3 bucket ${config.bucketName}`);
    }
  }

  public async inspectBucket(bucketName: string): Promise<S3BucketInspection> {
    try {
      const region = await this.getBucketRegion(bucketName);
      const client = this.s3Factory(region);

      const [
        versioning,
        encryption,
        pab,
        ownership,
        objectLock,
        lifecycle,
        cors,
        logging,
        website,
        accelerate,
        policy,
        replication,
        tagging,
      ] = await Promise.all([
        this.safeCall(() => client.send(new GetBucketVersioningCommand({ Bucket: bucketName }))),
        this.safeCall(() => client.send(new GetBucketEncryptionCommand({ Bucket: bucketName }))),
        this.safeCall(() => client.send(new GetPublicAccessBlockCommand({ Bucket: bucketName }))),
        this.safeCall(() =>
          client.send(new GetBucketOwnershipControlsCommand({ Bucket: bucketName })),
        ),
        this.safeCall(() =>
          client.send(new GetObjectLockConfigurationCommand({ Bucket: bucketName })),
        ),
        this.safeCall(() =>
          client.send(new GetBucketLifecycleConfigurationCommand({ Bucket: bucketName })),
        ),
        this.safeCall(() => client.send(new GetBucketCorsCommand({ Bucket: bucketName }))),
        this.safeCall(() => client.send(new GetBucketLoggingCommand({ Bucket: bucketName }))),
        this.safeCall(() => client.send(new GetBucketWebsiteCommand({ Bucket: bucketName }))),
        this.safeCall(() =>
          client.send(new GetBucketAccelerateConfigurationCommand({ Bucket: bucketName })),
        ),
        this.safeCall(() => client.send(new GetBucketPolicyCommand({ Bucket: bucketName }))),
        this.safeCall(() => client.send(new GetBucketReplicationCommand({ Bucket: bucketName }))),
        this.safeCall(() => client.send(new GetBucketTaggingCommand({ Bucket: bucketName }))),
      ]);

      const encRule =
        encryption?.ServerSideEncryptionConfiguration?.Rules?.[0]
          ?.ApplyServerSideEncryptionByDefault;
      const pabCfg = pab?.PublicAccessBlockConfiguration;
      const policyDoc = policy?.Policy ? (JSON.parse(policy.Policy) as IamPolicyDocument) : null;

      return {
        bucketName,
        region,
        versioning:
          versioning?.Status === 'Enabled'
            ? 'Enabled'
            : versioning?.Status === 'Suspended'
              ? 'Suspended'
              : 'Disabled',
        encryption: encRule
          ? {
              algorithm: encRule.SSEAlgorithm ?? 'AES256',
              kmsKeyId: encRule.KMSMasterKeyID,
            }
          : null,
        publicAccessBlock: pabCfg
          ? {
              blockPublicAcls: Boolean(pabCfg.BlockPublicAcls),
              ignorePublicAcls: Boolean(pabCfg.IgnorePublicAcls),
              blockPublicPolicy: Boolean(pabCfg.BlockPublicPolicy),
              restrictPublicBuckets: Boolean(pabCfg.RestrictPublicBuckets),
            }
          : null,
        objectOwnership: ownership?.OwnershipControls?.Rules?.[0]?.ObjectOwnership ?? null,
        objectLockEnabled: objectLock?.ObjectLockConfiguration?.ObjectLockEnabled === 'Enabled',
        lifecycleRulesCount: lifecycle?.Rules?.length ?? 0,
        lifecycleRules: lifecycle?.Rules ?? [],
        corsRules: cors?.CORSRules ?? [],
        accessLogging: logging?.LoggingEnabled
          ? {
              targetBucket: logging.LoggingEnabled.TargetBucket,
              targetPrefix: logging.LoggingEnabled.TargetPrefix,
            }
          : null,
        websiteEnabled: Boolean(website),
        transferAcceleration: accelerate?.Status ?? null,
        hasPolicy: Boolean(policyDoc),
        policyDocument: policyDoc,
        hasReplication: Boolean(replication?.ReplicationConfiguration),
        tags: normalizeTags(tagging?.TagSet),
      };
    } catch (error) {
      throw classifyAwsError(error, `Inspect S3 bucket ${bucketName}`);
    }
  }

  public async mergeAndPutBucketPolicy(
    bucketName: string,
    incomingPolicy: IamPolicyDocument,
    sidPrefixToReplace?: string,
  ): Promise<PolicyMergeResult> {
    const region = await this.getBucketRegion(bucketName);
    const client = this.s3Factory(region);
    let existingDoc: IamPolicyDocument | null = null;

    const existing = await this.safeCall(() =>
      client.send(new GetBucketPolicyCommand({ Bucket: bucketName })),
    );
    if (existing?.Policy) {
      existingDoc = JSON.parse(existing.Policy) as IamPolicyDocument;
    }

    const result = mergePolicyDocuments(existingDoc, incomingPolicy, { sidPrefixToReplace });
    try {
      await client.send(
        new PutBucketPolicyCommand({
          Bucket: bucketName,
          Policy: JSON.stringify(result.merged),
        }),
      );
      return result;
    } catch (error) {
      throw classifyAwsError(error, `Update bucket policy for ${bucketName}`);
    }
  }

  public async updateBucketSettings(
    bucketName: string,
    updates: {
      versioning?: 'Enabled' | 'Suspended';
      encryption?: { algorithm: 'AES256' | 'aws:kms'; kmsKeyId?: string };
      blockPublicAccess?: boolean;
      tags?: Record<string, string>;
      corsRules?: CORSRule[] | null;
      lifecycleRules?: LifecycleRule[] | null;
      accessLogging?: { targetBucket: string; targetPrefix: string } | null;
      notifications?: NotificationConfiguration;
      website?: { indexDocument: string; errorDocument?: string } | null;
      transferAcceleration?: 'Enabled' | 'Suspended';
    },
  ): Promise<void> {
    const region = await this.getBucketRegion(bucketName);
    const client = this.s3Factory(region);

    try {
      if (updates.versioning) {
        await client.send(
          new PutBucketVersioningCommand({
            Bucket: bucketName,
            VersioningConfiguration: { Status: updates.versioning },
          }),
        );
      }

      if (updates.encryption) {
        await client.send(
          new PutBucketEncryptionCommand({
            Bucket: bucketName,
            ServerSideEncryptionConfiguration: {
              Rules: [
                {
                  ApplyServerSideEncryptionByDefault: {
                    SSEAlgorithm: updates.encryption.algorithm,
                    KMSMasterKeyID:
                      updates.encryption.algorithm === 'aws:kms'
                        ? updates.encryption.kmsKeyId
                        : undefined,
                  },
                  BucketKeyEnabled: updates.encryption.algorithm === 'aws:kms',
                },
              ],
            },
          }),
        );
      }

      if (updates.blockPublicAccess !== undefined) {
        await client.send(
          new PutPublicAccessBlockCommand({
            Bucket: bucketName,
            PublicAccessBlockConfiguration: {
              BlockPublicAcls: updates.blockPublicAccess,
              IgnorePublicAcls: updates.blockPublicAccess,
              BlockPublicPolicy: updates.blockPublicAccess,
              RestrictPublicBuckets: updates.blockPublicAccess,
            },
          }),
        );
      }

      if (updates.tags) {
        await client.send(
          new PutBucketTaggingCommand({
            Bucket: bucketName,
            Tagging: { TagSet: toAwsTags(updates.tags) },
          }),
        );
      }

      if (updates.corsRules !== undefined) {
        if (updates.corsRules === null || updates.corsRules.length === 0) {
          await client.send(new DeleteBucketCorsCommand({ Bucket: bucketName }));
        } else {
          await client.send(
            new PutBucketCorsCommand({
              Bucket: bucketName,
              CORSConfiguration: { CORSRules: updates.corsRules },
            }),
          );
        }
      }

      if (updates.lifecycleRules !== undefined) {
        if (updates.lifecycleRules === null || updates.lifecycleRules.length === 0) {
          await client.send(new DeleteBucketLifecycleCommand({ Bucket: bucketName }));
        } else {
          await client.send(
            new PutBucketLifecycleConfigurationCommand({
              Bucket: bucketName,
              LifecycleConfiguration: { Rules: updates.lifecycleRules },
            }),
          );
        }
      }

      if (updates.accessLogging !== undefined) {
        await client.send(
          new PutBucketLoggingCommand({
            Bucket: bucketName,
            BucketLoggingStatus: updates.accessLogging
              ? {
                  LoggingEnabled: {
                    TargetBucket: updates.accessLogging.targetBucket,
                    TargetPrefix: updates.accessLogging.targetPrefix,
                  },
                }
              : {},
          }),
        );
      }

      if (updates.notifications) {
        await client.send(
          new PutBucketNotificationConfigurationCommand({
            Bucket: bucketName,
            NotificationConfiguration: updates.notifications,
          }),
        );
      }

      if (updates.website !== undefined) {
        if (updates.website === null) {
          await client.send(new DeleteBucketWebsiteCommand({ Bucket: bucketName }));
        } else {
          await client.send(
            new PutBucketWebsiteCommand({
              Bucket: bucketName,
              WebsiteConfiguration: {
                IndexDocument: { Suffix: updates.website.indexDocument },
                ErrorDocument: updates.website.errorDocument
                  ? { Key: updates.website.errorDocument }
                  : undefined,
              },
            }),
          );
        }
      }

      if (updates.transferAcceleration) {
        await client.send(
          new PutBucketAccelerateConfigurationCommand({
            Bucket: bucketName,
            AccelerateConfiguration: { Status: updates.transferAcceleration },
          }),
        );
      }
    } catch (error) {
      throw classifyAwsError(error, `Update S3 bucket ${bucketName}`);
    }
  }

  public async inspectBucketContents(bucketName: string): Promise<S3BucketContentsSummary> {
    const region = await this.getBucketRegion(bucketName);
    const client = this.s3Factory(region);

    try {
      const [objs, vers, lock] = await Promise.all([
        client.send(new ListObjectsV2Command({ Bucket: bucketName, MaxKeys: 1000 })),
        client.send(new ListObjectVersionsCommand({ Bucket: bucketName, MaxKeys: 1000 })),
        this.safeCall(() =>
          client.send(new GetObjectLockConfigurationCommand({ Bucket: bucketName })),
        ),
      ]);

      return {
        objectCountSampled: objs.KeyCount ?? objs.Contents?.length ?? 0,
        versionCountSampled: vers.Versions?.length ?? 0,
        deleteMarkerCountSampled: vers.DeleteMarkers?.length ?? 0,
        isTruncated: Boolean(objs.IsTruncated || vers.IsTruncated),
        objectLockEnabled: lock?.ObjectLockConfiguration?.ObjectLockEnabled === 'Enabled',
      };
    } catch (error) {
      throw classifyAwsError(error, `Inspect contents of bucket ${bucketName}`);
    }
  }

  /**
   * Empties non-locked objects and versions ONLY when explicitly requested by user confirmation.
   * Never attempts BypassGovernanceRetention.
   */
  public async emptyNonLockedObjects(bucketName: string): Promise<{ deletedCount: number }> {
    const region = await this.getBucketRegion(bucketName);
    const client = this.s3Factory(region);

    const lock = await this.safeCall(() =>
      client.send(new GetObjectLockConfigurationCommand({ Bucket: bucketName })),
    );
    if (lock?.ObjectLockConfiguration?.ObjectLockEnabled === 'Enabled') {
      throw new AwsInfraError(
        `Bucket ${bucketName} has S3 Object Lock enabled. Automatic emptying is refused to protect retention and legal holds.`,
        'SAFETY_VIOLATION',
        {
          remediation:
            'Inspect individual object locks and wait for retention expiry before manual cleanup.',
        },
      );
    }

    let deletedCount = 0;
    let keyMarker: string | undefined;
    let versionIdMarker: string | undefined;

    try {
      do {
        const list = await client.send(
          new ListObjectVersionsCommand({
            Bucket: bucketName,
            KeyMarker: keyMarker,
            VersionIdMarker: versionIdMarker,
            MaxKeys: 1000,
          }),
        );

        const toDelete: Array<{ Key: string; VersionId?: string }> = [];
        for (const v of list.Versions ?? []) {
          if (v.Key) toDelete.push({ Key: v.Key, VersionId: v.VersionId });
        }
        for (const dm of list.DeleteMarkers ?? []) {
          if (dm.Key) toDelete.push({ Key: dm.Key, VersionId: dm.VersionId });
        }

        if (toDelete.length > 0) {
          const delRes = await client.send(
            new DeleteObjectsCommand({
              Bucket: bucketName,
              Delete: { Objects: toDelete, Quiet: false },
            }),
          );
          if (delRes.Errors && delRes.Errors.length > 0) {
            const firstErr = delRes.Errors[0]!;
            throw new AwsInfraError(
              `Failed deleting object ${firstErr.Key}: ${firstErr.Message}`,
              'AWS_API_ERROR',
            );
          }
          deletedCount += delRes.Deleted?.length ?? toDelete.length;
        }

        keyMarker = list.IsTruncated ? list.NextKeyMarker : undefined;
        versionIdMarker = list.IsTruncated ? list.NextVersionIdMarker : undefined;
      } while (keyMarker);

      return { deletedCount };
    } catch (error) {
      throw classifyAwsError(error, `Empty bucket ${bucketName}`);
    }
  }

  public async deleteBucket(bucketName: string): Promise<void> {
    const region = await this.getBucketRegion(bucketName);
    const client = this.s3Factory(region);
    const summary = await this.inspectBucketContents(bucketName);

    if (
      summary.objectCountSampled > 0 ||
      summary.versionCountSampled > 0 ||
      summary.deleteMarkerCountSampled > 0
    ) {
      throw new AwsInfraError(
        `Bucket ${bucketName} is not empty (${summary.objectCountSampled} objects, ${summary.versionCountSampled} versions, ${summary.deleteMarkerCountSampled} delete markers).`,
        'SAFETY_VIOLATION',
        {
          remediation:
            'Confirm explicit emptying of non-locked objects before deleting the bucket.',
        },
      );
    }

    try {
      await client.send(new DeleteBucketCommand({ Bucket: bucketName }));
    } catch (error) {
      throw classifyAwsError(error, `Delete S3 bucket ${bucketName}`);
    }
  }
}
