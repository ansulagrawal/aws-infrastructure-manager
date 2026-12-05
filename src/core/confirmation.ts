import * as p from '@clack/prompts';
import chalk from 'chalk';
import { CancelledError, SafetyViolationError } from '../utils/errors.js';
import type { AwsSession } from './aws-session.js';

export interface DestructiveConfirmationOptions {
  actionLabel: string;
  resourceType: string;
  resourceId: string;
  consequences: string[];
  requireTypedText?: string;
}

export class SafetyConfirmation {
  constructor(private readonly session: AwsSession) {}

  public async confirmAction(message: string, initialValue = false): Promise<boolean> {
    const answer = await p.confirm({ message, initialValue });
    if (p.isCancel(answer)) {
      throw new CancelledError();
    }
    return answer;
  }

  public async confirmDestructive(options: DestructiveConfirmationOptions): Promise<void> {
    const identity = await this.session.verifyCurrentAccount();
    const active = this.session.requireActive();

    p.note(
      [
        `${chalk.bold.red('DESTRUCTIVE OPERATION WARNING')}`,
        `Action:        ${chalk.bold(options.actionLabel)}`,
        `Resource Type: ${options.resourceType}`,
        `Resource ID:   ${chalk.yellow(options.resourceId)}`,
        `AWS Account:   ${chalk.bold.cyan(identity.accountId)}`,
        `Identity ARN:  ${identity.arn}`,
        `Region:        ${active.region}`,
        '',
        chalk.bold('Consequences:'),
        ...options.consequences.map((c) => `  • ${c}`),
      ].join('\n'),
      'Safety Verification Required',
    );

    const proceed = await this.confirmAction(
      `Verify AWS Account ${identity.accountId} (${active.region}) and continue with ${options.actionLabel}?`,
      false,
    );
    if (!proceed) {
      throw new CancelledError(`${options.actionLabel} cancelled by user.`);
    }

    const expectedText = options.requireTypedText ?? options.resourceId;
    const typed = await p.text({
      message: `Type "${expectedText}" to confirm ${options.actionLabel}:`,
      validate: (val) => {
        if (val.trim() !== expectedText) {
          return `Input must exactly match "${expectedText}"`;
        }
        return undefined;
      },
    });

    if (p.isCancel(typed)) {
      throw new CancelledError(`${options.actionLabel} cancelled by user.`);
    }
    if (typed.trim() !== expectedText) {
      throw new SafetyViolationError('Confirmation text did not match.');
    }
  }
}
