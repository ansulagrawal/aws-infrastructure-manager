import type { ConfigManager } from '../config/config-manager.js';
import type { DeploymentManifest, ManagedResourceRef } from '../config/schemas/index.js';
import { SafetyViolationError } from '../utils/errors.js';

export interface DeletionSafetyReport {
  targetResourceId: string;
  isShared: boolean;
  knownDependents: string[];
  canDeleteSafely: boolean;
  warnings: string[];
  recommendedRetainLogicalIds: string[];
}

export class DeletionSafetyEngine {
  constructor(private readonly configManager: ConfigManager) {}

  public analyzeResourceDeletion(options: {
    resourceId: string;
    accountId: string;
    region: string;
    currentApplicationKey?: string;
  }): DeletionSafetyReport {
    const sharedEntries = this.configManager.listSharedResources();
    const match = sharedEntries.find(
      (s) =>
        s.resourceId === options.resourceId &&
        s.accountId === options.accountId &&
        s.region === options.region,
    );

    const otherDependents = (match?.dependents ?? []).filter(
      (d) => d !== options.currentApplicationKey,
    );

    const warnings: string[] = [];
    if (otherDependents.length > 0) {
      warnings.push(
        `Shared resource ${options.resourceId} is actively used by other applications: ${otherDependents.join(', ')}.`,
      );
    }

    return {
      targetResourceId: options.resourceId,
      isShared: Boolean(match) || otherDependents.length > 0,
      knownDependents: otherDependents,
      canDeleteSafely: otherDependents.length === 0,
      warnings,
      recommendedRetainLogicalIds: [],
    };
  }

  public analyzeManifestDeletion(manifest: DeploymentManifest): {
    deletableResources: ManagedResourceRef[];
    sharedResourcesToRetain: Array<{ resource: ManagedResourceRef; otherDependents: string[] }>;
    statefulResources: ManagedResourceRef[];
  } {
    const appKey = `${manifest.environment}/${manifest.applicationName}`;
    const deletableResources: ManagedResourceRef[] = [];
    const sharedResourcesToRetain: Array<{
      resource: ManagedResourceRef;
      otherDependents: string[];
    }> = [];
    const statefulResources: ManagedResourceRef[] = [];

    for (const res of manifest.resources) {
      const report = this.analyzeResourceDeletion({
        resourceId: res.id,
        accountId: manifest.accountId,
        region: manifest.region,
        currentApplicationKey: appKey,
      });

      if (res.ownership === 'reused-external' || res.shared || !report.canDeleteSafely) {
        sharedResourcesToRetain.push({
          resource: res,
          otherDependents: report.knownDependents,
        });
        continue;
      }

      if (res.type === 'rds' || res.type === 's3' || res.type === 'secrets-manager') {
        statefulResources.push(res);
      }
      deletableResources.push(res);
    }

    return {
      deletableResources,
      sharedResourcesToRetain,
      statefulResources,
    };
  }

  public assertNotSharedWithOtherApps(options: {
    resourceId: string;
    accountId: string;
    region: string;
    currentApplicationKey?: string;
  }): void {
    const report = this.analyzeResourceDeletion(options);
    if (!report.canDeleteSafely) {
      throw new SafetyViolationError(
        `Refusing automatic deletion of shared resource '${options.resourceId}'. Dependent applications: ${report.knownDependents.join(', ')}.`,
        'Detach or delete dependent applications first, or choose "Retain resource" instead.',
      );
    }
  }
}
