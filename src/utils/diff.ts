import { createTwoFilesPatch, diffLines } from 'diff';
import chalk from 'chalk';
import YAML from 'yaml';

export interface FieldDiff {
  path: string;
  kind: 'added' | 'removed' | 'changed';
  before?: unknown;
  after?: unknown;
}

export function diffObjects(
  before: unknown,
  after: unknown,
  prefix = '',
): FieldDiff[] {
  const diffs: FieldDiff[] = [];

  if (before === after) return diffs;

  const isPlainObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);

  if (isPlainObj(before) && isPlainObj(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of Array.from(keys).sort()) {
      const nextPath = prefix ? `${prefix}.${key}` : key;
      if (!(key in before)) {
        diffs.push({ path: nextPath, kind: 'added', after: after[key] });
      } else if (!(key in after)) {
        diffs.push({ path: nextPath, kind: 'removed', before: before[key] });
      } else {
        diffs.push(...diffObjects(before[key], after[key], nextPath));
      }
    }
    return diffs;
  }

  if (Array.isArray(before) && Array.isArray(after)) {
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      diffs.push({ path: prefix || 'root', kind: 'changed', before, after });
    }
    return diffs;
  }

  diffs.push({
    path: prefix || 'root',
    kind: before === undefined ? 'added' : after === undefined ? 'removed' : 'changed',
    before,
    after,
  });

  return diffs;
}

export function renderYamlDiff(before: unknown, after: unknown, label = 'configuration'): string {
  const beforeYaml = YAML.stringify(before ?? {});
  const afterYaml = YAML.stringify(after ?? {});
  const changes = diffLines(beforeYaml, afterYaml);

  const lines: string[] = [chalk.bold(`--- current ${label}`), chalk.bold(`+++ desired ${label}`)];
  for (const part of changes) {
    const partLines = part.value.replace(/\n$/, '').split('\n');
    for (const line of partLines) {
      if (part.added) {
        lines.push(chalk.green(`+ ${line}`));
      } else if (part.removed) {
        lines.push(chalk.red(`- ${line}`));
      } else {
        lines.push(chalk.dim(`  ${line}`));
      }
    }
  }
  return lines.join('\n');
}

export function createUnifiedTextDiff(
  fileName: string,
  beforeText: string,
  afterText: string,
): string {
  return createTwoFilesPatch(`current/${fileName}`, `desired/${fileName}`, beforeText, afterText);
}
