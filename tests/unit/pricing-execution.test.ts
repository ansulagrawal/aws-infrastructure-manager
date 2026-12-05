import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PricingProvider } from '../../src/aws/providers/pricing-provider.js';
import { ConfigManager } from '../../src/config/config-manager.js';
import type { AwsSession } from '../../src/core/aws-session.js';
import { ExecutionEngine } from '../../src/core/execution-engine.js';
import { AppLogger } from '../../src/core/logger.js';
import { classifyAwsError } from '../../src/utils/errors.js';

describe('Phase 10 Pricing, Audit History & Error Classification', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'aws-mgr-exec-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('parses AWS Pricing API responses and falls back to N/A without inventing prices', async () => {
    const mockPricingOk = {
      send: vi.fn(async () => ({
        PriceList: [
          JSON.stringify({
            terms: {
              OnDemand: {
                offer1: {
                  priceDimensions: {
                    dim1: { pricePerUnit: { USD: '0.0104' } },
                  },
                },
              },
            },
          }),
        ],
      })),
    };
    const p1 = new PricingProvider(mockPricingOk as never);
    const est = await p1.estimateEc2MonthlyCost({
      instanceType: 't3.micro',
      region: 'us-east-1',
      instanceCount: 2,
    });
    expect(est.source).toBe('aws-pricing-api');
    expect(est.hourlyUsd).toBeCloseTo(0.0208, 4);
    expect(est.monthlyUsd).toBeCloseTo(0.0208 * 730, 2);

    const mockPricingFail = {
      send: vi.fn(async () => {
        throw new Error('AccessDenied');
      }),
    };
    const p2 = new PricingProvider(mockPricingFail as never);
    const fallback = await p2.estimateEc2MonthlyCost({
      instanceType: 't3.micro',
      region: 'us-east-1',
    });
    expect(fallback.source).toBe('unavailable');
    expect(fallback.monthlyUsd).toBeNull();
  });

  it('records operation history directly via ExecutionEngine with mocked session', async () => {
    const cfg = new ConfigManager(tempDir);
    const logger = new AppLogger(cfg, 'info');
    const mockSession = {
      requireActive: () => ({
        accountId: '123456789012',
        arn: 'arn:aws:iam::123456789012:user/dev',
        userId: 'AIDA123',
        region: 'ap-south-1',
        authMethod: 'named-profile',
        credentials: async () => ({ accessKeyId: 'a', secretAccessKey: 'b' }),
      }),
    } as unknown as AwsSession;

    const engine = new ExecutionEngine(mockSession, logger);
    await engine.execute({
      operation: 'CreateRdsDatabase',
      resourceType: 'rds',
      resourceId: 'prod-db',
      changesSummary: {
        password: 'plain-text-should-be-redacted',
        secretArn: 'arn:aws:secretsmanager:x',
      },
      fn: async () => 'ok',
    });

    const records = cfg.listOperationHistory({ resourceType: 'rds' });
    expect(records).toHaveLength(1);
    expect(records[0]?.status).toBe('succeeded');
    const summary = (records[0]?.changesSummary ?? {}) as Record<string, unknown>;
    expect(summary['password']).toBe('[REDACTED]');
    expect(summary['secretArn']).toBe('arn:aws:secretsmanager:x');
  });

  it('classifies AWS permission, throttling, conflict, and not-found errors', () => {
    expect(classifyAwsError({ name: 'AccessDeniedException', message: 'denied' }).code).toBe(
      'AWS_PERMISSION_ERROR',
    );
    expect(classifyAwsError({ name: 'ThrottlingException', message: 'slow down' }).code).toBe(
      'AWS_THROTTLING',
    );
    expect(classifyAwsError({ name: 'BucketAlreadyExists', message: 'taken' }).code).toBe(
      'AWS_CONFLICT',
    );
    expect(classifyAwsError({ name: 'NoSuchBucket', message: 'missing' }).code).toBe(
      'AWS_NOT_FOUND',
    );
  });
});
