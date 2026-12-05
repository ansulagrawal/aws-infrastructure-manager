import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  CreateRepositoryCommand,
  DeleteRepositoryCommand,
  DescribeImagesCommand,
  DescribeRepositoriesCommand,
  type ECRClient,
  GetAuthorizationTokenCommand,
  type ImageDetail,
  PutLifecyclePolicyCommand,
  type Repository,
} from '@aws-sdk/client-ecr';
import { classifyAwsError } from '../../utils/errors.js';
import { toAwsTags } from '../../utils/format.js';

const execFileAsync = promisify(execFile);

export interface CreateEcrRepoOptions {
  repositoryName: string;
  scanOnPush: boolean;
  imageTagMutability: 'MUTABLE' | 'IMMUTABLE';
  encryptionType: 'AES256' | 'KMS';
  kmsKeyId?: string;
  keepLastTaggedCount?: number;
  tags?: Record<string, string>;
}

export class EcrManager {
  constructor(private readonly ecr: ECRClient) {}

  public async listRepositories(): Promise<Repository[]> {
    try {
      const res = await this.ecr.send(new DescribeRepositoriesCommand({}));
      return res.repositories ?? [];
    } catch (error) {
      throw classifyAwsError(error, 'List ECR repositories');
    }
  }

  public async getRepository(repositoryName: string): Promise<Repository | null> {
    try {
      const res = await this.ecr.send(
        new DescribeRepositoriesCommand({ repositoryNames: [repositoryName] }),
      );
      return res.repositories?.[0] ?? null;
    } catch (error) {
      const classified = classifyAwsError(error, `Describe ECR repository ${repositoryName}`);
      if (classified.code === 'AWS_NOT_FOUND') return null;
      throw classified;
    }
  }

  public async listImages(repositoryName: string): Promise<ImageDetail[]> {
    try {
      const res = await this.ecr.send(new DescribeImagesCommand({ repositoryName }));
      return (res.imageDetails ?? []).sort(
        (a, b) => (b.imagePushedAt?.getTime() ?? 0) - (a.imagePushedAt?.getTime() ?? 0),
      );
    } catch (error) {
      throw classifyAwsError(error, `List images in ECR ${repositoryName}`);
    }
  }

  public async createRepository(options: CreateEcrRepoOptions): Promise<Repository> {
    try {
      const res = await this.ecr.send(
        new CreateRepositoryCommand({
          repositoryName: options.repositoryName,
          imageScanningConfiguration: { scanOnPush: options.scanOnPush },
          imageTagMutability: options.imageTagMutability,
          encryptionConfiguration: {
            encryptionType: options.encryptionType,
            kmsKey: options.encryptionType === 'KMS' ? options.kmsKeyId : undefined,
          },
          Tags: toAwsTags({ ManagedBy: 'aws-infrastructure-manager', ...options.tags }),
        } as never),
      );

      const repo = res.repository;
      if (!repo) throw new Error('CreateRepository returned empty repository.');

      if (options.keepLastTaggedCount && options.keepLastTaggedCount > 0) {
        const policy = {
          rules: [
            {
              rulePriority: 1,
              description: 'Expire untagged images older than 7 days',
              selection: {
                tagStatus: 'untagged',
                countType: 'sinceImagePushed',
                countUnit: 'days',
                countNumber: 7,
              },
              action: { type: 'expire' },
            },
            {
              rulePriority: 2,
              description: `Keep last ${options.keepLastTaggedCount} images`,
              selection: {
                tagStatus: 'any',
                countType: 'imageCountMoreThan',
                countNumber: options.keepLastTaggedCount,
              },
              action: { type: 'expire' },
            },
          ],
        };
        await this.ecr.send(
          new PutLifecyclePolicyCommand({
            repositoryName: options.repositoryName,
            lifecyclePolicyText: JSON.stringify(policy),
          }),
        );
      }

      return repo;
    } catch (error) {
      throw classifyAwsError(error, `Create ECR repository ${options.repositoryName}`);
    }
  }

  public async deleteRepository(repositoryName: string, force = false): Promise<void> {
    try {
      await this.ecr.send(new DeleteRepositoryCommand({ repositoryName, force }));
    } catch (error) {
      throw classifyAwsError(error, `Delete ECR repository ${repositoryName}`);
    }
  }

  public async isDockerInstalled(): Promise<boolean> {
    try {
      await execFileAsync('docker', ['--version']);
      return true;
    } catch {
      return false;
    }
  }

  public async getRegistryLoginInstructions(repositoryUri: string): Promise<{
    registryHost: string;
    username: string;
    passwordToken: string;
    expiresAt?: Date;
  }> {
    try {
      const auth = await this.ecr.send(new GetAuthorizationTokenCommand({}));
      const data = auth.authorizationData?.[0];
      if (!data?.authorizationToken) {
        throw new Error('ECR GetAuthorizationToken did not return credentials.');
      }
      const decoded = Buffer.from(data.authorizationToken, 'base64').toString('utf8');
      const [username, passwordToken] = decoded.split(':');
      const registryHost = repositoryUri.split('/')[0] ?? '';
      return {
        registryHost,
        username: username ?? 'AWS',
        passwordToken: passwordToken ?? '',
        expiresAt: data.expiresAt,
      };
    } catch (error) {
      throw classifyAwsError(error, 'Get ECR authorization token');
    }
  }
}
