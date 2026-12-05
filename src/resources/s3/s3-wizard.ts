import { join } from 'node:path';
import * as p from '@clack/prompts';
import chalk from 'chalk';
import ora from 'ora';
import type { AppContext } from '../../cli/app.js';
import { showInfo, showKeyValue, showSuccess, showTable, showWarning } from '../../cli/display.js';
import { promptConfirm, promptMultiSelect, promptSelect, promptText } from '../../cli/prompts.js';
import { IamDiscovery } from '../../permissions/iam-discovery.js';
import {
  S3_PERMISSION_PRESETS,
  type S3PermissionPreset,
} from '../../permissions/permission-presets.js';
import {
  generateS3PolicyDocument,
  MANAGED_SID_PREFIX,
} from '../../permissions/policy-generator.js';
import { renderYamlDiff } from '../../utils/diff.js';
import { formatDate } from '../../utils/format.js';
import { awsRegionSchema, s3BucketNameSchema } from '../../utils/validation.js';
import { IamManager } from '../iam/iam-manager.js';
import { type S3CreateConfig, S3Manager } from './s3-manager.js';

export async function runS3Wizard(ctx: AppContext): Promise<void> {
  const s3Mgr = new S3Manager((region) => ctx.clients.s3(region));

  while (true) {
    const action = await promptSelect({
      message: 'Amazon S3 Management:',
      options: [
        { value: 'discover', label: 'Discover & List Buckets' },
        { value: 'create', label: 'Create S3 Bucket' },
        { value: 'inspect', label: 'Inspect Bucket Configuration' },
        { value: 'permissions', label: 'Manage Bucket & IAM Permissions' },
        { value: 'update', label: 'Update Bucket Configuration' },
        { value: 'export-import', label: 'Export / Import Bucket Config' },
        { value: 'delete', label: 'Delete S3 Bucket' },
        { value: 'back', label: 'Back' },
      ],
    });

    if (action === 'back') return;

    if (action === 'discover') {
      const filterRegion = await promptConfirm('Filter by active region only?', false);
      const activeRegion = ctx.session.requireActive().region;
      const spinner = ora('Discovering S3 buckets...').start();
      const buckets = await s3Mgr.listBuckets(filterRegion ? activeRegion : undefined);
      spinner.stop();
      showTable(
        'S3 Buckets',
        ['Bucket Name', 'Region', 'Created'],
        buckets.map((b) => [b.name, b.region ?? 'unknown', formatDate(b.creationDate)]),
      );
      continue;
    }

    if (action === 'create') {
      await createS3BucketFlow(ctx, s3Mgr);
      continue;
    }

    if (action === 'inspect') {
      const bucketName = await selectExistingBucket(s3Mgr);
      const spinner = ora(`Inspecting ${bucketName}...`).start();
      const info = await s3Mgr.inspectBucket(bucketName);
      spinner.stop();

      showKeyValue(`S3 Bucket: ${info.bucketName}`, [
        ['Region', info.region],
        ['Versioning', info.versioning],
        [
          'Encryption',
          info.encryption
            ? `${info.encryption.algorithm}${info.encryption.kmsKeyId ? ` (${info.encryption.kmsKeyId})` : ''}`
            : 'None',
        ],
        [
          'Public Access Block',
          info.publicAccessBlock
            ? `ACLs:${info.publicAccessBlock.blockPublicAcls} Policy:${info.publicAccessBlock.blockPublicPolicy}`
            : 'Not configured',
        ],
        ['Object Ownership', info.objectOwnership ?? 'Default'],
        ['Object Lock', info.objectLockEnabled],
        ['Lifecycle Rules', info.lifecycleRulesCount],
        ['CORS Rules', info.corsRules.length],
        [
          'Access Logging',
          info.accessLogging
            ? `${info.accessLogging.targetBucket}/${info.accessLogging.targetPrefix}`
            : 'Disabled',
        ],
        ['Website Hosting', info.websiteEnabled],
        ['Transfer Acceleration', info.transferAcceleration ?? 'Disabled'],
        [
          'Bucket Policy',
          info.hasPolicy ? `${info.policyDocument?.Statement.length ?? 0} statement(s)` : 'None',
        ],
        ['Replication', info.hasReplication],
        [
          'Tags',
          Object.entries(info.tags)
            .map(([k, v]) => `${k}=${v}`)
            .join(', ') || 'None',
        ],
      ]);
      continue;
    }

    if (action === 'permissions') {
      await manageS3PermissionsFlow(ctx, s3Mgr);
      continue;
    }

    if (action === 'update') {
      await updateS3BucketFlow(ctx, s3Mgr);
      continue;
    }

    if (action === 'export-import') {
      await exportImportS3Flow(ctx, s3Mgr);
      continue;
    }

    if (action === 'delete') {
      await deleteS3BucketFlow(ctx, s3Mgr);
    }
  }
}

async function selectExistingBucket(s3Mgr: S3Manager): Promise<string> {
  const spinner = ora('Loading S3 buckets...').start();
  const buckets = await s3Mgr.listBuckets();
  spinner.stop();
  if (buckets.length === 0) {
    return promptText({
      message: 'Enter S3 bucket name:',
      validate: (v) => {
        const res = s3BucketNameSchema.safeParse(v.trim());
        return res.success ? undefined : res.error.issues[0]?.message;
      },
    });
  }
  return promptSelect({
    message: 'Select S3 bucket:',
    options: buckets.map((b) => ({
      value: b.name,
      label: b.name,
      hint: b.region ?? 'unknown region',
    })),
  });
}

async function createS3BucketFlow(ctx: AppContext, s3Mgr: S3Manager): Promise<void> {
  const active = ctx.session.requireActive();
  const defaults = ctx.configManager.loadDefaults();

  p.note(
    [
      'S3 bucket names must be globally unique across ALL AWS accounts.',
      'Buckets are stored in the specific AWS region you choose for latency, compliance, and cost control.',
    ].join('\n'),
    'S3 Global Naming & Regional Placement',
  );

  const bucketName = await promptText({
    message: 'Bucket name:',
    validate: (v) => {
      const res = s3BucketNameSchema.safeParse(v.trim());
      return res.success ? undefined : res.error.issues[0]?.message;
    },
  });

  const region = await promptText({
    message: 'AWS region:',
    defaultValue: active.region,
    validate: (v) => {
      const res = awsRegionSchema.safeParse(v.trim());
      return res.success ? undefined : res.error.issues[0]?.message;
    },
  });

  const environment = await promptSelect({
    message: 'Environment:',
    options: [
      { value: 'development', label: 'development' },
      { value: 'staging', label: 'staging' },
      { value: 'production', label: 'production' },
      { value: 'sandbox', label: 'sandbox' },
    ],
    initialValue: 'production',
  });

  const description = await promptText({ message: 'Description (optional):', defaultValue: '' });
  const versioning = await promptConfirm(
    'Enable Versioning (recommended)?',
    defaults.s3.versioning,
  );
  const encryption = await promptSelect<'AES256' | 'aws:kms'>({
    message: 'Server-side encryption:',
    options: [
      { value: 'AES256', label: 'SSE-S3 (AES256, managed by AWS)' },
      { value: 'aws:kms', label: 'SSE-KMS (existing KMS key)' },
    ],
    initialValue: defaults.s3.encryption,
  });

  let kmsKeyId: string | undefined;
  if (encryption === 'aws:kms') {
    kmsKeyId = await promptText({
      message: 'Existing KMS Key ID or ARN (leave blank for default aws/s3 key):',
      defaultValue: '',
    });
    if (!kmsKeyId) kmsKeyId = undefined;
  }

  const blockPublicAccess = await promptConfirm(
    'Block all public access (recommended secure default)?',
    defaults.s3.blockPublicAccess,
  );
  if (!blockPublicAccess) {
    showWarning('Disabling Block Public Access increases risk of accidental data exposure.');
  }

  const objectOwnership = await promptSelect<
    'BucketOwnerEnforced' | 'BucketOwnerPreferred' | 'ObjectWriter'
  >({
    message: 'Object ownership:',
    options: [
      {
        value: 'BucketOwnerEnforced',
        label: 'Bucket owner enforced (ACLs disabled — recommended)',
      },
      { value: 'BucketOwnerPreferred', label: 'Bucket owner preferred' },
      { value: 'ObjectWriter', label: 'Object writer' },
    ],
    initialValue: 'BucketOwnerEnforced',
  });

  const objectLockEnabled = await promptConfirm(
    'Enable S3 Object Lock (cannot be disabled after creation; forces versioning)?',
    false,
  );

  const addLifecycle = await promptConfirm(
    'Add a standard lifecycle rule (expire noncurrent versions after 90 days)?',
    false,
  );
  const lifecycleRules = addLifecycle
    ? [
        {
          ID: 'expire-old-versions',
          Status: 'Enabled' as const,
          Filter: { Prefix: '' },
          NoncurrentVersionExpiration: { NoncurrentDays: 90 },
        },
      ]
    : undefined;

  const addCors = await promptConfirm('Configure CORS rule?', false);
  let corsRules: S3CreateConfig['corsRules'];
  if (addCors) {
    const origins = await promptText({
      message: 'Allowed origins (comma-separated, avoid * in production):',
      defaultValue: 'https://example.com',
    });
    corsRules = [
      {
        AllowedHeaders: ['*'],
        AllowedMethods: ['GET', 'PUT', 'POST', 'HEAD'],
        AllowedOrigins: origins
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean),
        MaxAgeSeconds: 3600,
      },
    ];
  }

  const addLogging = await promptConfirm('Enable Server Access Logging to a target bucket?', false);
  let accessLogging: S3CreateConfig['accessLogging'];
  if (addLogging) {
    const targetBucket = await promptText({
      message: 'Logging target bucket name:',
      validate: (v) => (v.trim().length >= 3 ? undefined : 'Target bucket name required'),
    });
    const targetPrefix = await promptText({
      message: 'Logging prefix:',
      defaultValue: `s3-access-logs/${bucketName}/`,
    });
    accessLogging = { targetBucket, targetPrefix };
  }

  const config: S3CreateConfig = {
    bucketName,
    region,
    environment,
    description: description || undefined,
    versioning: versioning || objectLockEnabled,
    encryption,
    kmsKeyId,
    blockPublicAccess,
    objectOwnership,
    objectLockEnabled,
    lifecycleRules,
    corsRules,
    accessLogging,
  };

  showKeyValue('Planned S3 Bucket Creation', [
    ['Account ID', active.accountId],
    ['Bucket Name', config.bucketName],
    ['Region', config.region],
    ['Versioning', config.versioning],
    ['Encryption', config.encryption],
    ['Block Public Access', config.blockPublicAccess],
    ['Object Ownership', config.objectOwnership],
    ['Object Lock', Boolean(config.objectLockEnabled)],
  ]);

  const confirmed = await promptConfirm(`Create S3 bucket "${bucketName}" in ${region}?`, true);
  if (!confirmed) return;

  await ctx.executor.execute({
    operation: 'CreateS3Bucket',
    resourceType: 's3',
    resourceId: bucketName,
    changesSummary: config,
    fn: () => s3Mgr.createBucket(config),
  });

  showSuccess(`Bucket s3://${bucketName} created and verified in ${region}.`);
}

async function manageS3PermissionsFlow(ctx: AppContext, s3Mgr: S3Manager): Promise<void> {
  const bucketName = await selectExistingBucket(s3Mgr);
  const iamDisc = new IamDiscovery(ctx.clients.iam());
  const iamMgr = new IamManager(ctx.clients.iam());

  const spinner = ora('Discovering IAM roles, users, and groups...').start();
  const principals = await iamDisc.listAllPrincipals();
  spinner.stop();

  if (principals.length === 0) {
    showWarning('No IAM roles, users, or groups discovered in this account.');
    return;
  }

  const principalKey = await promptSelect({
    message: 'Select IAM principal to grant access:',
    options: principals.map((pr) => ({
      value: `${pr.kind}:${pr.name}:${pr.arn}`,
      label: `[${pr.kind.toUpperCase()}] ${pr.name}`,
      hint: pr.arn,
    })),
  });

  const [kind, name, ...arnParts] = principalKey.split(':');
  const principalType = kind as 'role' | 'user' | 'group';
  const principalName = name!;
  const principalArn = arnParts.join(':');

  const preset = await promptSelect<S3PermissionPreset>({
    message: 'Select S3 permission preset:',
    options: [
      {
        value: 'read-only',
        label: 'Read Only',
        hint: S3_PERMISSION_PRESETS['read-only'].description,
      },
      {
        value: 'read-write',
        label: 'Read and Write',
        hint: S3_PERMISSION_PRESETS['read-write'].description,
      },
      {
        value: 'full-object-access',
        label: 'Full Object Access',
        hint: S3_PERMISSION_PRESETS['full-object-access'].description,
      },
      {
        value: 'bucket-administration',
        label: 'Bucket Administration',
        hint: S3_PERMISSION_PRESETS['bucket-administration'].description,
      },
      { value: 'custom', label: 'Custom', hint: 'Select specific bucket and object actions' },
    ],
  });

  let customBucketActions: string[] | undefined;
  let customObjectActions: string[] | undefined;
  if (preset === 'custom') {
    customBucketActions = await promptMultiSelect({
      message: 'Select bucket-level actions:',
      options: [
        { value: 's3:ListBucket', label: 's3:ListBucket' },
        { value: 's3:ListBucketVersions', label: 's3:ListBucketVersions' },
        { value: 's3:GetBucketLocation', label: 's3:GetBucketLocation' },
      ],
      required: false,
    });
    customObjectActions = await promptMultiSelect({
      message: 'Select object-level actions:',
      options: [
        { value: 's3:GetObject', label: 's3:GetObject' },
        { value: 's3:GetObjectVersion', label: 's3:GetObjectVersion' },
        { value: 's3:PutObject', label: 's3:PutObject' },
        { value: 's3:DeleteObject', label: 's3:DeleteObject' },
      ],
      required: false,
    });
  }

  let policyKind: 'identity-based' | 'bucket-policy';
  if (principalType === 'group') {
    showInfo(
      'IAM groups cannot be bucket policy principals; using an identity-based inline policy.',
    );
    policyKind = 'identity-based';
  } else {
    policyKind = await promptSelect<'identity-based' | 'bucket-policy'>({
      message: 'Policy attachment method:',
      options: [
        {
          value: 'identity-based',
          label: `Identity-based policy on ${principalType} ${principalName}`,
        },
        { value: 'bucket-policy', label: `S3 Bucket Policy on ${bucketName} (merged safely)` },
      ],
    });
  }

  const objectPrefix = await promptText({
    message: 'Object key prefix scope (use * for all objects):',
    defaultValue: '*',
  });

  const requireTls =
    policyKind === 'bucket-policy'
      ? await promptConfirm('Enforce TLS (Deny non-HTTPS requests) in bucket policy?', true)
      : false;

  const doc = generateS3PolicyDocument({
    bucketName,
    preset,
    customBucketActions,
    customObjectActions,
    objectPrefix,
    policyKind,
    principalType,
    principalArn,
    statementIdSuffix: `${bucketName}${principalName}`,
    requireTls,
  });

  p.note(
    JSON.stringify(doc, null, 2),
    'Generated Managed Policy Statements (Preserving Unrelated Statements)',
  );

  const confirm = await promptConfirm('Merge and apply these permissions?', false);
  if (!confirm) return;

  if (policyKind === 'bucket-policy') {
    const mergeRes = await ctx.executor.execute({
      operation: 'MergeS3BucketPolicy',
      resourceType: 's3',
      resourceId: bucketName,
      changesSummary: doc,
      fn: () => s3Mgr.mergeAndPutBucketPolicy(bucketName, doc, `${MANAGED_SID_PREFIX}S3`),
    });
    showSuccess(
      `Bucket policy updated: ${mergeRes.addedManagedCount} added, ${mergeRes.preservedStatementsCount} unrelated statement(s) preserved.`,
    );
  } else {
    const policyName = `${MANAGED_SID_PREFIX}S3_${bucketName}`;
    const mergeRes = await ctx.executor.execute({
      operation: 'MergeIamInlineS3Policy',
      resourceType: `iam-${principalType}`,
      resourceId: principalName,
      changesSummary: doc,
      fn: () =>
        iamMgr.mergeAndPutInlinePolicy({
          principalKind: principalType,
          principalName,
          policyName,
          incomingPolicy: doc,
        }),
    });
    showSuccess(
      `Identity policy "${policyName}" updated on ${principalType} ${principalName} (${mergeRes.preservedStatementsCount} preserved).`,
    );
  }
}

async function updateS3BucketFlow(ctx: AppContext, s3Mgr: S3Manager): Promise<void> {
  const bucketName = await selectExistingBucket(s3Mgr);
  const spinner = ora(`Fetching current configuration for ${bucketName}...`).start();
  const current = await s3Mgr.inspectBucket(bucketName);
  spinner.stop();

  const updateSection = await promptSelect({
    message: `Select S3 setting to update on ${bucketName}:`,
    options: [
      {
        value: 'core',
        label: 'Versioning, Encryption, Public Access Block & Transfer Acceleration',
      },
      { value: 'cors', label: 'CORS Rules' },
      { value: 'lifecycle', label: 'Lifecycle Rules' },
      { value: 'logging', label: 'Server Access Logging' },
      { value: 'website', label: 'Static Website Hosting' },
      { value: 'tags', label: 'Bucket Tags' },
      { value: 'back', label: 'Cancel' },
    ],
  });

  if (updateSection === 'back') return;

  if (updateSection === 'core') {
    const versioning = await promptSelect<'Enabled' | 'Suspended'>({
      message: 'Versioning:',
      options: [
        { value: 'Enabled', label: 'Enabled' },
        { value: 'Suspended', label: 'Suspended' },
      ],
      initialValue: current.versioning === 'Enabled' ? 'Enabled' : 'Suspended',
    });

    const encryptionAlg = await promptSelect<'AES256' | 'aws:kms'>({
      message: 'Encryption:',
      options: [
        { value: 'AES256', label: 'SSE-S3 (AES256)' },
        { value: 'aws:kms', label: 'SSE-KMS' },
      ],
      initialValue: current.encryption?.algorithm === 'aws:kms' ? 'aws:kms' : 'AES256',
    });

    let kmsKeyId: string | undefined;
    if (encryptionAlg === 'aws:kms') {
      kmsKeyId = await promptText({
        message: 'KMS Key ID or ARN (leave blank for aws/s3 default):',
        defaultValue: current.encryption?.kmsKeyId ?? '',
      });
      if (!kmsKeyId) kmsKeyId = undefined;
    }

    const blockPublic = await promptConfirm(
      'Block all public access?',
      current.publicAccessBlock?.blockPublicPolicy ?? true,
    );

    const accel = await promptSelect<'Enabled' | 'Suspended'>({
      message: 'Transfer Acceleration:',
      options: [
        { value: 'Suspended', label: 'Suspended' },
        { value: 'Enabled', label: 'Enabled' },
      ],
      initialValue: current.transferAcceleration === 'Enabled' ? 'Enabled' : 'Suspended',
    });

    const beforeView = {
      versioning: current.versioning,
      encryption: current.encryption?.algorithm ?? 'None',
      blockPublicAccess: current.publicAccessBlock?.blockPublicPolicy ?? false,
      transferAcceleration: current.transferAcceleration ?? 'Suspended',
    };

    const afterView = {
      versioning,
      encryption: encryptionAlg,
      blockPublicAccess: blockPublic,
      transferAcceleration: accel,
    };

    p.note(
      renderYamlDiff(beforeView, afterView, `s3://${bucketName}`),
      'Proposed S3 Configuration Diff',
    );
    if (!(await promptConfirm(`Apply changes to ${bucketName}?`, false))) return;

    await ctx.executor.execute({
      operation: 'UpdateS3Bucket',
      resourceType: 's3',
      resourceId: bucketName,
      changesSummary: { before: beforeView, after: afterView },
      fn: () =>
        s3Mgr.updateBucketSettings(bucketName, {
          versioning,
          encryption: { algorithm: encryptionAlg, kmsKeyId },
          blockPublicAccess: blockPublic,
          transferAcceleration: accel,
        }),
    });
    showSuccess(`Bucket ${bucketName} updated.`);
    return;
  }

  if (updateSection === 'cors') {
    const mode = await promptSelect<'set' | 'clear'>({
      message: 'CORS configuration:',
      options: [
        { value: 'set', label: 'Set allowed origins & methods' },
        { value: 'clear', label: 'Delete all CORS rules' },
      ],
    });
    const nextCors =
      mode === 'clear'
        ? null
        : [
            {
              AllowedHeaders: ['*'],
              AllowedMethods: ['GET', 'PUT', 'POST', 'HEAD'],
              AllowedOrigins: (
                await promptText({
                  message: 'Allowed origins (comma-separated):',
                  defaultValue: 'https://example.com',
                })
              )
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
              MaxAgeSeconds: 3600,
            },
          ];
    p.note(
      renderYamlDiff(current.corsRules, nextCors ?? [], `s3://${bucketName} CORS`),
      'CORS Diff',
    );
    if (!(await promptConfirm('Apply CORS update?', false))) return;
    await ctx.executor.execute({
      operation: 'UpdateS3Cors',
      resourceType: 's3',
      resourceId: bucketName,
      fn: () => s3Mgr.updateBucketSettings(bucketName, { corsRules: nextCors }),
    });
    showSuccess(`CORS configuration updated on ${bucketName}`);
    return;
  }

  if (updateSection === 'lifecycle') {
    const mode = await promptSelect<'expire-noncurrent' | 'ia-transition' | 'clear'>({
      message: 'Lifecycle policy action:',
      options: [
        { value: 'expire-noncurrent', label: 'Expire noncurrent object versions after N days' },
        { value: 'ia-transition', label: 'Transition objects to STANDARD_IA after 30 days' },
        { value: 'clear', label: 'Remove all lifecycle rules' },
      ],
    });
    const nextRules =
      mode === 'clear'
        ? null
        : mode === 'expire-noncurrent'
          ? [
              {
                ID: 'expire-noncurrent-versions',
                Status: 'Enabled' as const,
                Filter: { Prefix: '' },
                NoncurrentVersionExpiration: {
                  NoncurrentDays: Number(
                    await promptText({
                      message: 'Noncurrent expiration days:',
                      defaultValue: '90',
                    }),
                  ),
                },
              },
            ]
          : [
              {
                ID: 'transition-to-ia',
                Status: 'Enabled' as const,
                Filter: { Prefix: '' },
                Transitions: [{ Days: 30, StorageClass: 'STANDARD_IA' as const }],
              },
            ];
    p.note(
      renderYamlDiff(current.lifecycleRules, nextRules ?? [], `s3://${bucketName} Lifecycle`),
      'Lifecycle Diff',
    );
    if (!(await promptConfirm('Apply lifecycle update?', false))) return;
    await ctx.executor.execute({
      operation: 'UpdateS3Lifecycle',
      resourceType: 's3',
      resourceId: bucketName,
      fn: () => s3Mgr.updateBucketSettings(bucketName, { lifecycleRules: nextRules }),
    });
    showSuccess(`Lifecycle configuration updated on ${bucketName}`);
    return;
  }

  if (updateSection === 'logging') {
    const enable = await promptConfirm(
      'Enable Server Access Logging?',
      Boolean(current.accessLogging),
    );
    const nextLogging = enable
      ? {
          targetBucket: await promptText({
            message: 'Target logging bucket:',
            defaultValue: current.accessLogging?.targetBucket ?? bucketName,
          }),
          targetPrefix: await promptText({
            message: 'Target prefix:',
            defaultValue: current.accessLogging?.targetPrefix ?? `logs/${bucketName}/`,
          }),
        }
      : null;
    p.note(
      renderYamlDiff(current.accessLogging, nextLogging, `s3://${bucketName} Logging`),
      'Logging Diff',
    );
    if (!(await promptConfirm('Apply access logging update?', false))) return;
    await ctx.executor.execute({
      operation: 'UpdateS3Logging',
      resourceType: 's3',
      resourceId: bucketName,
      fn: () => s3Mgr.updateBucketSettings(bucketName, { accessLogging: nextLogging }),
    });
    showSuccess(`Access logging updated on ${bucketName}`);
    return;
  }

  if (updateSection === 'website') {
    const enable = await promptConfirm('Enable Static Website Hosting?', current.websiteEnabled);
    const nextWeb = enable
      ? {
          indexDocument: await promptText({
            message: 'Index document:',
            defaultValue: 'index.html',
          }),
          errorDocument: await promptText({
            message: 'Error document:',
            defaultValue: 'error.html',
          }),
        }
      : null;
    if (!(await promptConfirm('Apply website configuration update?', false))) return;
    await ctx.executor.execute({
      operation: 'UpdateS3Website',
      resourceType: 's3',
      resourceId: bucketName,
      fn: () => s3Mgr.updateBucketSettings(bucketName, { website: nextWeb }),
    });
    showSuccess(`Website configuration updated on ${bucketName}`);
    return;
  }

  if (updateSection === 'tags') {
    const key = await promptText({ message: 'Tag key:' });
    const value = await promptText({ message: 'Tag value:' });
    const nextTags = { ...current.tags, [key]: value };
    p.note(renderYamlDiff(current.tags, nextTags, `s3://${bucketName} Tags`), 'Tags Diff');
    if (!(await promptConfirm('Apply tag update?', false))) return;
    await ctx.executor.execute({
      operation: 'UpdateS3Tags',
      resourceType: 's3',
      resourceId: bucketName,
      fn: () => s3Mgr.updateBucketSettings(bucketName, { tags: nextTags }),
    });
    showSuccess(`Tags updated on ${bucketName}`);
  }
}

async function exportImportS3Flow(ctx: AppContext, s3Mgr: S3Manager): Promise<void> {
  const mode = await promptSelect({
    message: 'S3 Configuration Export / Import:',
    options: [
      { value: 'export', label: 'Export bucket configuration to YAML blueprint' },
      { value: 'import', label: 'Import & preview bucket configuration YAML' },
    ],
  });

  if (mode === 'export') {
    const bucketName = await selectExistingBucket(s3Mgr);
    const info = await s3Mgr.inspectBucket(bucketName);
    const outPath = join(ctx.configManager.getPaths().blueprints, 's3', `${bucketName}.yaml`);
    ctx.configManager.writeYamlSafe(outPath, info);
    showSuccess(`Exported S3 configuration to ${outPath}`);
  } else {
    const filePath = await promptText({ message: 'Path to S3 YAML config file:' });
    const loaded = ctx.configManager.readYamlSafe<S3CreateConfig>(filePath);
    p.note(JSON.stringify(loaded, null, 2), 'Imported S3 Configuration');
    const createNow = await promptConfirm(
      `Create bucket "${loaded.bucketName}" from imported config?`,
      false,
    );
    if (createNow) {
      await ctx.executor.execute({
        operation: 'CreateS3BucketFromConfig',
        resourceType: 's3',
        resourceId: loaded.bucketName,
        fn: () => s3Mgr.createBucket(loaded),
      });
    }
  }
}

async function deleteS3BucketFlow(ctx: AppContext, s3Mgr: S3Manager): Promise<void> {
  const bucketName = await selectExistingBucket(s3Mgr);
  const spinner = ora(`Inspecting bucket ${bucketName} before deletion...`).start();
  const summary = await s3Mgr.inspectBucketContents(bucketName);
  spinner.stop();

  showKeyValue(`Pre-Delete Inspection: ${bucketName}`, [
    ['Sampled Objects', summary.objectCountSampled],
    ['Sampled Versions', summary.versionCountSampled],
    ['Delete Markers', summary.deleteMarkerCountSampled],
    ['More Items Beyond Sample', summary.isTruncated],
    ['Object Lock Enabled', summary.objectLockEnabled],
  ]);

  if (summary.objectLockEnabled) {
    showWarning(
      'Object Lock is enabled on this bucket. Retention and legal holds cannot be bypassed.',
    );
  }

  const hasData =
    summary.objectCountSampled > 0 ||
    summary.versionCountSampled > 0 ||
    summary.deleteMarkerCountSampled > 0;

  await ctx.safety.confirmDestructive({
    actionLabel: 'Delete S3 Bucket',
    resourceType: 's3',
    resourceId: bucketName,
    consequences: [
      `Permanently deletes bucket s3://${bucketName}`,
      hasData
        ? 'Bucket currently contains objects/versions/delete markers.'
        : 'Bucket appears empty.',
      'Bucket name becomes available for others to claim globally after deletion.',
    ],
  });

  if (hasData) {
    const emptyConfirmed = await promptConfirm(
      `Bucket ${bucketName} is NOT empty. Explicitly delete all non-locked objects and versions first?`,
      false,
    );
    if (!emptyConfirmed) {
      showInfo('Aborted: bucket was not emptied and remains intact.');
      return;
    }

    const emptied = await ctx.executor.execute({
      operation: 'EmptyS3Bucket',
      resourceType: 's3',
      resourceId: bucketName,
      fn: () => s3Mgr.emptyNonLockedObjects(bucketName),
    });
    showInfo(`Deleted ${emptied.deletedCount} object version(s) / delete marker(s).`);
  }

  await ctx.executor.execute({
    operation: 'DeleteS3Bucket',
    resourceType: 's3',
    resourceId: bucketName,
    fn: () => s3Mgr.deleteBucket(bucketName),
  });
  showSuccess(`Bucket ${bucketName} deleted.`);
}
