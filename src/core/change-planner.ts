import { diffObjects } from '../utils/diff.js';

export type ChangeClassification =
  | 'no-change'
  | 'in-place'
  | 'requires-restart'
  | 'requires-replacement'
  | 'destructive'
  | 'security-sensitive';

export interface ClassifiedChange {
  path: string;
  kind: 'added' | 'removed' | 'changed';
  classification: ChangeClassification;
  before?: unknown;
  after?: unknown;
  riskNote?: string;
}

const SECURITY_SENSITIVE_PATHS = [
  'publicAccess',
  'blockPublicAccess',
  'publiclyAccessible',
  'securityGroupIds',
  'allowedPublicCidrs',
  'encryption',
  'deletionProtection',
  'iam',
];

const REPLACEMENT_PATHS = [
  'vpcId',
  'vpcCidr',
  'subnetIds',
  'bucketName',
  'engine',
  'databaseName',
  'masterUsername',
  'amiId',
  'availabilityZone',
];

const RESTART_PATHS = [
  'instanceClass',
  'instanceType',
  'engineVersion',
  'cpu',
  'memory',
  'image',
  'environmentVariables',
  'secretReferences',
];

export function classifyFieldChange(
  path: string,
  kind: 'added' | 'removed' | 'changed',
): {
  classification: ChangeClassification;
  riskNote?: string;
} {
  if (kind === 'removed') {
    return {
      classification: 'destructive',
      riskNote: 'Removing configuration or resource may cause data loss or downtime.',
    };
  }
  if (REPLACEMENT_PATHS.some((p) => path.includes(p))) {
    return {
      classification: 'requires-replacement',
      riskNote: 'Modifying this attribute typically forces AWS resource replacement.',
    };
  }
  if (SECURITY_SENSITIVE_PATHS.some((p) => path.includes(p))) {
    return {
      classification: 'security-sensitive',
      riskNote: 'Changes network exposure, encryption, or access control.',
    };
  }
  if (RESTART_PATHS.some((p) => path.includes(p))) {
    return {
      classification: 'requires-restart',
      riskNote: 'Requires rolling task replacement, instance stop/start, or DB reboot.',
    };
  }
  return { classification: 'in-place' };
}

export class ChangePlanner {
  public planDiff(current: unknown, desired: unknown): ClassifiedChange[] {
    const diffs = diffObjects(current, desired);
    if (diffs.length === 0) return [];

    return diffs.map((d) => {
      const { classification, riskNote } = classifyFieldChange(d.path, d.kind);
      return {
        path: d.path,
        kind: d.kind,
        classification,
        before: d.before,
        after: d.after,
        riskNote,
      };
    });
  }

  public summarizePlan(changes: ClassifiedChange[]): {
    total: number;
    hasDestructive: boolean;
    hasReplacement: boolean;
    hasSecuritySensitive: boolean;
  } {
    return {
      total: changes.length,
      hasDestructive: changes.some((c) => c.classification === 'destructive'),
      hasReplacement: changes.some((c) => c.classification === 'requires-replacement'),
      hasSecuritySensitive: changes.some((c) => c.classification === 'security-sensitive'),
    };
  }
}
