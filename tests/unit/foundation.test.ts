import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BlueprintManager } from '../../src/config/blueprint-manager.js';
import { ConfigManager } from '../../src/config/config-manager.js';
import { AccountManager } from '../../src/core/account-manager.js';
import { CredentialManager } from '../../src/core/credential-manager.js';
import { RegionManager } from '../../src/core/region-manager.js';
import { redactSensitiveData } from '../../src/utils/validation.js';

describe('Phase 1 Foundation', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'aws-mgr-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('initializes local directory layout and persists redacted YAML configs', () => {
    const cfg = new ConfigManager(tempDir);
    cfg.ensureInitialized();

    expect(existsSync(join(tempDir, 'config', 'settings.yaml'))).toBe(true);
    expect(existsSync(join(tempDir, 'config', 'defaults.yaml'))).toBe(true);
    expect(existsSync(join(tempDir, 'blueprints', 'applications'))).toBe(true);
    expect(existsSync(join(tempDir, 'deployments', 'production'))).toBe(true);

    const outPath = join(tempDir, 'config', 'redacted-test.yaml');
    cfg.writeYamlSafe(outPath, {
      bucketName: 'my-bucket',
      password: 'super-secret-password',
      secretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:db-pass',
      nested: { accessKeyId: 'AKIAEXAMPLE', sessionToken: 'tok' },
    });

    const content = readFileSync(outPath, 'utf8');
    expect(content).not.toContain('super-secret-password');
    expect(content).not.toContain('AKIAEXAMPLE');
    expect(content).toContain('[REDACTED]');
    expect(content).toContain('arn:aws:secretsmanager:us-east-1:123456789012:secret:db-pass');
  });

  it('validates and manages application blueprints without allowing secrets', () => {
    const cfg = new ConfigManager(tempDir);
    const bpMgr = new BlueprintManager(cfg);

    const bp = bpMgr.validateBlueprintObject({
      application: { name: 'acme-api', environment: 'production', region: 'ap-south-1' },
      network: {
        useExistingVpc: true,
        vpcId: 'vpc-12345678',
        alb: {
          enabled: true,
          scheme: 'internet-facing',
          listeners: [{ port: 443, protocol: 'HTTPS', action: 'forward', certificate: 'existing' }],
        },
      },
      compute: {
        type: 'ecs-fargate',
        image: { repository: 'acme-api', tag: 'latest' },
        cpu: 512,
        memory: 1024,
        desiredCount: 2,
        containerPort: 3000,
      },
      database: { enabled: true, engine: 'postgres', instanceClass: 'db.t4g.medium' },
      storage: { enabled: true, bucketName: 'acme-api-assets' },
    });

    const saved = bpMgr.saveApplicationBlueprint('acme-api', bp);
    expect(existsSync(saved)).toBe(true);
    expect(bpMgr.listBlueprints('applications')).toContain('acme-api');

    bpMgr.cloneApplicationBlueprint('acme-api', 'acme-api-staging');
    const cloned = bpMgr.loadApplicationBlueprint('acme-api-staging');
    expect(cloned.application.name).toBe('acme-api-staging');
  });

  it('keeps temporary credentials in memory only and never exposes them', async () => {
    const credMgr = new CredentialManager();
    const res = credMgr.setInMemoryTemporaryCredentials({
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      sessionToken: 'FwoGZXIvYXdzEBYa...',
    });

    expect(res.authMethod).toBe('temporary-memory');
    const resolved = await res.provider();
    expect(resolved.accessKeyId).toBe('AKIAIOSFODNN7EXAMPLE');

    credMgr.clearInMemoryCredentials();
    await expect(res.provider()).rejects.toThrow(/cleared/);
  });

  it('verifies STS identity and prevents silent account switching', async () => {
    const acctMgr = new AccountManager();
    const mockSts = {
      send: async () => ({
        Account: '123456789012',
        Arn: 'arn:aws:iam::123456789012:user/admin',
        UserId: 'AIDAIOSFODNN7EXAMPLE',
      }),
    };

    const identity = await acctMgr.verifyIdentity(
      async () => ({ accessKeyId: 'a', secretAccessKey: 'b' }),
      'us-east-1',
      mockSts as never,
    );
    expect(identity.accountId).toBe('123456789012');

    acctMgr.setActiveAccount('123456789012');
    expect(() => acctMgr.setActiveAccount('999999999999', false)).toThrow(
      /Unexpected AWS account switch/,
    );
    expect(() => acctMgr.assertExpectedAccount('999999999999')).toThrow(/account mismatch/);
    acctMgr.setActiveAccount('999999999999', true);
    expect(acctMgr.getLockedAccountId()).toBe('999999999999');
  });

  it('validates regions and redacts sensitive fields', () => {
    const rm = new RegionManager('ap-south-1');
    expect(rm.getRegion()).toBe('ap-south-1');
    expect(() => rm.setRegion('invalid-region')).toThrow();

    const redacted = redactSensitiveData({
      dbPassword: 'abc',
      secretArn: 'arn:aws:secretsmanager:x',
    });
    expect(redacted.dbPassword).toBe('[REDACTED]');
    expect(redacted.secretArn).toBe('arn:aws:secretsmanager:x');
  });
});
