#!/usr/bin/env bun
import chalk from 'chalk';
import { AwsClientFactory } from '../aws/clients/client-factory.js';
import { destroySharedHttpAgents } from '../aws/clients/http-agent.js';
import { runAuthenticationWizard } from '../cli/auth-wizard.js';
import { BlueprintManager } from '../config/blueprint-manager.js';
import { ConfigManager } from '../config/config-manager.js';
import { AwsSession } from '../core/aws-session.js';
import { AppLogger } from '../core/logger.js';
import { parseCliArgs } from '../index.js';
import { CancelledError } from '../utils/errors.js';
import { startDashboardServer } from './server.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flags = parseCliArgs(args);
  if (flags.help) {
    console.log(
      'Usage: bun run dashboard [--profile <name>] [--region <region>] [--port <number>] [--no-auth]',
    );
    return;
  }

  let port = 4310;
  let noAuth = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) {
      port = Number(args[++i]) || 4310;
    } else if (args[i] === '--no-auth') {
      noAuth = true;
    }
  }

  const configManager = new ConfigManager();
  configManager.ensureInitialized();
  const settings = configManager.loadSettings();
  const session = new AwsSession();
  const targetRegion =
    flags.region ??
    process.env['AWS_REGION'] ??
    process.env['AWS_DEFAULT_REGION'] ??
    settings.defaultRegion;
  session.regionManager.setRegion(targetRegion);

  if (!noAuth) {
    const profile = flags.profile ?? process.env['AWS_PROFILE'] ?? settings.defaultProfile;
    try {
      const resolution = profile
        ? await session.credentialsManager.createProfileProvider(profile, targetRegion)
        : session.credentialsManager.createDefaultProvider(targetRegion);
      await session.activate(resolution, {
        region: flags.region ?? resolution.inferredRegion ?? targetRegion,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (process.stdin.isTTY) {
        await runAuthenticationWizard(session, configManager, {
          allowSkipAuth: true,
          startupError: `Automatic AWS credential resolution failed: ${msg}`,
        });
      } else {
        console.warn(
          chalk.yellow(
            `No active AWS session on startup (${msg}). Starting Web Control Plane for browser authentication.`,
          ),
        );
      }
    }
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
  const active = session.getState();

  console.log(chalk.bold.cyan('\nAWS Infrastructure Manager — Full Local Web Control Plane'));
  console.log(`  URL:     ${chalk.green.underline(handle.url)}`);
  console.log(
    `  Account: ${active ? active.accountId : chalk.yellow('Not connected yet (configure AWS Profile or Keys in Browser UI)')}`,
  );
  console.log(`  Region:  ${active ? active.region : session.regionManager.getRegion()}`);
  console.log(chalk.dim('  Bound strictly to 127.0.0.1. Press Ctrl+C to stop.\n'));

  const shutdown = async () => {
    destroySharedHttpAgents();
    await handle.stop().catch(() => {});
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

if (import.meta.main) {
  main().catch((err) => {
    if (err instanceof CancelledError || (err as { code?: string })?.code === 'CANCELLED') {
      console.log(chalk.yellow('\nDashboard startup cancelled by user.'));
      process.exit(0);
    }
    console.error(
      chalk.red(`Failed to start dashboard: ${err instanceof Error ? err.message : String(err)}`),
    );
    process.exit(1);
  });
}
