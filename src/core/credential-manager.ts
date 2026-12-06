import { GetRoleCredentialsCommand, SSOClient } from '@aws-sdk/client-sso';
import {
  CreateTokenCommand,
  RegisterClientCommand,
  SSOOIDCClient,
  StartDeviceAuthorizationCommand,
} from '@aws-sdk/client-sso-oidc';
import {
  fromContainerMetadata,
  fromEnv,
  fromIni,
  fromInstanceMetadata,
  fromNodeProviderChain,
  fromSSO,
} from '@aws-sdk/credential-providers';
import { loadSharedConfigFiles } from '@smithy/shared-ini-file-loader';
import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from '@smithy/types';
import { getAwsRequestHandlerConfig } from '../aws/clients/http-agent.js';
import { CredentialError } from '../utils/errors.js';

export type AuthMethod =
  | 'default-chain'
  | 'named-profile'
  | 'sso-profile'
  | 'sso-browser-flow'
  | 'environment'
  | 'temporary-memory'
  | 'web-identity'
  | 'ec2-metadata'
  | 'ecs-container';

export interface DiscoveredProfile {
  name: string;
  region?: string;
  isSso: boolean;
  ssoStartUrl?: string;
  ssoRegion?: string;
  ssoAccountId?: string;
  ssoRoleName?: string;
  ssoSession?: string;
  roleArn?: string;
  sourceProfile?: string;
  hasCredentialsSection: boolean;
}

export interface CredentialResolution {
  provider: AwsCredentialIdentityProvider;
  authMethod: AuthMethod;
  profileName?: string;
  inferredRegion?: string;
}

export interface SsoDevicePrompt {
  verificationUri: string;
  verificationUriComplete?: string;
  userCode: string;
  expiresInSeconds: number;
}

export class CredentialManager {
  private inMemoryCredentials: AwsCredentialIdentity | null = null;

  public async discoverProfiles(): Promise<DiscoveredProfile[]> {
    try {
      const files = await loadSharedConfigFiles();
      const profileNames = new Set<string>([
        ...Object.keys(files.configFile ?? {}),
        ...Object.keys(files.credentialsFile ?? {}),
      ]);

      const profiles: DiscoveredProfile[] = [];
      for (const name of Array.from(profileNames).sort()) {
        const cfg = files.configFile?.[name] ?? {};
        const creds = files.credentialsFile?.[name] ?? {};
        const ssoSessionName = cfg['sso_session'];
        const ssoSessionData = ssoSessionName
          ? (files.configFile?.[`sso-session ${ssoSessionName}`] ?? {})
          : {};

        const ssoStartUrl = cfg['sso_start_url'] ?? ssoSessionData['sso_start_url'];
        const ssoRegion = cfg['sso_region'] ?? ssoSessionData['sso_region'];
        const isSso = Boolean(
          ssoStartUrl || cfg['sso_account_id'] || cfg['sso_role_name'] || ssoSessionName,
        );

        profiles.push({
          name,
          region: cfg['region'],
          isSso,
          ssoStartUrl,
          ssoRegion,
          ssoAccountId: cfg['sso_account_id'],
          ssoRoleName: cfg['sso_role_name'],
          ssoSession: ssoSessionName,
          roleArn: cfg['role_arn'],
          sourceProfile: cfg['source_profile'],
          hasCredentialsSection: Object.keys(creds).length > 0,
        });
      }
      return profiles;
    } catch {
      return [];
    }
  }

  public detectDefaultAuthMethod(): AuthMethod {
    if (process.env['AWS_ACCESS_KEY_ID'] && process.env['AWS_SECRET_ACCESS_KEY']) {
      return 'environment';
    }
    if (process.env['AWS_WEB_IDENTITY_TOKEN_FILE'] && process.env['AWS_ROLE_ARN']) {
      return 'web-identity';
    }
    if (
      process.env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] ||
      process.env['AWS_CONTAINER_CREDENTIALS_FULL_URI']
    ) {
      return 'ecs-container';
    }
    if (process.env['AWS_PROFILE']) {
      return 'named-profile';
    }
    return 'default-chain';
  }

  public createDefaultProvider(region?: string): CredentialResolution {
    const profileName = process.env['AWS_PROFILE'];
    const authMethod = this.detectDefaultAuthMethod();
    const provider = fromNodeProviderChain({
      clientConfig: {
        ...(region ? { region } : {}),
        requestHandler: getAwsRequestHandlerConfig(),
      },
    });
    return {
      provider,
      authMethod,
      profileName,
      inferredRegion: process.env['AWS_REGION'] ?? process.env['AWS_DEFAULT_REGION'] ?? region,
    };
  }

  public async createProfileProvider(
    profileName: string,
    region?: string,
  ): Promise<CredentialResolution> {
    const profiles = await this.discoverProfiles();
    const profile = profiles.find((p) => p.name === profileName);
    const resolvedRegion = region ?? profile?.region;

    if (profile?.isSso) {
      return {
        provider: fromSSO({
          profile: profileName,
          clientConfig: { requestHandler: getAwsRequestHandlerConfig() },
        }),
        authMethod: 'sso-profile',
        profileName,
        inferredRegion: resolvedRegion ?? profile.ssoRegion,
      };
    }

    return {
      provider: fromIni({
        profile: profileName,
        clientConfig: {
          ...(resolvedRegion ? { region: resolvedRegion } : {}),
          requestHandler: getAwsRequestHandlerConfig(),
        },
      }),
      authMethod: 'named-profile',
      profileName,
      inferredRegion: resolvedRegion,
    };
  }

  public createEnvironmentProvider(): CredentialResolution {
    return {
      provider: fromEnv(),
      authMethod: 'environment',
      inferredRegion: process.env['AWS_REGION'] ?? process.env['AWS_DEFAULT_REGION'],
    };
  }

  public createEc2MetadataProvider(): CredentialResolution {
    return {
      provider: fromInstanceMetadata({ timeout: 2000, maxRetries: 1 }),
      authMethod: 'ec2-metadata',
    };
  }

  public createEcsContainerProvider(): CredentialResolution {
    return {
      provider: fromContainerMetadata({ timeout: 2000, maxRetries: 1 }),
      authMethod: 'ecs-container',
    };
  }

  /**
   * Stores temporary credentials in memory only — never written to disk.
   */
  public setInMemoryTemporaryCredentials(creds: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
    expiration?: Date;
  }): CredentialResolution {
    if (!creds.accessKeyId.trim() || !creds.secretAccessKey.trim()) {
      throw new CredentialError('Access key ID and secret access key are required.');
    }
    this.inMemoryCredentials = {
      accessKeyId: creds.accessKeyId.trim(),
      secretAccessKey: creds.secretAccessKey.trim(),
      sessionToken: creds.sessionToken?.trim() || undefined,
      expiration: creds.expiration,
    };
    return {
      provider: async () => {
        if (!this.inMemoryCredentials) {
          throw new CredentialError('In-memory temporary credentials have been cleared.');
        }
        return this.inMemoryCredentials;
      },
      authMethod: 'temporary-memory',
    };
  }

  public clearInMemoryCredentials(): void {
    this.inMemoryCredentials = null;
  }

  /**
   * Native AWS SDK v3 browser-based IAM Identity Center (SSO) OIDC Device Authorization flow.
   * Works without `aws sso login` or AWS CLI installed.
   */
  public async authenticateViaSsoBrowserFlow(options: {
    ssoStartUrl: string;
    ssoRegion: string;
    accountId: string;
    roleName: string;
    onPrompt: (prompt: SsoDevicePrompt) => void | Promise<void>;
    signal?: AbortSignal;
  }): Promise<CredentialResolution> {
    const oidc = new SSOOIDCClient({
      region: options.ssoRegion,
      requestHandler: getAwsRequestHandlerConfig(),
    });
    const sso = new SSOClient({
      region: options.ssoRegion,
      requestHandler: getAwsRequestHandlerConfig(),
    });

    try {
      const registration = await oidc.send(
        new RegisterClientCommand({
          clientName: 'aws-infrastructure-manager-cli',
          clientType: 'public',
          scopes: ['sso:account:access'],
        }),
      );

      if (!registration.clientId || !registration.clientSecret) {
        throw new CredentialError('Failed to register SSO OIDC client.');
      }

      const auth = await oidc.send(
        new StartDeviceAuthorizationCommand({
          clientId: registration.clientId,
          clientSecret: registration.clientSecret,
          startUrl: options.ssoStartUrl,
        }),
      );

      if (!auth.deviceCode || !auth.verificationUri || !auth.userCode) {
        throw new CredentialError('Failed to start SSO device authorization flow.');
      }

      await options.onPrompt({
        verificationUri: auth.verificationUri,
        verificationUriComplete: auth.verificationUriComplete,
        userCode: auth.userCode,
        expiresInSeconds: auth.expiresIn ?? 600,
      });

      const pollIntervalMs = Math.max((auth.interval ?? 5) * 1000, 2000);
      const deadline = Date.now() + (auth.expiresIn ?? 600) * 1000;
      let accessToken: string | undefined;

      while (Date.now() < deadline) {
        if (options.signal?.aborted) {
          throw new CredentialError('SSO authentication cancelled by user.');
        }

        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));

        try {
          const tokenResp = await oidc.send(
            new CreateTokenCommand({
              clientId: registration.clientId,
              clientSecret: registration.clientSecret,
              grantType: 'urn:ietf:params:oauth:grant-type:device_code',
              deviceCode: auth.deviceCode,
            }),
          );
          if (tokenResp.accessToken) {
            accessToken = tokenResp.accessToken;
            break;
          }
        } catch (err) {
          const name = (err as { name?: string })?.name;
          if (name === 'AuthorizationPendingException') {
            continue;
          }
          if (name === 'SlowDownException') {
            await new Promise((resolve) => setTimeout(resolve, 3000));
            continue;
          }
          throw err;
        }
      }

      if (!accessToken) {
        throw new CredentialError('SSO authorization timed out before approval completed.');
      }

      const roleCreds = await sso.send(
        new GetRoleCredentialsCommand({
          accessToken,
          accountId: options.accountId,
          roleName: options.roleName,
        }),
      );

      const creds = roleCreds.roleCredentials;
      if (!creds?.accessKeyId || !creds.secretAccessKey || !creds.sessionToken) {
        throw new CredentialError('SSO did not return valid temporary role credentials.');
      }

      return this.setInMemoryTemporaryCredentials({
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        sessionToken: creds.sessionToken,
        expiration: creds.expiration ? new Date(creds.expiration) : undefined,
      });
    } catch (error) {
      if (error instanceof CredentialError) throw error;
      throw new CredentialError(
        `SSO browser authentication failed: ${error instanceof Error ? error.message : String(error)}`,
        'Verify your SSO start URL, SSO region, account ID, and permission set name.',
        error,
      );
    }
  }

  public getSsoSetupInstructions(): string {
    return [
      'To configure an AWS SSO (IAM Identity Center) profile in ~/.aws/config (no AWS CLI required):',
      '',
      '  [profile my-sso-profile]',
      '  sso_session = my-sso',
      '  sso_account_id = 123456789012',
      '  sso_role_name = PowerUserAccess',
      '  region = us-east-1',
      '',
      '  [sso-session my-sso]',
      '  sso_start_url = https://my-org.awsapps.com/start',
      '  sso_region = us-east-1',
      '  sso_registration_scopes = sso:account:access',
    ].join('\n');
  }
}
