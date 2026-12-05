import * as p from '@clack/prompts';
import chalk from 'chalk';
import type { ActiveSessionState } from '../core/aws-session.js';
import { formatErrorMessage } from '../utils/errors.js';
import { createKeyValueTable, createListTable } from '../utils/format.js';

export function printBanner(session?: ActiveSessionState | null): void {
  const lines = [
    chalk.cyan('╔══════════════════════════════════════════════╗'),
    chalk.cyan('║                                              ║'),
    chalk.cyan('║') +
      chalk.bold.white('           AWS INFRASTRUCTURE MANAGER         ') +
      chalk.cyan('║'),
    chalk.cyan('║                                              ║'),
    chalk.cyan('║') +
      chalk.gray('             Local AWS Management             ') +
      chalk.cyan('║'),
    chalk.cyan('║                                              ║'),
    chalk.cyan('╚══════════════════════════════════════════════╝'),
  ];

  console.log('\n' + lines.join('\n') + '\n');

  if (session) {
    console.log(`${chalk.bold('Account:')} ${chalk.green(session.accountId)}`);
    console.log(`${chalk.bold('Identity:')} ${chalk.dim(session.arn)}`);
    console.log(
      `${chalk.bold('Profile:')} ${chalk.cyan(session.profileName ?? 'default-chain')} (${session.authMethod})`,
    );
    console.log(`${chalk.bold('Region:')}  ${chalk.yellow(session.region)}\n`);
  }
}

export function showKeyValue(
  title: string,
  rows: Array<[string, string | number | boolean | undefined]>,
): void {
  p.note(createKeyValueTable(rows), title);
}

export function showTable(
  title: string,
  headers: string[],
  rows: Array<Array<string | number | undefined>>,
): void {
  console.log(`\n${chalk.bold.cyan(title)}`);
  if (rows.length === 0) {
    console.log(chalk.dim('  (no items found)\n'));
    return;
  }
  console.log(createListTable(headers, rows) + '\n');
}

export function showError(error: unknown): void {
  p.log.error(chalk.red(formatErrorMessage(error)));
}

export function showSuccess(message: string): void {
  p.log.success(chalk.green(message));
}

export function showWarning(message: string): void {
  p.log.warn(chalk.yellow(message));
}

export function showInfo(message: string): void {
  p.log.info(chalk.cyan(message));
}
