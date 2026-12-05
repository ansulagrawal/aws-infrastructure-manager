#!/usr/bin/env bun
import chalk from 'chalk';
import { AwsClientFactory } from '../aws/clients/client-factory.js';
import { runAuthenticationWizard } from '../cli/auth-wizard.js';
import { BlueprintManager } from '../config/blueprint-manager.js';
import { ConfigManager } from '../config/config-manager.js';
import { AwsSession } from '../core/aws-session.js';
import { AppLogger } from '../core/logger.js';
import { parseCliArgs } from '../index.js';
import { startDashboardServer } from './server.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flags = parseCliArgs(args);
  if (flags.help) {
    console.log(
      'Usage: bun run dashboard [--profile <name>] [--region <region>] [--port <number>]',
    );
    return;
  }
  let port = 4310;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) {
      port = Number(args[++i]) || 4310;
    }
  }

  const configManager = new ConfigManager();
  configManager.ensureInitialized();
  const settings = configManager.loadSettings();
  const session = new AwsSession();
  session.regionManager.setRegion(flags.region ?? settings.defaultRegion);

  const profile = flags.profile ?? settings.defaultProfile;
  try {
    const resolution = profile
      ? await session.credentialsManager.createProfileProvider(
          profile,
          flags.region ?? settings.defaultRegion,
        )
      : session.credentialsManager.createDefaultProvider(flags.region ?? settings.defaultRegion);
    await session.activate(resolution, {
      region: flags.region ?? resolution.inferredRegion ?? settings.defaultRegion,
    });
  } catch {
    await runAuthenticationWizard(session, configManager);
  }

  const clients = new AwsClientFactory(session);
  const blueprintManager = new BlueprintManager(configManager);
  const logger = new AppLogger(configManager, settings.logLevel);
  const handle = await startDashboardServer({
    session,
    clients,
    configManager,
    blueprintManager,
    logger,
    port,
  });
  const active = session.requireActive();

  console.log(chalk.bold.cyan('\nAWS Infrastructure Manager — Full Local Web Control Plane'));
  console.log(`  URL:     ${chalk.green.underline(handle.url)}`);
  console.log(`  Account: ${active.accountId}`);
  console.log(`  Region:  ${active.region}`);
  console.log(chalk.dim('  Bound strictly to 127.0.0.1. Press Ctrl+C to stop.\n'));
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('Failed to start dashboard:', err);
    process.exit(1);
  });
}
