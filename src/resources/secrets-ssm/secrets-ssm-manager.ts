import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  ListSecretsCommand,
  PutSecretValueCommand,
  type SecretListEntry,
  type SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import {
  DeleteParameterCommand,
  DescribeParametersCommand,
  GetParameterCommand,
  type ParameterMetadata,
  PutParameterCommand,
  type SSMClient,
} from '@aws-sdk/client-ssm';
import { classifyAwsError } from '../../utils/errors.js';
import { toAwsTags } from '../../utils/format.js';

export class SecretsAndSsmManager {
  constructor(
    private readonly secrets: SecretsManagerClient,
    private readonly ssm: SSMClient,
  ) {}

  public async listSecrets(): Promise<SecretListEntry[]> {
    try {
      const res = await this.secrets.send(new ListSecretsCommand({ MaxResults: 100 }));
      return res.SecretList ?? [];
    } catch (error) {
      throw classifyAwsError(error, 'List Secrets Manager secrets');
    }
  }

  public async createSecret(options: {
    name: string;
    description?: string;
    secretString: string;
    kmsKeyId?: string;
    tags?: Record<string, string>;
  }): Promise<{ arn: string; name: string }> {
    try {
      const res = await this.secrets.send(
        new CreateSecretCommand({
          Name: options.name,
          Description: options.description,
          SecretString: options.secretString,
          KmsKeyId: options.kmsKeyId,
          Tags: toAwsTags({ ManagedBy: 'aws-infrastructure-manager', ...options.tags }),
        }),
      );
      return { arn: res.ARN ?? '', name: res.Name ?? options.name };
    } catch (error) {
      throw classifyAwsError(error, `Create secret ${options.name}`);
    }
  }

  public async updateSecretValue(secretId: string, secretString: string): Promise<void> {
    try {
      await this.secrets.send(
        new PutSecretValueCommand({
          SecretId: secretId,
          SecretString: secretString,
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Update secret ${secretId}`);
    }
  }

  public async getSecretValue(secretId: string): Promise<string> {
    try {
      const res = await this.secrets.send(new GetSecretValueCommand({ SecretId: secretId }));
      return res.SecretString ?? '(binary secret)';
    } catch (error) {
      throw classifyAwsError(error, `Read secret ${secretId}`);
    }
  }

  public async deleteSecret(secretId: string, recoveryWindowInDays = 7): Promise<void> {
    try {
      await this.secrets.send(
        new DeleteSecretCommand({
          SecretId: secretId,
          RecoveryWindowInDays: recoveryWindowInDays,
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Delete secret ${secretId}`);
    }
  }

  public async listParameters(prefix?: string): Promise<ParameterMetadata[]> {
    try {
      const res = await this.ssm.send(
        new DescribeParametersCommand({
          ParameterFilters: prefix
            ? [{ Key: 'Name', Option: 'BeginsWith', Values: [prefix] }]
            : undefined,
          MaxResults: 50,
        }),
      );
      return res.Parameters ?? [];
    } catch (error) {
      throw classifyAwsError(error, 'List SSM parameters');
    }
  }

  public async putParameter(options: {
    name: string;
    value: string;
    type: 'String' | 'StringList' | 'SecureString';
    description?: string;
    kmsKeyId?: string;
    overwrite?: boolean;
  }): Promise<number> {
    try {
      const res = await this.ssm.send(
        new PutParameterCommand({
          Name: options.name,
          Value: options.value,
          Type: options.type,
          Description: options.description,
          KeyId: options.type === 'SecureString' ? options.kmsKeyId : undefined,
          Overwrite: options.overwrite ?? true,
        }),
      );
      return res.Version ?? 1;
    } catch (error) {
      throw classifyAwsError(error, `Put SSM parameter ${options.name}`);
    }
  }

  public async getParameterValue(
    name: string,
    withDecryption = false,
  ): Promise<{ value: string; type: string }> {
    try {
      const res = await this.ssm.send(
        new GetParameterCommand({ Name: name, WithDecryption: withDecryption }),
      );
      return {
        value: res.Parameter?.Value ?? '',
        type: res.Parameter?.Type ?? 'String',
      };
    } catch (error) {
      throw classifyAwsError(error, `Get SSM parameter ${name}`);
    }
  }

  public async deleteParameter(name: string): Promise<void> {
    try {
      await this.ssm.send(new DeleteParameterCommand({ Name: name }));
    } catch (error) {
      throw classifyAwsError(error, `Delete SSM parameter ${name}`);
    }
  }
}
