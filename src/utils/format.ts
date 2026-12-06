import chalk from 'chalk';
import Table from 'cli-table3';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exp;
  return `${value.toFixed(exp === 0 ? 0 : 2)} ${units[exp]}`;
}

export function formatDate(value?: Date | string | number): string {
  if (!value) return '-';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return `${date.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

export function formatUsd(amount: number | undefined | null): string {
  if (amount === undefined || amount === null || !Number.isFinite(amount)) {
    return 'N/A';
  }
  return `$${amount.toFixed(2)}`;
}

export function createKeyValueTable(
  rows: Array<[string, string | number | boolean | undefined]>,
): string {
  const table = new Table({
    style: { head: [], border: ['gray'] },
    wordWrap: true,
  });
  for (const [key, val] of rows) {
    table.push([chalk.cyan(key), val === undefined ? chalk.dim('-') : String(val)]);
  }
  return table.toString();
}

export function createListTable(
  headers: string[],
  rows: Array<Array<string | number | undefined>>,
): string {
  const table = new Table({
    head: headers.map((h) => chalk.bold.cyan(h)),
    style: { head: [], border: ['gray'] },
    wordWrap: true,
  });
  for (const row of rows) {
    table.push(row.map((cell) => (cell === undefined ? chalk.dim('-') : String(cell))));
  }
  return table.toString();
}

export function normalizeTags(
  tags?: Array<{ Key?: string; Value?: string }>,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!tags) return result;
  for (const tag of tags) {
    if (tag.Key) {
      result[tag.Key] = tag.Value ?? '';
    }
  }
  return result;
}

export function toAwsTags(tags?: Record<string, string>): Array<{ Key: string; Value: string }> {
  if (!tags) return [];
  return Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
}
