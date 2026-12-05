import * as p from '@clack/prompts';
import { CancelledError } from '../utils/errors.js';

export function unwrapPrompt<T>(value: T | symbol): T {
  if (p.isCancel(value)) {
    throw new CancelledError();
  }
  return value;
}

export async function promptText(options: {
  message: string;
  placeholder?: string;
  defaultValue?: string;
  validate?: (value: string) => string | undefined;
}): Promise<string> {
  const result = await p.text(options);
  return unwrapPrompt(result).trim();
}

export async function promptPassword(options: {
  message: string;
  validate?: (value: string) => string | undefined;
}): Promise<string> {
  const result = await p.password(options);
  return unwrapPrompt(result);
}

export async function promptConfirm(message: string, initialValue = false): Promise<boolean> {
  const result = await p.confirm({ message, initialValue });
  return unwrapPrompt(result);
}

export async function promptSelect<T extends string>(options: {
  message: string;
  options: Array<{ value: T; label: string; hint?: string }>;
  initialValue?: T;
}): Promise<T> {
  const result = await p.select(options as Parameters<typeof p.select>[0]);
  return unwrapPrompt(result) as T;
}

export async function promptMultiSelect<T extends string>(options: {
  message: string;
  options: Array<{ value: T; label: string; hint?: string }>;
  required?: boolean;
  initialValues?: T[];
}): Promise<T[]> {
  const result = await p.multiselect(options as Parameters<typeof p.multiselect>[0]);
  return unwrapPrompt(result) as T[];
}
