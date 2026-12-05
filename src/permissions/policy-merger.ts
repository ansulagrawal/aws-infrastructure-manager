import {
  type IamPolicyDocument,
  type IamStatement,
  MANAGED_SID_PREFIX,
} from './policy-generator.js';

export interface PolicyMergeResult {
  merged: IamPolicyDocument;
  preservedStatementsCount: number;
  replacedManagedCount: number;
  addedManagedCount: number;
}

/**
 * Safely merges new application-managed statements into an existing IAM or S3 bucket policy.
 * Preserves all unrelated statements untouched. Only replaces statements sharing the
 * same application-owned Sid (or optionally replaces all AwsInfraMgr_ statements for a target scope).
 */
export function mergePolicyDocuments(
  existing: IamPolicyDocument | null | undefined,
  incoming: IamPolicyDocument,
  options?: {
    sidPrefixToReplace?: string;
  },
): PolicyMergeResult {
  const existingStatements: IamStatement[] = Array.isArray(existing?.Statement)
    ? existing.Statement
    : [];

  const incomingSids = new Set(
    incoming.Statement.map((s) => s.Sid).filter((sid): sid is string => Boolean(sid)),
  );

  const preserved: IamStatement[] = [];
  let replacedManagedCount = 0;

  for (const stmt of existingStatements) {
    const sid = stmt.Sid ?? '';
    const matchesIncomingSid = sid.length > 0 && incomingSids.has(sid);
    const matchesPrefix =
      options?.sidPrefixToReplace &&
      sid.startsWith(MANAGED_SID_PREFIX) &&
      sid.startsWith(options.sidPrefixToReplace);

    if (matchesIncomingSid || matchesPrefix) {
      replacedManagedCount += 1;
      continue;
    }
    preserved.push(stmt);
  }

  return {
    merged: {
      Version: '2012-10-17',
      Statement: [...preserved, ...incoming.Statement],
    },
    preservedStatementsCount: preserved.length,
    replacedManagedCount,
    addedManagedCount: incoming.Statement.length,
  };
}
