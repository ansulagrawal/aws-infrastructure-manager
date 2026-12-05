import { ZodError } from 'zod';

export type ErrorCode =
  | 'CREDENTIAL_ERROR'
  | 'VALIDATION_ERROR'
  | 'DEPENDENCY_ERROR'
  | 'SAFETY_VIOLATION'
  | 'CANCELLED'
  | 'AWS_PERMISSION_ERROR'
  | 'AWS_THROTTLING'
  | 'AWS_CONFLICT'
  | 'AWS_TIMEOUT'
  | 'AWS_NOT_FOUND'
  | 'AWS_API_ERROR'
  | 'STACK_ERROR'
  | 'CONFIG_ERROR';

export class AwsInfraError extends Error {
  public readonly code: ErrorCode;
  public readonly remediation?: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    code: ErrorCode,
    options?: {
      remediation?: string;
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super(message, { cause: options?.cause });
    this.name = 'AwsInfraError';
    this.code = code;
    this.remediation = options?.remediation;
    this.details = options?.details;
  }
}

export class CredentialError extends AwsInfraError {
  constructor(message: string, remediation?: string, cause?: unknown) {
    super(message, 'CREDENTIAL_ERROR', { remediation, cause });
    this.name = 'CredentialError';
  }
}

export class ValidationError extends AwsInfraError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super(message, 'VALIDATION_ERROR', { details, cause });
    this.name = 'ValidationError';
  }
}

export class DependencyError extends AwsInfraError {
  constructor(message: string, remediation?: string, details?: Record<string, unknown>) {
    super(message, 'DEPENDENCY_ERROR', { remediation, details });
    this.name = 'DependencyError';
  }
}

export class SafetyViolationError extends AwsInfraError {
  constructor(message: string, remediation?: string) {
    super(message, 'SAFETY_VIOLATION', { remediation });
    this.name = 'SafetyViolationError';
  }
}

export class CancelledError extends AwsInfraError {
  constructor(message = 'Operation cancelled by user.') {
    super(message, 'CANCELLED');
    this.name = 'CancelledError';
  }
}

interface AwsSdkErrorShape {
  name?: string;
  Code?: string;
  code?: string;
  message?: string;
  $metadata?: {
    httpStatusCode?: number;
    requestId?: string;
  };
}

export function classifyAwsError(error: unknown, context?: string): AwsInfraError {
  if (error instanceof AwsInfraError) {
    return error;
  }

  if (error instanceof ZodError) {
    const issues = error.issues
      .map((i) => `${i.path.join('.') || 'root'}: ${i.message}`)
      .join('; ');
    return new ValidationError(
      `Configuration validation failed: ${issues}`,
      {
        issues: error.issues,
      },
      error,
    );
  }

  const errObj = (error && typeof error === 'object' ? error : {}) as AwsSdkErrorShape;
  const errName = errObj.name ?? errObj.Code ?? errObj.code ?? 'UnknownError';
  const rawMessage = errObj.message ?? (error instanceof Error ? error.message : String(error));
  const status = errObj.$metadata?.httpStatusCode;
  const prefix = context ? `${context}: ` : '';

  if (
    errName === 'AccessDenied' ||
    errName === 'AccessDeniedException' ||
    errName === 'UnauthorizedOperation' ||
    errName === 'AuthFailure' ||
    status === 403
  ) {
    return new AwsInfraError(
      `${prefix}AWS permission denied (${errName}): ${rawMessage}`,
      'AWS_PERMISSION_ERROR',
      {
        remediation:
          'Verify the active IAM identity has the required least-privilege permissions for this service and region, or check SCP / permission boundaries.',
        details: { errName, status, requestId: errObj.$metadata?.requestId },
        cause: error,
      },
    );
  }

  if (
    errName === 'Throttling' ||
    errName === 'ThrottlingException' ||
    errName === 'RequestLimitExceeded' ||
    errName === 'TooManyRequestsException' ||
    status === 429
  ) {
    return new AwsInfraError(
      `${prefix}AWS API rate limit reached (${errName}): ${rawMessage}`,
      'AWS_THROTTLING',
      {
        remediation:
          'Wait briefly and retry. The SDK retries automatically, or reduce concurrent operations.',
        details: { errName, status },
        cause: error,
      },
    );
  }

  if (
    errName === 'NoSuchBucket' ||
    errName === 'NoSuchEntity' ||
    errName === 'ResourceNotFoundException' ||
    errName === 'DBInstanceNotFoundFault' ||
    errName === 'InvalidVpcID.NotFound' ||
    errName === 'InvalidGroup.NotFound' ||
    errName === 'LoadBalancerNotFoundException' ||
    errName === 'TargetGroupNotFoundException' ||
    errName === 'RepositoryNotFoundException' ||
    errName === 'ClusterNotFoundException' ||
    errName === 'ServiceNotFoundException' ||
    errName === 'NoSuchHostedZone' ||
    status === 404
  ) {
    return new AwsInfraError(
      `${prefix}AWS resource not found (${errName}): ${rawMessage}`,
      'AWS_NOT_FOUND',
      {
        remediation: 'Confirm the resource identifier and active AWS region/account are correct.',
        details: { errName, status },
        cause: error,
      },
    );
  }

  if (
    errName === 'BucketAlreadyExists' ||
    errName === 'BucketAlreadyOwnedByYou' ||
    errName === 'EntityAlreadyExists' ||
    errName === 'AlreadyExistsException' ||
    errName === 'InvalidGroup.Duplicate' ||
    errName === 'DBInstanceAlreadyExistsFault' ||
    errName === 'DuplicateLoadBalancerNameException' ||
    errName === 'RepositoryAlreadyExistsException' ||
    errName === 'ResourceInUseException' ||
    errName === 'DependencyViolation' ||
    status === 409
  ) {
    return new AwsInfraError(
      `${prefix}AWS resource conflict (${errName}): ${rawMessage}`,
      'AWS_CONFLICT',
      {
        remediation:
          'Inspect existing resources, reuse compatible ones, or resolve dependent references before modifying/deleting.',
        details: { errName, status },
        cause: error,
      },
    );
  }

  if (
    errName === 'TimeoutError' ||
    errName === 'ETIMEDOUT' ||
    errName === 'ECONNRESET' ||
    errName === 'ENOTFOUND'
  ) {
    return new AwsInfraError(
      `${prefix}Network or timeout error (${errName}): ${rawMessage}`,
      'AWS_TIMEOUT',
      {
        remediation:
          'Check your internet connection, VPN, DNS, or AWS endpoint availability and retry.',
        details: { errName },
        cause: error,
      },
    );
  }

  return new AwsInfraError(`${prefix}${errName}: ${rawMessage}`, 'AWS_API_ERROR', {
    details: { errName, status, requestId: errObj.$metadata?.requestId },
    cause: error,
  });
}

export function formatErrorMessage(error: unknown): string {
  const classified = classifyAwsError(error);
  if (classified.remediation) {
    return `${classified.message}\n  Suggestion: ${classified.remediation}`;
  }
  return classified.message;
}
