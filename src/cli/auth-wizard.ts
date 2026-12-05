import * as p from '@clack/prompts';
import chalk from 'chalk';
import ora from 'ora';
import type { ConfigManager } from '../config/config-manager.js';
import type { ActiveSessionState, AwsSession } from '../core/aws-session.js';
import { CancelledError } from '../utils/errors.js';
import { awsAccountIdSchema, awsRegionSchema } from '../utils/validation.js';
import { showError, showInfo, showKeyValue, showSuccess, showWarning } from './display.js';
import { promptConfirm, promptPassword, promptSelect, promptText } from './prompts.js';

export async function runAuthenticationWizard(
  session: AwsSession,
  configManager: ConfigManager,
  options?: { allowAccountSwitch?: boolean; allowSkipAuth?: boolean; startupError?: string },
): Promise<ActiveSessionState | null> {
  const settings = configManager.loadSettings();
  const discoveredProfiles = await session.credentialsManager.discoverProfiles();

  // Attempt automatic default chain resolution if first run and user agrees or non-interactive fallback
  const choices: Array<{ value: string; label: string; hint?: string }> = [
    {
      value: 'default-chain',
      label: 'Default AWS Credential Provider Chain',
      hint: 'Env vars, shared config/credentials, SSO, web identity, EC2/ECS metadata',
    },
  ];

  if (discoveredProfiles.length > 0) {
    choices.push({
      value: 'named-profile',
      label: `Select AWS Named / SSO Profile (${discoveredProfiles.length} found)`,
      hint: 'From ~/.aws/config and ~/.aws/credentials',
    });
  }

  choices.push(
    {
      value: 'sso-browser',
      label: 'AWS SSO / IAM Identity Center (Browser Login)',
      hint: 'Direct SDK OIDC device flow — no AWS CLI required',
    },
    {
      value: 'temp-memory',
      label: 'Enter Temporary Credentials (In-Memory Only)',
      hint: 'Never saved to disk',
    },
    {
      value: 'sso-help',
      label: 'How to configure AWS SSO profiles',
      hint: 'View ~/.aws/config setup guide',
    },
  );

  if (options?.allowSkipAuth) {
    choices.push({
      value: 'skip-web-auth',
      label: 'Start Web Dashboard First (Configure AWS Credentials in Browser)',
      hint: 'Starts local dashboard UI without blocking',
    });
  }

  if (options?.startupError) {
    p.note(options.startupError, 'AWS Authentication Needed');
  }

  while (true) {
    const mode = await promptSelect({
      message: 'Select AWS authentication method:',
      options: choices,
      initialValue:
        settings.defaultProfile && discoveredProfiles.length > 0
          ? 'named-profile'
          : 'default-chain',
    });

    if (mode === 'skip-web-auth') {
      showInfo('Starting dashboard without active AWS session; configure AWS auth inside Web UI.');
      return null;
    }

    if (mode === 'sso-help') {
      p.note(session.credentialsManager.getSsoSetupInstructions(), 'AWS SSO Configuration Guide');
      continue;
    }

    try {
      let resolution: ReturnType<typeof session.credentialsManager.createDefaultProvider>;
      let targetRegion = settings.defaultRegion;

      if (mode === 'default-chain') {
        resolution = session.credentialsManager.createDefaultProvider(settings.defaultRegion);
      } else if (mode === 'named-profile') {
        const selectedProfile = await promptSelect({
          message: 'Select AWS profile:',
          options: discoveredProfiles.map((prof) => ({
            value: prof.name,
            label: prof.name,
            hint: prof.isSso
              ? `SSO (${prof.ssoAccountId ?? 'account?'} / ${prof.ssoRoleName ?? 'role?'})`
              : (prof.region ?? (prof.hasCredentialsSection ? 'credentials file' : 'config file')),
          })),
          initialValue: settings.defaultProfile,
        });
        resolution = await session.credentialsManager.createProfileProvider(selectedProfile);
        if (resolution.inferredRegion) {
          targetRegion = resolution.inferredRegion;
        }
      } else if (mode === 'sso-browser') {
        const ssoStartUrl = await promptText({
          message: 'SSO Start URL:',
          placeholder: 'https://my-org.awsapps.com/start',
          validate: (val) => (val.startsWith('https://') ? undefined : 'Must start with https://'),
        });
        const ssoRegion = await promptText({
          message: 'SSO Region:',
          defaultValue: settings.defaultRegion,
          validate: (val) => {
            const parsed = awsRegionSchema.safeParse(val.trim());
            return parsed.success ? undefined : parsed.error.issues[0]?.message;
          },
        });
        const accountId = await promptText({
          message: 'Target AWS Account ID (12 digits):',
          validate: (val) => {
            const parsed = awsAccountIdSchema.safeParse(val.trim());
            return parsed.success ? undefined : parsed.error.issues[0]?.message;
          },
        });
        const roleName = await promptText({
          message: 'SSO Permission Set / Role Name:',
          placeholder: 'PowerUserAccess',
          validate: (val) => (val.trim().length > 0 ? undefined : 'Role name is required'),
        });

        const ssoSpinner = ora('Starting AWS SSO device authorization...').start();
        resolution = await session.credentialsManager.authenticateViaSsoBrowserFlow({
          ssoStartUrl,
          ssoRegion,
          accountId,
          roleName,
          onPrompt: (prompt) => {
            ssoSpinner.stop();
            p.note(
              [
                `Open this URL in your browser:`,
                chalk.cyan.underline(prompt.verificationUriComplete ?? prompt.verificationUri),
                '',
                `Verification Code: ${chalk.bold.yellow(prompt.userCode)}`,
                `Expires in ${Math.round(prompt.expiresInSeconds / 60)} minutes.`,
              ].join('\n'),
              'AWS SSO Browser Authorization',
            );
            ssoSpinner.start('Waiting for browser authorization...');
          },
        });
        ssoSpinner.succeed('SSO temporary credentials obtained in memory');
      } else {
        showWarning('Temporary credentials are stored in process memory only and never persisted.');
        const accessKeyId = await promptText({
          message: 'AWS Access Key ID:',
          validate: (v) => (v.trim().length >= 16 ? undefined : 'Invalid Access Key ID'),
        });
        const secretAccessKey = await promptPassword({
          message: 'AWS Secret Access Key:',
          validate: (v) => (v.length >= 16 ? undefined : 'Invalid Secret Access Key'),
        });
        const sessionToken = await promptPassword({
          message: 'AWS Session Token (optional, press Enter if none):',
        });
        resolution = session.credentialsManager.setInMemoryTemporaryCredentials({
          accessKeyId,
          secretAccessKey,
          sessionToken: sessionToken || undefined,
        });
      }

      const regionChoice = await promptText({
        message: 'Active AWS Region:',
        defaultValue: targetRegion,
        validate: (val) => {
          const parsed = awsRegionSchema.safeParse(val.trim());
          return parsed.success ? undefined : parsed.error.issues[0]?.message;
        },
      });

      const spinner = ora('Validating AWS identity via STS GetCallerIdentity...').start();
      const state = await session.activate(resolution, {
        region: regionChoice,
        allowAccountSwitch: options?.allowAccountSwitch ?? false,
      });
      spinner.succeed('AWS identity verified');

      showKeyValue('Authenticated AWS Session', [
        ['Account ID', state.accountId],
        ['Identity ARN', state.arn],
        ['Profile', state.profileName ?? '(default chain)'],
        ['Region', state.region],
        ['Auth Method', state.authMethod],
      ]);

      return state;
    } catch (error) {
      if (error instanceof CancelledError) throw error;
      showError(error);
      showInfo('You can retry authentication or select a different credential method.');
      const retry = await promptConfirm('Try authenticating again?', true);
      if (!retry) {
        throw new CancelledError('Authentication aborted.');
      }
    }
  }
}

export async function selectActiveRegionWizard(
  session: AwsSession,
  configManager: ConfigManager,
): Promise<string> {
  const active = session.requireActive();
  const spinner = ora('Discovering available AWS regions...').start();
  const regions = await session.regionManager.listAvailableRegions(active.credentials);
  spinner.stop();

  const selected = await promptSelect({
    message: `Select active AWS region (current: ${active.region}):`,
    options: regions.map((r) => ({
      value: r.code,
      label: `${r.code} — ${r.name}`,
    })),
    initialValue: active.region,
  });

  session.setRegion(selected);
  const settings = configManager.loadSettings();
  configManager.saveSettings({ ...settings, defaultRegion: selected });
  showSuccess(`Active region switched to ${selected}`);
  return selected;
}
