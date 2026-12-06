import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import type { AwsCredentialIdentityProvider } from '@smithy/types';
import { getAwsRequestHandlerConfig } from '../aws/clients/http-agent.js';
import { CredentialError, classifyAwsError, SafetyViolationError } from '../utils/errors.js';

export interface VerifiedAwsIdentity {
  accountId: string;
  arn: string;
  userId: string;
}

export class AccountManager {
  private lockedAccountId: string | null = null;

  public async verifyIdentity(
    credentials: AwsCredentialIdentityProvider,
    region: string,
    stsClientOverride?: Pick<STSClient, 'send'>,
  ): Promise<VerifiedAwsIdentity> {
    const client =
      stsClientOverride ??
      new STSClient({ region, credentials, requestHandler: getAwsRequestHandlerConfig() });
    try {
      const response = await client.send(new GetCallerIdentityCommand({}));
      if (!response.Account || !response.Arn || !response.UserId) {
        throw new CredentialError(
          'STS GetCallerIdentity returned an incomplete identity response.',
        );
      }
      return {
        accountId: response.Account,
        arn: response.Arn,
        userId: response.UserId,
      };
    } catch (error) {
      if (error instanceof CredentialError) throw error;
      const classified = classifyAwsError(error, 'STS identity verification failed');
      throw new CredentialError(
        classified.message,
        'Ensure valid AWS credentials are configured via profile, SSO, environment variables, or temporary session credentials.',
        error,
      );
    }
  }

  public setActiveAccount(accountId: string, allowSwitch = false): void {
    if (this.lockedAccountId && this.lockedAccountId !== accountId && !allowSwitch) {
      throw new SafetyViolationError(
        `Unexpected AWS account switch detected (${this.lockedAccountId} -> ${accountId}).`,
        'Switch accounts explicitly through the Authentication / Profile settings menu.',
      );
    }
    this.lockedAccountId = accountId;
  }

  public assertExpectedAccount(actualAccountId: string): void {
    if (this.lockedAccountId && this.lockedAccountId !== actualAccountId) {
      throw new SafetyViolationError(
        `AWS account mismatch! Expected ${this.lockedAccountId}, got ${actualAccountId}. Aborting operation.`,
        'Re-authenticate with the intended AWS account before proceeding.',
      );
    }
  }

  public getLockedAccountId(): string | null {
    return this.lockedAccountId;
  }
}
