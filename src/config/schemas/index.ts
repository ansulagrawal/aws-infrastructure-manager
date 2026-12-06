import { z } from 'zod';
import {
  awsAccountIdSchema,
  awsRegionSchema,
  cidrBlockSchema,
  domainNameSchema,
  environmentSchema,
  resourceNameSchema,
  s3BucketNameSchema,
  tagRecordSchema,
} from '../../utils/validation.js';

export const settingsSchema = z.object({
  defaultRegion: awsRegionSchema.default('us-east-1'),
  defaultProfile: z.string().optional(),
  defaultEnvironment: environmentSchema.default('development'),
  confirmAccountBeforeDestructive: z.boolean().default(true),
  showCostEstimates: z.boolean().default(true),
  preferCloudFormationForStacks: z.boolean().default(true),
  logLevel: z.enum(['fatal', 'error', 'warn', 'info', 'debug']).default('info'),
  consoleLogging: z.boolean().default(true),
  pollingIntervalMs: z.number().int().min(1000).max(60000).default(5000),
  pollingTimeoutMs: z.number().int().min(30000).max(3600000).default(900000),
  blueGreenDefaults: z
    .object({
      preferredAlbName: z.string().default('shared-app-lb'),
      bluePort: z.number().int().min(1).max(65535).default(5001),
      greenPort: z.number().int().min(1).max(65535).default(5002),
      containerPort: z.number().int().min(1).max(65535).default(80),
      healthCheckPath: z.string().default('/health'),
    })
    .default({}),
  reactFrontendDefaults: z
    .object({
      region: awsRegionSchema.default('ap-south-1'),
      spaRoutingFallback: z.boolean().default(true),
      certificateMode: z.enum(['none', 'existing-us-east-1', 'request-us-east-1']).default('none'),
    })
    .default({}),
  organization: z
    .object({
      companyName: z.string().optional(),
      companySlug: z.string().optional(),
      githubOrg: z.string().optional(),
      baseDomain: z.string().optional(),
      sharedAlbName: z.string().optional(),
    })
    .optional(),
});

export type AppSettings = z.infer<typeof settingsSchema>;

export const defaultsConfigSchema = z.object({
  tags: tagRecordSchema.default({ ManagedBy: 'aws-infrastructure-manager' }),
  vpcCidr: cidrBlockSchema.default('10.0.0.0/16'),
  s3: z
    .object({
      versioning: z.boolean().default(true),
      encryption: z.enum(['AES256', 'aws:kms']).default('AES256'),
      blockPublicAccess: z.boolean().default(true),
    })
    .default({}),
  rds: z
    .object({
      publiclyAccessible: z.boolean().default(false),
      storageEncrypted: z.boolean().default(true),
      backupRetentionPeriod: z.number().int().min(1).max(35).default(7),
      deletionProtection: z.boolean().default(true),
    })
    .default({}),
  ecs: z
    .object({
      cpu: z.number().int().default(512),
      memory: z.number().int().default(1024),
      desiredCount: z.number().int().min(1).default(2),
      logRetentionDays: z.number().int().default(30),
    })
    .default({}),
});

export type DefaultsConfig = z.infer<typeof defaultsConfigSchema>;

export const managedResourceRefSchema = z.object({
  id: z.string().min(1),
  arn: z.string().optional(),
  type: z.enum([
    'vpc',
    'subnet',
    'igw',
    'nat',
    'route-table',
    'security-group',
    's3',
    'ec2',
    'rds',
    'secrets-manager',
    'ecr',
    'ecs-cluster',
    'ecs-task-definition',
    'ecs-service',
    'alb',
    'target-group',
    'listener',
    'listener-rule',
    'route53-zone',
    'route53-record',
    'acm-certificate',
    'iam-role',
    'iam-policy',
    'cloudformation-stack',
  ]),
  name: z.string().optional(),
  ownership: z.enum(['application-managed', 'cloudformation-managed', 'reused-external']),
  stackName: z.string().optional(),
  shared: z.boolean().default(false),
  region: awsRegionSchema,
  metadata: z.record(z.unknown()).optional(),
});

export type ManagedResourceRef = z.infer<typeof managedResourceRefSchema>;

export const deploymentManifestSchema = z.object({
  version: z.literal('1.0').default('1.0'),
  deploymentId: z.string().min(1),
  applicationName: resourceNameSchema,
  environment: environmentSchema,
  accountId: awsAccountIdSchema,
  region: awsRegionSchema,
  orchestrationMode: z.enum(['cloudformation', 'direct-sdk', 'hybrid']),
  stackName: z.string().optional(),
  blueprintName: z.string().optional(),
  status: z.enum(['planned', 'deploying', 'deployed', 'updating', 'failed', 'deleting', 'deleted']),
  createdAt: z.string(),
  updatedAt: z.string(),
  resources: z.array(managedResourceRefSchema).default([]),
  endpoints: z
    .object({
      albDnsName: z.string().optional(),
      domainUrl: z.string().optional(),
      rdsEndpoint: z.string().optional(),
      ecrRepositoryUri: z.string().optional(),
      s3BucketName: z.string().optional(),
    })
    .default({}),
  tags: tagRecordSchema.default({}),
});

export type DeploymentManifest = z.infer<typeof deploymentManifestSchema>;

export const sharedResourceEntrySchema = z.object({
  resourceId: z.string().min(1),
  arn: z.string().optional(),
  type: managedResourceRefSchema.shape.type,
  name: z.string().optional(),
  accountId: awsAccountIdSchema,
  region: awsRegionSchema,
  dependents: z.array(z.string()).default([]),
  registeredAt: z.string(),
});

export type SharedResourceEntry = z.infer<typeof sharedResourceEntrySchema>;

export const applicationBlueprintSchema = z.object({
  application: z.object({
    name: resourceNameSchema,
    environment: environmentSchema,
    region: awsRegionSchema,
    description: z.string().max(500).optional(),
    tags: tagRecordSchema.optional(),
  }),
  network: z.object({
    useExistingVpc: z.boolean().default(false),
    vpcId: z.string().optional(),
    vpcCidr: cidrBlockSchema.optional(),
    preset: z.enum(['simple', 'cost-optimized', 'highly-available']).default('simple'),
    publicSubnetIds: z.array(z.string()).optional(),
    privateAppSubnetIds: z.array(z.string()).optional(),
    privateDbSubnetIds: z.array(z.string()).optional(),
    alb: z
      .object({
        enabled: z.boolean().default(true),
        useExisting: z.boolean().default(false),
        existingAlbArn: z.string().optional(),
        type: z.literal('application').default('application'),
        scheme: z.enum(['internet-facing', 'internal']).default('internet-facing'),
        listeners: z
          .array(
            z.object({
              port: z.number().int().min(1).max(65535),
              protocol: z.enum(['HTTP', 'HTTPS']),
              action: z.enum(['forward', 'redirect-https', 'fixed-response']).default('forward'),
              certificate: z.string().optional(),
            }),
          )
          .default([{ port: 80, protocol: 'HTTP', action: 'forward' }]),
        domain: z
          .object({
            enabled: z.boolean().default(false),
            hostname: domainNameSchema.optional(),
            hostedZoneId: z.string().optional(),
            externalDnsProvider: z.boolean().default(false),
          })
          .optional(),
      })
      .optional(),
  }),
  compute: z.object({
    type: z.enum(['ecs-fargate', 'ec2']),
    useExistingCluster: z.boolean().default(false),
    clusterName: z.string().optional(),
    image: z
      .object({
        repository: z.string().min(1),
        tag: z.string().default('latest'),
        useExistingEcr: z.boolean().default(false),
        externalImageUri: z.string().optional(),
      })
      .optional(),
    cpu: z.number().int().default(512),
    memory: z.number().int().default(1024),
    desiredCount: z.number().int().min(1).default(2),
    containerPort: z.number().int().min(1).max(65535).default(3000),
    healthCheckPath: z.string().default('/health'),
    environmentVariables: z.record(z.string()).default({}),
    secretReferences: z.record(z.string()).default({}),
    autoscaling: z
      .object({
        enabled: z.boolean().default(false),
        minCapacity: z.number().int().min(1).default(1),
        maxCapacity: z.number().int().min(1).default(4),
        cpuTargetPercent: z.number().min(10).max(95).default(70),
      })
      .optional(),
    ec2: z
      .object({
        instanceType: z.string().default('t3.micro'),
        amiId: z.string().optional(),
        osFamily: z
          .enum(['amazon-linux-2023', 'ubuntu', 'windows', 'custom'])
          .default('amazon-linux-2023'),
        keyName: z.string().optional(),
        rootVolumeSizeGb: z.number().int().min(8).default(20),
        useSsmSessionManager: z.boolean().default(true),
      })
      .optional(),
  }),
  database: z
    .object({
      enabled: z.boolean().default(false),
      useExisting: z.boolean().default(false),
      existingIdentifier: z.string().optional(),
      engine: z
        .enum(['postgres', 'mysql', 'mariadb', 'aurora-postgresql', 'aurora-mysql'])
        .default('postgres'),
      engineVersion: z.string().optional(),
      instanceClass: z.string().default('db.t4g.micro'),
      allocatedStorageGb: z.number().int().min(20).default(20),
      databaseName: z.string().default('appdb'),
      masterUsername: z.string().default('appadmin'),
      publiclyAccessible: z.boolean().default(false),
      multiAz: z.boolean().default(false),
      encryption: z.boolean().default(true),
      backupRetention: z.number().int().min(1).max(35).default(7),
      deletionProtection: z.boolean().default(true),
      useSecretsManager: z.boolean().default(true),
    })
    .optional(),
  storage: z
    .object({
      enabled: z.boolean().default(false),
      useExisting: z.boolean().default(false),
      bucketName: s3BucketNameSchema.optional(),
      versioning: z.boolean().default(true),
      encryption: z.enum(['AES256', 'aws:kms']).default('AES256'),
      kmsKeyId: z.string().optional(),
    })
    .optional(),
  security: z
    .object({
      publicAccess: z.boolean().default(false),
      useSecretsManager: z.boolean().default(true),
      allowedPublicCidrs: z.array(cidrBlockSchema).optional(),
    })
    .default({}),
  deployment: z
    .object({
      automaticRollback: z.boolean().default(true),
      orchestration: z.enum(['cloudformation', 'hybrid']).default('cloudformation'),
    })
    .default({}),
});

export type ApplicationBlueprint = z.infer<typeof applicationBlueprintSchema>;

export const operationRecordSchema = z.object({
  id: z.string().min(1),
  timestamp: z.string(),
  accountId: z.string(),
  identityArn: z.string(),
  region: z.string(),
  resourceType: z.string(),
  resourceId: z.string(),
  operation: z.string(),
  status: z.enum(['started', 'succeeded', 'failed', 'cancelled', 'rolled-back']),
  changesSummary: z.unknown().optional(),
  errorDetails: z.string().optional(),
});

export type OperationRecord = z.infer<typeof operationRecordSchema>;
