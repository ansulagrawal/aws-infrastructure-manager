import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import YAML from 'yaml';
import { AwsInfraError } from '../utils/errors.js';
import { parseWithSchema, redactSensitiveData } from '../utils/validation.js';
import {
  type AppSettings,
  type DefaultsConfig,
  type DeploymentManifest,
  defaultsConfigSchema,
  deploymentManifestSchema,
  type OperationRecord,
  operationRecordSchema,
  type SharedResourceEntry,
  settingsSchema,
  sharedResourceEntrySchema,
} from './schemas/index.js';

export type BlueprintCategory = 'applications' | 'ec2' | 'rds' | 's3';

export class ConfigManager {
  public readonly rootDir: string;

  constructor(rootDir?: string) {
    this.rootDir =
      rootDir ??
      process.env['AWS_INFRA_MANAGER_HOME'] ??
      join(homedir(), '.aws-infrastructure-manager');
  }

  public getPaths() {
    return {
      root: this.rootDir,
      config: join(this.rootDir, 'config'),
      settingsFile: join(this.rootDir, 'config', 'settings.yaml'),
      defaultsFile: join(this.rootDir, 'config', 'defaults.yaml'),
      sharedResourcesFile: join(this.rootDir, 'config', 'shared-resources.yaml'),
      profiles: join(this.rootDir, 'profiles'),
      blueprints: join(this.rootDir, 'blueprints'),
      deployments: join(this.rootDir, 'deployments'),
      history: join(this.rootDir, 'history'),
      logs: join(this.rootDir, 'logs'),
      backups: join(this.rootDir, 'backups'),
      cache: join(this.rootDir, 'cache'),
    };
  }

  public ensureInitialized(): void {
    const paths = this.getPaths();
    const dirs = [
      paths.root,
      paths.config,
      paths.profiles,
      paths.blueprints,
      join(paths.blueprints, 'applications'),
      join(paths.blueprints, 'ec2'),
      join(paths.blueprints, 'rds'),
      join(paths.blueprints, 's3'),
      paths.deployments,
      join(paths.deployments, 'production'),
      join(paths.deployments, 'staging'),
      join(paths.deployments, 'development'),
      join(paths.deployments, 'sandbox'),
      paths.history,
      paths.logs,
      paths.backups,
      paths.cache,
    ];

    for (const dir of dirs) {
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
    }

    if (!existsSync(paths.settingsFile)) {
      this.saveSettings(settingsSchema.parse({}));
    }
    if (!existsSync(paths.defaultsFile)) {
      this.saveDefaults(defaultsConfigSchema.parse({}));
    }
    if (!existsSync(paths.sharedResourcesFile)) {
      this.writeYamlSafe(paths.sharedResourcesFile, { sharedResources: [] });
    }
  }

  public writeYamlSafe(filePath: string, data: unknown): void {
    const parent = join(filePath, '..');
    if (!existsSync(parent)) {
      mkdirSync(parent, { recursive: true, mode: 0o700 });
    }
    const sanitized = redactSensitiveData(data);
    const content = YAML.stringify(sanitized, { indent: 2 });
    writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems
    }
  }

  public readYamlSafe<T = unknown>(filePath: string): T {
    if (!existsSync(filePath)) {
      throw new AwsInfraError(`Configuration file not found: ${filePath}`, 'CONFIG_ERROR');
    }
    const raw = readFileSync(filePath, 'utf8');
    return YAML.parse(raw) as T;
  }

  public loadSettings(): AppSettings {
    this.ensureInitialized();
    const raw = this.readYamlSafe(this.getPaths().settingsFile);
    return parseWithSchema(settingsSchema, raw ?? {}, 'settings.yaml');
  }

  public saveSettings(settings: AppSettings): void {
    const validated = parseWithSchema(settingsSchema, settings, 'settings.yaml');
    this.writeYamlSafe(this.getPaths().settingsFile, validated);
  }

  public loadDefaults(): DefaultsConfig {
    this.ensureInitialized();
    const raw = this.readYamlSafe(this.getPaths().defaultsFile);
    return parseWithSchema(defaultsConfigSchema, raw ?? {}, 'defaults.yaml');
  }

  public saveDefaults(defaults: DefaultsConfig): void {
    const validated = parseWithSchema(defaultsConfigSchema, defaults, 'defaults.yaml');
    this.writeYamlSafe(this.getPaths().defaultsFile, validated);
  }

  public saveDeployment(manifest: DeploymentManifest): string {
    this.ensureInitialized();
    const validated = parseWithSchema(deploymentManifestSchema, manifest, 'deployment manifest');
    const envDir = join(this.getPaths().deployments, validated.environment);
    const filePath = join(envDir, `${validated.applicationName}.yaml`);
    if (existsSync(filePath)) {
      const backupPath = join(
        this.getPaths().backups,
        `${validated.environment}-${validated.applicationName}-${Date.now()}.yaml`,
      );
      copyFileSync(filePath, backupPath);
    }
    this.writeYamlSafe(filePath, validated);
    return filePath;
  }

  public loadDeployment(environment: string, applicationName: string): DeploymentManifest | null {
    this.ensureInitialized();
    const filePath = join(this.getPaths().deployments, environment, `${applicationName}.yaml`);
    if (!existsSync(filePath)) return null;
    const raw = this.readYamlSafe(filePath);
    return parseWithSchema(deploymentManifestSchema, raw, basename(filePath));
  }

  public listDeployments(environment?: string): DeploymentManifest[] {
    this.ensureInitialized();
    const envs = environment ? [environment] : ['production', 'staging', 'development', 'sandbox'];
    const manifests: DeploymentManifest[] = [];
    for (const env of envs) {
      const dir = join(this.getPaths().deployments, env);
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir)) {
        if (!entry.endsWith('.yaml') && !entry.endsWith('.yml')) continue;
        try {
          const raw = this.readYamlSafe(join(dir, entry));
          manifests.push(parseWithSchema(deploymentManifestSchema, raw, entry));
        } catch {
          // Skip invalid files when listing
        }
      }
    }
    return manifests.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  public listSharedResources(): SharedResourceEntry[] {
    this.ensureInitialized();
    const raw = this.readYamlSafe<{ sharedResources?: unknown[] }>(
      this.getPaths().sharedResourcesFile,
    );
    const items = raw?.sharedResources ?? [];
    return items.map((item) => parseWithSchema(sharedResourceEntrySchema, item, 'shared-resource'));
  }

  public registerSharedResource(entry: SharedResourceEntry): void {
    const validated = parseWithSchema(sharedResourceEntrySchema, entry, 'shared-resource');
    const existing = this.listSharedResources();
    const idx = existing.findIndex(
      (item) =>
        item.resourceId === validated.resourceId &&
        item.accountId === validated.accountId &&
        item.region === validated.region,
    );
    if (idx >= 0) {
      const prev = existing[idx]!;
      const mergedDeps = Array.from(new Set([...prev.dependents, ...validated.dependents]));
      existing[idx] = { ...prev, ...validated, dependents: mergedDeps };
    } else {
      existing.push(validated);
    }
    this.writeYamlSafe(this.getPaths().sharedResourcesFile, { sharedResources: existing });
  }

  public removeSharedDependent(
    resourceId: string,
    accountId: string,
    region: string,
    dependentId: string,
  ): void {
    const existing = this.listSharedResources();
    const updated = existing.map((item) => {
      if (
        item.resourceId === resourceId &&
        item.accountId === accountId &&
        item.region === region
      ) {
        return {
          ...item,
          dependents: item.dependents.filter((d) => d !== dependentId),
        };
      }
      return item;
    });
    this.writeYamlSafe(this.getPaths().sharedResourcesFile, { sharedResources: updated });
  }

  public appendOperationHistory(record: OperationRecord): string {
    this.ensureInitialized();
    const validated = parseWithSchema(operationRecordSchema, record, 'operation-record');
    const dateKey = validated.timestamp.slice(0, 10);
    const filePath = join(this.getPaths().history, `${dateKey}.jsonl`);
    const redacted = redactSensitiveData(validated);
    const line = `${JSON.stringify(redacted)}\n`;
    const current = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
    writeFileSync(filePath, current + line, { encoding: 'utf8', mode: 0o600 });
    return filePath;
  }

  public listOperationHistory(filters?: {
    resourceType?: string;
    resourceId?: string;
    datePrefix?: string;
    accountId?: string;
    limit?: number;
  }): OperationRecord[] {
    this.ensureInitialized();
    const historyDir = this.getPaths().history;
    if (!existsSync(historyDir)) return [];
    const files = readdirSync(historyDir)
      .filter((f) => f.endsWith('.jsonl'))
      .sort()
      .reverse();

    const records: OperationRecord[] = [];
    for (const file of files) {
      if (filters?.datePrefix && !file.startsWith(filters.datePrefix)) continue;
      const lines = readFileSync(join(historyDir, file), 'utf8')
        .split('\n')
        .filter((l) => l.trim().length > 0);
      for (const line of lines) {
        try {
          const parsed = operationRecordSchema.parse(JSON.parse(line));
          if (filters?.resourceType && parsed.resourceType !== filters.resourceType) continue;
          if (filters?.resourceId && parsed.resourceId !== filters.resourceId) continue;
          if (filters?.accountId && parsed.accountId !== filters.accountId) continue;
          records.push(parsed);
        } catch {
          // Ignore malformed log line
        }
      }
    }

    records.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    return filters?.limit ? records.slice(0, filters.limit) : records;
  }

  public exportConfigurationBundle(destinationPath: string): void {
    this.ensureInitialized();
    const bundle = {
      exportedAt: new Date().toISOString(),
      settings: this.loadSettings(),
      defaults: this.loadDefaults(),
      sharedResources: this.listSharedResources(),
      deployments: this.listDeployments(),
    };
    this.writeYamlSafe(destinationPath, bundle);
  }
}
