import { z } from 'zod';
import { ValidationError } from './errors.js';

export const environmentSchema = z.enum(['development', 'staging', 'production', 'sandbox']);
export type EnvironmentName = z.infer<typeof environmentSchema>;

export const awsRegionSchema = z
  .string()
  .regex(/^[a-z]{2}(-[a-z]+)+-\d+$/, 'Must be a valid AWS region (e.g. us-east-1, ap-south-1)');

export const awsAccountIdSchema = z
  .string()
  .regex(/^\d{12}$/, 'AWS account ID must be a 12-digit number');

export const s3BucketNameSchema = z
  .string()
  .min(3, 'Bucket name must be at least 3 characters')
  .max(63, 'Bucket name must be at most 63 characters')
  .regex(
    /^[a-z0-9][a-z0-9.-]*[a-z0-9]$/,
    'Bucket name must use lowercase letters, numbers, dots, or hyphens',
  )
  .refine((name) => !name.includes('..'), 'Bucket name cannot contain consecutive periods')
  .refine(
    (name) => !/^\d+\.\d+\.\d+\.\d+$/.test(name),
    'Bucket name cannot be formatted as an IP address',
  );

export const cidrBlockSchema = z
  .string()
  .regex(/^(\d{1,3}\.){3}\d{1,3}\/(\d{1,2})$/, 'Must be a valid IPv4 CIDR block (e.g. 10.0.0.0/16)')
  .refine((cidr) => {
    const [ip, prefixStr] = cidr.split('/');
    const prefix = Number(prefixStr);
    if (!ip || Number.isNaN(prefix) || prefix < 0 || prefix > 32) return false;
    return ip.split('.').every((octet) => {
      const n = Number(octet);
      return Number.isInteger(n) && n >= 0 && n <= 255;
    });
  }, 'Invalid IPv4 CIDR octets or prefix length');

export const domainNameSchema = z
  .string()
  .min(3)
  .max(253)
  .regex(
    /^(\*\.)?([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}\.?$/,
    'Must be a valid domain or wildcard domain (e.g. api.example.com)',
  );

export const resourceNameSchema = z
  .string()
  .min(1, 'Name cannot be empty')
  .max(64, 'Name must be 64 characters or fewer')
  .regex(
    /^[a-zA-Z][a-zA-Z0-9-_]*$/,
    'Must start with a letter and contain only letters, numbers, hyphens, or underscores',
  );

export const tagRecordSchema = z.record(z.string().min(1).max(128), z.string().max(256));

export function parseWithSchema<S extends z.ZodTypeAny>(
  schema: S,
  data: unknown,
  label?: string,
): z.output<S> {
  const result = schema.safeParse(data);
  if (!result.success) {
    const details = result.error.issues
      .map((i) => `${i.path.join('.') || 'root'}: ${i.message}`)
      .join('; ');
    throw new ValidationError(`${label ? `${label}: ` : ''}${details}`, {
      issues: result.error.issues,
    });
  }
  return result.data;
}

const SECRET_KEY_PATTERNS = [
  /password/i,
  /secret/i,
  /access[_-]?key/i,
  /session[_-]?token/i,
  /private[_-]?key/i,
  /credential/i,
  /token/i,
  /api[_-]?key/i,
];

export function isSensitiveKey(key: string): boolean {
  return SECRET_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

/**
 * Recursively redacts sensitive fields before logging or saving manifests.
 * Allows safe reference fields like `useSecretsManager`, `secretArn`, `secretId`, `kmsKeyId`.
 */
const SAFE_REFERENCE_KEYS = new Set([
  'useSecretsManager',
  'secretArn',
  'secretId',
  'secretName',
  'secretReferences',
  'kmsKeyId',
  'kmsKeyArn',
  'credentialsSecretArn',
  'authMethod',
  'tokenEndpoint',
]);

export function redactSensitiveData<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveData(item)) as unknown as T;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!SAFE_REFERENCE_KEYS.has(k) && isSensitiveKey(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitiveData(v);
      }
    }
    return out as T;
  }
  return value;
}
