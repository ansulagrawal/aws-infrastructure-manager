import { ValidationError } from '../utils/errors.js';
import { S3_PERMISSION_PRESETS, type S3PermissionPreset } from './permission-presets.js';

export const MANAGED_SID_PREFIX = 'AwsInfraMgr_';

export interface IamStatement {
  Sid?: string;
  Effect: 'Allow' | 'Deny';
  Principal?: string | Record<string, string | string[]>;
  Action: string | string[];
  Resource: string | string[];
  Condition?: Record<string, unknown>;
}

export interface IamPolicyDocument {
  Version: '2012-10-17';
  Statement: IamStatement[];
}

export interface GenerateS3PolicyOptions {
  bucketName: string;
  preset: S3PermissionPreset;
  customBucketActions?: string[];
  customObjectActions?: string[];
  objectPrefix?: string;
  policyKind: 'identity-based' | 'bucket-policy';
  principalType?: 'role' | 'user' | 'group';
  principalArn?: string;
  statementIdSuffix?: string;
  requireTls?: boolean;
}

export function buildS3ResourceArns(
  bucketName: string,
  objectPrefix?: string,
): {
  bucketArn: string;
  objectArn: string;
} {
  const cleanPrefix = objectPrefix ? objectPrefix.replace(/^\/+/, '') : '*';
  const normalizedObjectSuffix =
    cleanPrefix === '*' ? '*' : cleanPrefix.endsWith('*') ? cleanPrefix : `${cleanPrefix}*`;
  return {
    bucketArn: `arn:aws:s3:::${bucketName}`,
    objectArn: `arn:aws:s3:::${bucketName}/${normalizedObjectSuffix}`,
  };
}

export function generateS3PolicyDocument(options: GenerateS3PolicyOptions): IamPolicyDocument {
  if (options.policyKind === 'bucket-policy' && options.principalType === 'group') {
    throw new ValidationError(
      'IAM groups cannot be referenced as bucket policy principals. Use an identity-based policy for IAM groups.',
    );
  }

  if (options.policyKind === 'bucket-policy' && !options.principalArn) {
    throw new ValidationError('principalArn is required when generating an S3 bucket policy.');
  }

  const actions =
    options.preset === 'custom'
      ? {
          bucketActions: options.customBucketActions ?? [],
          objectActions: options.customObjectActions ?? [],
        }
      : S3_PERMISSION_PRESETS[options.preset];

  if (actions.bucketActions.length === 0 && actions.objectActions.length === 0) {
    throw new ValidationError(
      'At least one bucket-level or object-level S3 action must be selected.',
    );
  }

  const { bucketArn, objectArn } = buildS3ResourceArns(options.bucketName, options.objectPrefix);
  const suffix = (options.statementIdSuffix ?? options.bucketName).replace(/[^a-zA-Z0-9]/g, '');
  const statements: IamStatement[] = [];

  if (actions.bucketActions.length > 0) {
    const stmt: IamStatement = {
      Sid: `${MANAGED_SID_PREFIX}S3Bucket_${suffix}`,
      Effect: 'Allow',
      Action: actions.bucketActions,
      Resource: bucketArn,
    };
    if (options.policyKind === 'bucket-policy' && options.principalArn) {
      stmt.Principal = { AWS: options.principalArn };
    }
    statements.push(stmt);
  }

  if (actions.objectActions.length > 0) {
    const stmt: IamStatement = {
      Sid: `${MANAGED_SID_PREFIX}S3Object_${suffix}`,
      Effect: 'Allow',
      Action: actions.objectActions,
      Resource: objectArn,
    };
    if (options.policyKind === 'bucket-policy' && options.principalArn) {
      stmt.Principal = { AWS: options.principalArn };
    }
    statements.push(stmt);
  }

  if (options.policyKind === 'bucket-policy' && options.requireTls) {
    statements.push({
      Sid: `${MANAGED_SID_PREFIX}DenyInsecureTransport_${suffix}`,
      Effect: 'Deny',
      Principal: '*',
      Action: 's3:*',
      Resource: [bucketArn, `${bucketArn}/*`],
      Condition: {
        Bool: {
          'aws:SecureTransport': 'false',
        },
      },
    });
  }

  return {
    Version: '2012-10-17',
    Statement: statements,
  };
}

export function generateLeastPrivilegeSecretsPolicy(
  secretArns: string[],
  kmsKeyArn?: string,
): IamPolicyDocument {
  const statements: IamStatement[] = [
    {
      Sid: `${MANAGED_SID_PREFIX}ReadSecrets`,
      Effect: 'Allow',
      Action: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
      Resource: secretArns,
    },
  ];
  if (kmsKeyArn) {
    statements.push({
      Sid: `${MANAGED_SID_PREFIX}DecryptSecretsKms`,
      Effect: 'Allow',
      Action: ['kms:Decrypt'],
      Resource: kmsKeyArn,
    });
  }
  return {
    Version: '2012-10-17',
    Statement: statements,
  };
}
