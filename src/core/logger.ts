import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pino, { type Logger as PinoLogger } from 'pino';
import type { ConfigManager } from '../config/config-manager.js';
import type { OperationRecord } from '../config/schemas/index.js';
import { redactSensitiveData } from '../utils/validation.js';
import { JobProgressStore } from './step-tracker.js';

export type ServerLogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug';

export interface ServerLogEntry {
  seq: number;
  timestamp: string;
  level: ServerLogLevel;
  message: string;
  data?: Record<string, unknown>;
}

const LEVEL_RANK: Record<ServerLogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  fatal: 50,
};

export type ServerLogListener = (entry: ServerLogEntry) => void;

export class AppLogger {
  private readonly logger: PinoLogger;
  private readonly logFilePath: string;
  private level: ServerLogLevel;
  private consoleLogging: boolean;
  private seq = 0;
  private readonly buffer: ServerLogEntry[] = [];
  private readonly maxBufferSize = 500;
  private readonly listeners = new Set<ServerLogListener>();
  public readonly jobs: JobProgressStore;

  constructor(
    private readonly configManager: ConfigManager,
    level?: ServerLogLevel,
    options?: { consoleLogging?: boolean },
  ) {
    this.configManager.ensureInitialized();
    const settings = this.configManager.loadSettings();
    this.level = level ?? settings.logLevel ?? 'info';
    this.consoleLogging =
      options?.consoleLogging ??
      (process.env['VITEST'] ? false : (settings.consoleLogging ?? true));

    this.logFilePath = join(this.configManager.getPaths().logs, 'aws-infra-manager.log');
    this.logger = pino(
      {
        level: this.level,
        redact: {
          paths: [
            'password',
            'secret',
            'token',
            'apiKey',
            'viteApiKey',
            'accessKeyId',
            'secretAccessKey',
            'sessionToken',
            '*.password',
            '*.secretAccessKey',
            '*.sessionToken',
            '*.token',
          ],
          censor: '[REDACTED]',
        },
      },
      pino.destination({ dest: this.logFilePath, sync: Boolean(process.env['VITEST']) }),
    );

    this.loadTailFromDisk(80);
    this.jobs = new JobProgressStore(this);
  }

  private loadTailFromDisk(maxLines: number): void {
    try {
      if (!existsSync(this.logFilePath)) return;
      const lines = readFileSync(this.logFilePath, 'utf8')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .slice(-maxLines);

      const levelFromNum = (n?: number): ServerLogLevel =>
        n && n >= 60
          ? 'fatal'
          : n && n >= 50
            ? 'error'
            : n && n >= 40
              ? 'warn'
              : n && n >= 30
                ? 'info'
                : 'debug';

      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const { level: rawLvl, time, msg, pid: _pid, hostname: _host, ...rest } = parsed;
          this.seq += 1;
          this.buffer.push({
            seq: this.seq,
            timestamp:
              typeof time === 'number' ? new Date(time).toISOString() : new Date().toISOString(),
            level: levelFromNum(typeof rawLvl === 'number' ? rawLvl : undefined),
            message: String(msg ?? ''),
            data:
              Object.keys(rest).length > 0
                ? (redactSensitiveData(rest) as Record<string, unknown>)
                : undefined,
          });
        } catch {
          // Skip non-JSON line
        }
      }
    } catch {
      // Ignore startup log tail failures
    }
  }

  public getLogFilePath(): string {
    return this.logFilePath;
  }

  public getLevel(): ServerLogLevel {
    return this.level;
  }

  public setLevel(next: ServerLogLevel): void {
    this.level = next;
    this.logger.level = next;
  }

  public isConsoleLogging(): boolean {
    return this.consoleLogging;
  }

  public setConsoleLogging(enabled: boolean): void {
    this.consoleLogging = enabled;
  }

  public subscribe(listener: ServerLogListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getRecentLogs(options?: {
    sinceSeq?: number;
    limit?: number;
    level?: ServerLogLevel | 'all';
    search?: string;
  }): {
    entries: ServerLogEntry[];
    latestSeq: number;
    level: ServerLogLevel;
    consoleLogging: boolean;
    logFilePath: string;
  } {
    const sinceSeq = options?.sinceSeq ?? 0;
    const minLevel = options?.level && options.level !== 'all' ? LEVEL_RANK[options.level] : 0;
    const q = options?.search?.trim().toLowerCase() ?? '';
    const limit = Math.max(1, Math.min(options?.limit ?? 200, 500));

    const filtered = this.buffer.filter((entry) => {
      if (entry.seq <= sinceSeq) return false;
      if (LEVEL_RANK[entry.level] < minLevel) return false;
      if (q) {
        const hay =
          `${entry.message} ${entry.data ? JSON.stringify(entry.data) : ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return {
      entries: filtered.slice(-limit),
      latestSeq: this.seq,
      level: this.level,
      consoleLogging: this.consoleLogging,
      logFilePath: this.logFilePath,
    };
  }

  public clearBuffer(): void {
    this.buffer.length = 0;
  }

  private emitEntry(level: ServerLogLevel, msg: string, data?: Record<string, unknown>): void {
    if (LEVEL_RANK[level] < LEVEL_RANK[this.level]) {
      return;
    }

    const sanitizedData = data ? (redactSensitiveData(data) as Record<string, unknown>) : undefined;
    this.seq += 1;
    const entry: ServerLogEntry = {
      seq: this.seq,
      timestamp: new Date().toISOString(),
      level,
      message: msg,
      ...(sanitizedData && Object.keys(sanitizedData).length > 0 ? { data: sanitizedData } : {}),
    };

    this.buffer.push(entry);
    if (this.buffer.length > this.maxBufferSize) {
      this.buffer.shift();
    }

    if (this.consoleLogging) {
      const timeOnly = entry.timestamp.slice(11, 23);
      const tag = level.toUpperCase().padEnd(5, ' ');
      const suffix = entry.data?.['progress'] ? ` [${entry.data['progress']}]` : '';
      const errDetail = entry.level === 'error' && entry.data?.['error'] ? '' : '';
      const line = `[${timeOnly}] ${tag}${suffix} ${msg}${errDetail}\n`;
      if (level === 'error' || level === 'fatal') {
        process.stderr.write(line);
      } else {
        process.stdout.write(line);
      }
    }

    for (const listener of this.listeners) {
      try {
        listener(entry);
      } catch {
        // Ignore broken listener
      }
    }
  }

  public info(msg: string, data?: Record<string, unknown>): void {
    const clean = data ? (redactSensitiveData(data) as Record<string, unknown>) : {};
    this.logger.info(clean, msg);
    this.emitEntry('info', msg, clean);
  }

  public warn(msg: string, data?: Record<string, unknown>): void {
    const clean = data ? (redactSensitiveData(data) as Record<string, unknown>) : {};
    this.logger.warn(clean, msg);
    this.emitEntry('warn', msg, clean);
  }

  public error(msg: string, data?: Record<string, unknown>): void {
    const clean = data ? (redactSensitiveData(data) as Record<string, unknown>) : {};
    this.logger.error(clean, msg);
    this.emitEntry('error', msg, clean);
  }

  public debug(msg: string, data?: Record<string, unknown>): void {
    const clean = data ? (redactSensitiveData(data) as Record<string, unknown>) : {};
    this.logger.debug(clean, msg);
    this.emitEntry('debug', msg, clean);
  }

  public recordOperation(entry: Omit<OperationRecord, 'id' | 'timestamp'>): OperationRecord {
    const record: OperationRecord = {
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      ...entry,
    };
    this.configManager.appendOperationHistory(record);
    const logFn = record.status === 'failed' ? this.error.bind(this) : this.info.bind(this);
    logFn(
      `Operation ${record.operation} ${record.status} (${record.resourceType}: ${record.resourceId})${record.errorDetails ? ` — ${record.errorDetails}` : ''}`,
      {
        operationId: record.id,
        resourceType: record.resourceType,
        resourceId: record.resourceId,
        operation: record.operation,
        status: record.status,
        region: record.region,
        ...(record.errorDetails ? { error: record.errorDetails } : {}),
      },
    );
    return record;
  }
}
