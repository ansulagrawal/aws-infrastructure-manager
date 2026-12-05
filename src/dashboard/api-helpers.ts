import type { AwsClientFactory } from '../aws/clients/client-factory.js';
import type { BlueprintManager } from '../config/blueprint-manager.js';
import type { ConfigManager } from '../config/config-manager.js';
import type { ActiveSessionState, AwsSession } from '../core/aws-session.js';
import type { AppLogger } from '../core/logger.js';
import { classifyAwsError, SafetyViolationError, ValidationError } from '../utils/errors.js';
import { redactSensitiveData } from '../utils/validation.js';

export interface ApiContext {
  session: AwsSession;
  clients: AwsClientFactory;
  configManager: ConfigManager;
  blueprintManager: BlueprintManager;
  logger: AppLogger;
}

export interface ApiResponse {
  statusCode: number;
  contentType: string;
  body: string;
}

export function getOptionalSessionState(session: AwsSession): ActiveSessionState | null {
  if (typeof session.getState === 'function') {
    return session.getState();
  }
  try {
    return session.requireActive();
  } catch {
    return null;
  }
}

export function jsonResponse(statusCode: number, data: unknown): ApiResponse {
  return {
    statusCode,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify(data),
  };
}

export function parseJsonBody<T = Record<string, unknown>>(bodyText: string): T {
  if (!bodyText.trim()) return {} as T;
  try {
    return JSON.parse(bodyText) as T;
  } catch {
    throw new ValidationError('Invalid JSON request body.');
  }
}

/**
 * Enforces Account ID + typed resource confirmation for every destructive API action.
 * Mirrors SafetyConfirmation.confirmDestructive() from the CLI.
 */
export async function assertDestructiveApiConfirmation(options: {
  ctx: ApiContext;
  body: { confirmAccountId?: string; confirmText?: string };
  expectedText: string;
  actionLabel: string;
}): Promise<{ accountId: string; arn: string; region: string }> {
  const active = options.ctx.session.requireActive();
  const identity = await options.ctx.session.verifyCurrentAccount();

  if (options.body.confirmAccountId?.trim() !== identity.accountId) {
    throw new SafetyViolationError(
      `Account confirmation mismatch for ${options.actionLabel}. Expected active AWS Account ${identity.accountId}.`,
      'Confirm the active AWS Account ID before executing destructive actions.',
    );
  }

  if (options.body.confirmText?.trim() !== options.expectedText) {
    throw new SafetyViolationError(
      `Typed confirmation mismatch for ${options.actionLabel}. Expected "${options.expectedText}".`,
    );
  }

  return {
    accountId: identity.accountId,
    arn: identity.arn,
    region: active.region,
  };
}

export async function runLoggedApiOperation<T>(options: {
  ctx: ApiContext;
  operation: string;
  resourceType: string;
  resourceId: string;
  changesSummary?: unknown;
  fn: () => Promise<T>;
}): Promise<T> {
  const active = options.ctx.session.requireActive();
  try {
    const result = await options.fn();
    options.ctx.logger.recordOperation({
      accountId: active.accountId,
      identityArn: active.arn,
      region: active.region,
      resourceType: options.resourceType,
      resourceId: options.resourceId,
      operation: options.operation,
      status: 'succeeded',
      changesSummary: redactSensitiveData(options.changesSummary),
    });
    return result;
  } catch (error) {
    const classified = classifyAwsError(error, options.operation);
    options.ctx.logger.recordOperation({
      accountId: active.accountId,
      identityArn: active.arn,
      region: active.region,
      resourceType: options.resourceType,
      resourceId: options.resourceId,
      operation: options.operation,
      status: 'failed',
      changesSummary: redactSensitiveData(options.changesSummary),
      errorDetails: classified.message,
    });
    throw classified;
  }
}
