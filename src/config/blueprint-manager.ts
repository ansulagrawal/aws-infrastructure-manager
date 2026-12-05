import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { AwsInfraError } from '../utils/errors.js';
import { parseWithSchema, redactSensitiveData } from '../utils/validation.js';
import type { BlueprintCategory, ConfigManager } from './config-manager.js';
import { type ApplicationBlueprint, applicationBlueprintSchema } from './schemas/index.js';

export class BlueprintManager {
  constructor(private readonly configManager: ConfigManager) {}

  private getCategoryDir(category: BlueprintCategory): string {
    this.configManager.ensureInitialized();
    return join(this.configManager.getPaths().blueprints, category);
  }

  public saveApplicationBlueprint(name: string, blueprint: ApplicationBlueprint): string {
    const validated = parseWithSchema(applicationBlueprintSchema, blueprint, `blueprint ${name}`);
    const filePath = join(this.getCategoryDir('applications'), `${name}.yaml`);
    this.configManager.writeYamlSafe(filePath, redactSensitiveData(validated));
    return filePath;
  }

  public loadApplicationBlueprint(name: string): ApplicationBlueprint {
    const filePath = join(this.getCategoryDir('applications'), `${name}.yaml`);
    if (!existsSync(filePath)) {
      throw new AwsInfraError(`Application blueprint '${name}' not found`, 'CONFIG_ERROR');
    }
    const raw = this.configManager.readYamlSafe(filePath);
    return parseWithSchema(applicationBlueprintSchema, raw, `blueprint ${name}`);
  }

  public listBlueprints(category: BlueprintCategory = 'applications'): string[] {
    const dir = this.getCategoryDir(category);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
      .map((f) => f.replace(/\.ya?ml$/, ''))
      .sort();
  }

  public cloneApplicationBlueprint(sourceName: string, targetName: string): string {
    const source = this.loadApplicationBlueprint(sourceName);
    const cloned: ApplicationBlueprint = {
      ...source,
      application: {
        ...source.application,
        name: targetName,
      },
    };
    return this.saveApplicationBlueprint(targetName, cloned);
  }

  public importApplicationBlueprint(
    sourceFilePath: string,
    name?: string,
  ): { name: string; path: string } {
    if (!existsSync(sourceFilePath)) {
      throw new AwsInfraError(`Blueprint source file not found: ${sourceFilePath}`, 'CONFIG_ERROR');
    }
    const rawText = readFileSync(sourceFilePath, 'utf8');
    const parsed = YAML.parse(rawText);
    const validated = parseWithSchema(applicationBlueprintSchema, parsed, sourceFilePath);
    const blueprintName = name ?? validated.application.name;
    const savedPath = this.saveApplicationBlueprint(blueprintName, validated);
    return { name: blueprintName, path: savedPath };
  }

  public exportApplicationBlueprint(name: string, targetFilePath: string): void {
    const blueprint = this.loadApplicationBlueprint(name);
    this.configManager.writeYamlSafe(targetFilePath, blueprint);
  }

  public validateBlueprintObject(data: unknown): ApplicationBlueprint {
    return parseWithSchema(applicationBlueprintSchema, data, 'application blueprint');
  }
}
