export type S3PermissionPreset =
  | 'read-only'
  | 'read-write'
  | 'full-object-access'
  | 'bucket-administration'
  | 'custom';

export interface S3ActionSet {
  bucketActions: string[];
  objectActions: string[];
  description: string;
}

export const S3_PERMISSION_PRESETS: Record<Exclude<S3PermissionPreset, 'custom'>, S3ActionSet> = {
  'read-only': {
    description: 'List bucket contents and read objects',
    bucketActions: ['s3:ListBucket', 's3:GetBucketLocation'],
    objectActions: ['s3:GetObject', 's3:GetObjectVersion'],
  },
  'read-write': {
    description: 'List bucket, read, upload, and overwrite objects (no object deletion)',
    bucketActions: ['s3:ListBucket', 's3:GetBucketLocation'],
    objectActions: [
      's3:GetObject',
      's3:GetObjectVersion',
      's3:PutObject',
      's3:AbortMultipartUpload',
    ],
  },
  'full-object-access': {
    description: 'List bucket and full object lifecycle including delete',
    bucketActions: ['s3:ListBucket', 's3:ListBucketVersions', 's3:GetBucketLocation'],
    objectActions: [
      's3:GetObject',
      's3:GetObjectVersion',
      's3:PutObject',
      's3:DeleteObject',
      's3:DeleteObjectVersion',
      's3:AbortMultipartUpload',
    ],
  },
  'bucket-administration': {
    description:
      'Manage bucket configuration, policies, encryption, and objects (no Account-level wildcard)',
    bucketActions: [
      's3:ListBucket',
      's3:ListBucketVersions',
      's3:GetBucketLocation',
      's3:GetBucketVersioning',
      's3:PutBucketVersioning',
      's3:GetEncryptionConfiguration',
      's3:PutEncryptionConfiguration',
      's3:GetLifecycleConfiguration',
      's3:PutLifecycleConfiguration',
      's3:GetBucketCORS',
      's3:PutBucketCORS',
      's3:GetBucketPolicy',
      's3:PutBucketPolicy',
      's3:GetBucketPublicAccessBlock',
      's3:PutBucketPublicAccessBlock',
    ],
    objectActions: [
      's3:GetObject',
      's3:GetObjectVersion',
      's3:PutObject',
      's3:DeleteObject',
      's3:DeleteObjectVersion',
    ],
  },
};

export const APPROVED_EC2_MANAGED_POLICIES = [
  {
    name: 'AmazonSSMManagedInstanceCore',
    arn: 'arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore',
    description: 'Recommended for SSM Session Manager without opening SSH/RDP ports',
  },
  {
    name: 'CloudWatchAgentServerPolicy',
    arn: 'arn:aws:iam::aws:policy/CloudWatchAgentServerPolicy',
    description: 'Publish metrics and logs to CloudWatch',
  },
  {
    name: 'AmazonEC2ContainerRegistryReadOnly',
    arn: 'arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly',
    description: 'Pull container images from Amazon ECR',
  },
];

export const ECS_TASK_EXECUTION_MANAGED_POLICY =
  'arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy';
