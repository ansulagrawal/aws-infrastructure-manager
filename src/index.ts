#!/usr/bin/env bun
import { readFileSync } from 'node:fs';
import chalk from 'chalk';
import YAML from 'yaml';
import { AwsInfrastructureManagerApp } from './cli/app.js';
import { BlueprintManager } from './config/blueprint-manager.js';
import { ConfigManager } from './config/config-manager.js';
import { buildBlueprintDependencyGraph } from './deployments/stack-planner.js';
import { formatErrorMessage } from './utils/errors.js';

export interface CliFlags {
  help: boolean;
  version: boolean;
  profile?: string;
  region?: string;
  validateBlueprintPath?: string;
}

export function parseCliArgs(argv: string[]): CliFlags {
  const flags: CliFlags = { help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') flags.help = true;
    else if (arg === '--version' || arg === '-v') flags.version = true;
    else if ((arg === '--profile' || arg === '-p') && argv[i + 1]) {
      flags.profile = argv[++i];
    } else if ((arg === '--region' || arg === '-r') && argv[i + 1]) {
      flags.region = argv[++i];
    } else if (arg === '--validate-blueprint' && argv[i + 1]) {
      flags.validateBlueprintPath = argv[++i];
    }
  }
  return flags;
}

function printHelp(): void {
  console.log(`
${chalk.bold.cyan('AWS Infrastructure Manager CLI')}
Local-only AWS infrastructure management using AWS SDK v3 and CloudFormation.

${chalk.bold('Usage:')}
  bun run dev [options]

${chalk.bold('Options:')}
  -p, --profile <name>           Use a specific AWS named or SSO profile on startup
  -r, --region <region>          Set active AWS region on startup (e.g. ap-south-1)
  --validate-blueprint <path>    Validate a YAML blueprint file and print its dependency plan (offline)
  -v, --version                  Show CLI version
  -h, --help                     Show this help message
`);
}

async function main(): Promise<void> {
  const flags = parseCliArgs(process.argv.slice(2));

  if (flags.help) {
    printHelp();
    return;
  }

  if (flags.version) {
    console.log('aws-infrastructure-manager v1.0.0');
    return;
  }

  if (flags.validateBlueprintPath) {
    try {
      const cfg = new ConfigManager();
      const bpMgr = new BlueprintManager(cfg);
      const raw = YAML.parse(readFileSync(flags.validateBlueprintPath, 'utf8'));
      const validated = bpMgr.validateBlueprintObject(raw);
      const graph = buildBlueprintDependencyGraph(validated);
      console.log(
        chalk.green(
          `Blueprint valid: ${validated.application.name} (${validated.application.environment})`,
        ),
      );
      console.log('\n' + graph.renderAsciiPlan() + '\n');
      return;
    } catch (err) {
      console.error(chalk.red(formatErrorMessage(err)));
      process.exit(1);
    }
  }

  const app = new AwsInfrastructureManagerApp(undefined, {
    initialProfile: flags.profile,
    initialRegion: flags.region,
  });
  await app.run();
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('Fatal error starting AWS Infrastructure Manager:', err);
    process.exit(1);
  });
}
