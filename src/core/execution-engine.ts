import ora, { type Ora } from 'ora';
import { AwsInfraError, CancelledError, classifyAwsError } from '../utils/errors.js';
import type { AwsSession } from './aws-session.js';
import type { AppLogger } from './logger.js';

export interface PollOptions<T> {
  label: string;
  check: () => Promise<{
    done: boolean;
    failed?: boolean;
    reason?: string;
    statusText?: string;
    value?: T;
  }>;
  initialDelayMs?: number;
  maxDelayMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (statusText: string) => void;
}

export async function pollWithBackoff<T>(options: PollOptions<T>): Promise<T> {
  const initialDelay = options.initialDelayMs ?? 3000;
  const maxDelay = options.maxDelayMs ?? 30000;
  const timeoutMs = options.timeoutMs ?? 900000;
  const deadline = Date.now() + timeoutMs;

  let attempt = 0;
  while (Date.now() < deadline) {
    if (options.signal?.aborted) {
      throw new CancelledError(`${options.label} cancelled.`);
    }

    const res = await options.check();
    if (res.statusText && options.onProgress) {
      options.onProgress(res.statusText);
    }

    if (res.failed) {
      throw new AwsInfraError(
        `${options.label} failed: ${res.reason ?? 'unknown failure'}`,
        'STACK_ERROR',
      );
    }

    if (res.done) {
      return res.value as T;
    }

    const delay = Math.min(initialDelay * 1.5 ** attempt, maxDelay);
    attempt += 1;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, delay);
      if (options.signal) {
        options.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new CancelledError(`${options.label} cancelled.`));
          },
          { once: true },
        );
      }
    });
  }

  throw new AwsInfraError(
    `${options.label} timed out after ${Math.round(timeoutMs / 1000)}s.`,
    'AWS_TIMEOUT',
    {
      remediation:
        'Check AWS Console or run discovery/status inspection to verify whether the operation completed in the background.',
    },
  );
}

export class ExecutionEngine {
  constructor(
    private readonly session: AwsSession,
    private readonly logger: AppLogger,
  ) {}

  public async execute<T>(options: {
    operation: string;
    resourceType: string;
    resourceId: string;
    spinnerText?: string;
    changesSummary?: unknown;
    fn: (spinner: Ora) => Promise<T>;
  }): Promise<T> {
    const active = this.session.requireActive();
    const spinner = ora(
      options.spinnerText ?? `${options.operation} ${options.resourceType}...`,
    ).start();

    try {
      const result = await options.fn(spinner);
      spinner.succeed(
        `${options.operation} completed (${options.resourceType}: ${options.resourceId})`,
      );
      this.logger.recordOperation({
        accountId: active.accountId,
        identityArn: active.arn,
        region: active.region,
        resourceType: options.resourceType,
        resourceId: options.resourceId,
        operation: options.operation,
        status: 'succeeded',
        changesSummary: options.changesSummary,
      });
      return result;
    } catch (error) {
      if (error instanceof CancelledError) {
        spinner.warn(`${options.operation} cancelled`);
        this.logger.recordOperation({
          accountId: active.accountId,
          identityArn: active.arn,
          region: active.region,
          resourceType: options.resourceType,
          resourceId: options.resourceId,
          operation: options.operation,
          status: 'cancelled',
        });
        throw error;
      }

      const classified = classifyAwsError(error, options.operation);
      spinner.fail(`${options.operation} failed`);
      this.logger.recordOperation({
        accountId: active.accountId,
        identityArn: active.arn,
        region: active.region,
        resourceType: options.resourceType,
        resourceId: options.resourceId,
        operation: options.operation,
        status: 'failed',
        changesSummary: options.changesSummary,
        errorDetails: classified.message,
      });
      throw classified;
    }
  }
}
