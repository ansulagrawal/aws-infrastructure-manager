import type { AwsCredentialIdentityProvider } from '@smithy/types';
import { AccountManager, type VerifiedAwsIdentity } from './account-manager.js';
import {
  type AuthMethod,
  CredentialManager,
  type CredentialResolution,
} from './credential-manager.js';
import { RegionManager } from './region-manager.js';

export interface ActiveSessionState {
  accountId: string;
  arn: string;
  userId: string;
  region: string;
  profileName?: string;
  authMethod: AuthMethod;
  credentials: AwsCredentialIdentityProvider;
}

export class AwsSession {
  public readonly credentialsManager: CredentialManager;
  public readonly accountManager: AccountManager;
  public readonly regionManager: RegionManager;
  private state: ActiveSessionState | null = null;

  constructor(
    credentialsManager = new CredentialManager(),
    accountManager = new AccountManager(),
    regionManager = new RegionManager(),
  ) {
    this.credentialsManager = credentialsManager;
    this.accountManager = accountManager;
    this.regionManager = regionManager;
  }

  public async activate(
    resolution: CredentialResolution,
    options?: { region?: string; allowAccountSwitch?: boolean },
  ): Promise<ActiveSessionState> {
    const region = this.regionManager.setRegion(
      options?.region ?? resolution.inferredRegion ?? this.regionManager.getRegion(),
    );

    const identity: VerifiedAwsIdentity = await this.accountManager.verifyIdentity(
      resolution.provider,
      region,
    );

    this.accountManager.setActiveAccount(identity.accountId, options?.allowAccountSwitch ?? false);

    this.state = {
      accountId: identity.accountId,
      arn: identity.arn,
      userId: identity.userId,
      region,
      profileName: resolution.profileName,
      authMethod: resolution.authMethod,
      credentials: resolution.provider,
    };

    return this.state;
  }

  public async verifyCurrentAccount(): Promise<VerifiedAwsIdentity> {
    const active = this.requireActive();
    const identity = await this.accountManager.verifyIdentity(active.credentials, active.region);
    this.accountManager.assertExpectedAccount(identity.accountId);
    return identity;
  }

  public setRegion(region: string): ActiveSessionState {
    const active = this.requireActive();
    const nextRegion = this.regionManager.setRegion(region);
    this.state = { ...active, region: nextRegion };
    return this.state;
  }

  public getState(): ActiveSessionState | null {
    return this.state;
  }

  public requireActive(): ActiveSessionState {
    if (!this.state) {
      throw new Error('No active AWS session. Please authenticate first.');
    }
    return this.state;
  }
}
