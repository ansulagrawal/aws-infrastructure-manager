import pino, { Logger as PinoLogger } from 'pino';
import { join } from 'node:path';
import { ConfigManager } from '../config/config-manager.js';
import { redactSensitiveData } from '../utils/validation.js';
import { OperationRecord } from '../config/schemas/index.js';
import { randomUUID } from 'node:crypto';

export class AppLogger {
  private readonly logger: PinoLogger;

  constructor(private readonly configManager: ConfigManager, level = 'info') {
    this.configManager.ensureInitialized();
    const logFile = join(this.configManager.getPaths().logs, 'aws-infra-manager.log');
    this.logger = pino(
      {
        level,
        redact: {
          paths: [
            'password',
            'secret',
            'accessKeyId',
            'secretAccessKey',
            'sessionToken',
            '*.password',
            '*.secretAccessKey',
            '*.sessionToken',
          ],
          censor: '[REDACTED]',
        },
      },
      pino.destination({ dest: logFile, sync: false }),
    );
  }

  public info(msg: string, data?: Record<string, unknown>): void {
    this.logger.info(data ? redactSensitiveData(data) : {}, msg);
  }

  public warn(msg: string, data?: Record<string, unknown>): void {
    this.logger.warn(data ? redactSensitiveData(data) : {}, msg);
  }

  public error(msg: string, data?: Record<string, unknown>): void {
    this.logger.error(data ? redactSensitiveData(data) : {}, msg);
  }

  public debug(msg: string, data?: Record<string, unknown>): void {
    this.logger.debug(data ? redactSensitiveData(data) : {}, msg);
  }

  public recordOperation(entry: Omit<OperationRecord, 'id' | 'timestamp'>): OperationRecord {
    const record: OperationRecord = {
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      ...entry,
    };
    this.configManager.appendOperationHistory(record);
    this.info('Operation recorded', {
      operationId: record.id,
      resourceType: record.resourceType,
      resourceId: record.resourceId,
      operation: record.operation,
      status: record.status,
    });
    return record;
  }
}
