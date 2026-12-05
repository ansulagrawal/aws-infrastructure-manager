import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigManager } from '../../src/config/config-manager.js';
import { ChangePlanner } from '../../src/core/change-planner.js';
import { DeletionSafetyEngine } from '../../src/core/deletion-engine.js';

describe('Phase 9 Update Planner & Safe Deletion', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'aws-mgr-upd-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('classifies infrastructure diffs accurately across restart, replacement, security-sensitive, and destructive', () => {
    const planner = new ChangePlanner();
    const before = {
      network: { vpcId: 'vpc-1' },
      compute: { desiredCount: 2, cpu: 512 },
      security: { publicAccess: false },
      extraTag: 'keep',
    };
    const after = {
      network: { vpcId: 'vpc-2' },
      compute: { desiredCount: 3, cpu: 1024 },
      security: { publicAccess: true },
    };

    const changes = planner.planDiff(before, after);
    const byPath = Object.fromEntries(changes.map((c) => [c.path, c.classification]));

    expect(byPath['network.vpcId']).toBe('requires-replacement');
    expect(byPath['compute.cpu']).toBe('requires-restart');
    expect(byPath['compute.desiredCount']).toBe('in-place');
    expect(byPath['security.publicAccess']).toBe('security-sensitive');
    expect(byPath['extraTag']).toBe('destructive');

    const summary = planner.summarizePlan(changes);
    expect(summary.hasReplacement).toBe(true);
    expect(summary.hasSecuritySensitive).toBe(true);
    expect(summary.hasDestructive).toBe(true);
  });

  it('protects shared resources from deletion when other applications depend on them', () => {
    const cfg = new ConfigManager(tempDir);
    cfg.ensureInitialized();

    cfg.registerSharedResource({
      resourceId: 'vpc-shared-1',
      type: 'vpc',
      accountId: '123456789012',
      region: 'ap-south-1',
      dependents: ['production/acme-api', 'production/billing-worker'],
      registeredAt: new Date().toISOString(),
    });

    const engine = new DeletionSafetyEngine(cfg);

    expect(() =>
      engine.assertNotSharedWithOtherApps({
        resourceId: 'vpc-shared-1',
        accountId: '123456789012',
        region: 'ap-south-1',
        currentApplicationKey: 'production/acme-api',
      }),
    ).toThrow(/Refusing automatic deletion of shared resource/);

    const analysis = engine.analyzeManifestDeletion({
      version: '1.0',
      deploymentId: 'd1',
      applicationName: 'acme-api',
      environment: 'production',
      accountId: '123456789012',
      region: 'ap-south-1',
      orchestrationMode: 'cloudformation',
      status: 'deployed',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      endpoints: {},
      tags: {},
      resources: [
        {
          id: 'vpc-shared-1',
          type: 'vpc',
          ownership: 'reused-external',
          shared: true,
          region: 'ap-south-1',
        },
        {
          id: 'acme-api-service',
          type: 'ecs-service',
          ownership: 'cloudformation-managed',
          shared: false,
          region: 'ap-south-1',
        },
        {
          id: 'acme-api-db',
          type: 'rds',
          ownership: 'cloudformation-managed',
          shared: false,
          region: 'ap-south-1',
        },
      ],
    });

    expect(analysis.sharedResourcesToRetain.map((r) => r.resource.id)).toEqual(['vpc-shared-1']);
    expect(analysis.statefulResources.map((r) => r.id)).toEqual(['acme-api-db']);
    expect(analysis.deletableResources.map((r) => r.id)).toEqual([
      'acme-api-service',
      'acme-api-db',
    ]);
  });
});
