import type { Stack } from '@aws-sdk/client-cloudformation';
import { pollWithBackoff } from '../core/execution-engine.js';
import type { StackManager } from './stack-manager.js';

const TERMINAL_SUCCESS_STATUSES = new Set([
  'CREATE_COMPLETE',
  'UPDATE_COMPLETE',
  'DELETE_COMPLETE',
]);

const TERMINAL_FAILURE_STATUSES = new Set([
  'CREATE_FAILED',
  'ROLLBACK_COMPLETE',
  'ROLLBACK_FAILED',
  'UPDATE_ROLLBACK_COMPLETE',
  'UPDATE_ROLLBACK_FAILED',
  'DELETE_FAILED',
]);

export class DeploymentMonitor {
  constructor(private readonly stackMgr: StackManager) {}

  public async waitForStackCompletion(options: {
    stackName: string;
    operation: 'CREATE' | 'UPDATE' | 'DELETE';
    signal?: AbortSignal;
    onEvent?: (msg: string) => void;
    timeoutMs?: number;
  }): Promise<Stack | null> {
    const seenEventIds = new Set<string>();

    return pollWithBackoff({
      label: `CloudFormation ${options.operation} (${options.stackName})`,
      initialDelayMs: 5000,
      maxDelayMs: 15000,
      timeoutMs: options.timeoutMs ?? 1200000,
      signal: options.signal,
      check: async () => {
        const stack = await this.stackMgr.describeStack(options.stackName);
        if (!stack && options.operation === 'DELETE') {
          return { done: true, value: null };
        }
        if (!stack) {
          return { done: false, failed: true, reason: `Stack ${options.stackName} disappeared.` };
        }

        const events = await this.stackMgr.getRecentStackEvents(options.stackName, 15);
        for (const ev of [...events].reverse()) {
          if (ev.EventId && !seenEventIds.has(ev.EventId)) {
            seenEventIds.add(ev.EventId);
            if (options.onEvent) {
              const reason = ev.ResourceStatusReason ? ` (${ev.ResourceStatusReason})` : '';
              options.onEvent(
                `${ev.LogicalResourceId} [${ev.ResourceType}] -> ${ev.ResourceStatus}${reason}`,
              );
            }
          }
        }

        const status = stack.StackStatus ?? 'UNKNOWN';
        if (TERMINAL_SUCCESS_STATUSES.has(status)) {
          return { done: true, value: stack };
        }
        if (TERMINAL_FAILURE_STATUSES.has(status)) {
          const failureEvent = events.find(
            (e) => e.ResourceStatus?.includes('FAILED') && e.ResourceStatusReason,
          );
          return {
            done: false,
            failed: true,
            reason: `${status}${failureEvent?.ResourceStatusReason ? `: ${failureEvent.ResourceStatusReason}` : ''}`,
          };
        }

        return {
          done: false,
          statusText: `Stack ${options.stackName}: ${status}`,
        };
      },
    });
  }
}
