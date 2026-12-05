import {
  type CloudFrontClient,
  CreateDistributionCommand,
  CreateInvalidationCommand,
  CreateOriginAccessControlCommand,
  type Distribution,
  type DistributionSummary,
  GetDistributionCommand,
  GetDistributionConfigCommand,
  GetInvalidationCommand,
  type InvalidationSummary,
  ListDistributionsCommand,
  ListInvalidationsCommand,
  ListOriginAccessControlsCommand,
  UpdateDistributionCommand,
} from '@aws-sdk/client-cloudfront';
import { classifyAwsError } from '../../utils/errors.js';

/** CloudFront global Hosted Zone ID used for Route 53 Alias A/AAAA records */
export const CLOUDFRONT_ALIAS_HOSTED_ZONE_ID = 'Z2FDTNDATAQYW2';
/** AWS Managed CachingOptimized Cache Policy ID */
export const CLOUDFRONT_CACHING_OPTIMIZED_POLICY_ID = '658327ea-f89d-4fab-a63d-7e88639e58f6';

export class CloudFrontManager {
  constructor(private readonly cf: CloudFrontClient) {}

  public async listDistributions(): Promise<DistributionSummary[]> {
    try {
      const res = await this.cf.send(new ListDistributionsCommand({}));
      return res.DistributionList?.Items ?? [];
    } catch (error) {
      throw classifyAwsError(error, 'List CloudFront distributions');
    }
  }

  public async inspectDistribution(distributionId: string): Promise<Distribution> {
    try {
      const res = await this.cf.send(new GetDistributionCommand({ Id: distributionId }));
      if (!res.Distribution) throw new Error(`Distribution ${distributionId} not found.`);
      return res.Distribution;
    } catch (error) {
      throw classifyAwsError(error, `Inspect CloudFront distribution ${distributionId}`);
    }
  }

  public async createInvalidation(
    distributionId: string,
    paths: string[],
  ): Promise<{ invalidationId: string; status: string }> {
    const normalizedPaths = paths.map((p) => (p.startsWith('/') ? p : `/${p}`));
    try {
      const res = await this.cf.send(
        new CreateInvalidationCommand({
          DistributionId: distributionId,
          InvalidationBatch: {
            CallerReference: `aws-infra-mgr-${Date.now()}`,
            Paths: {
              Quantity: normalizedPaths.length,
              Items: normalizedPaths,
            },
          },
        }),
      );
      return {
        invalidationId: res.Invalidation?.Id ?? '',
        status: res.Invalidation?.Status ?? 'InProgress',
      };
    } catch (error) {
      throw classifyAwsError(error, `Invalidate CloudFront distribution ${distributionId}`);
    }
  }

  public async getInvalidationStatus(
    distributionId: string,
    invalidationId: string,
  ): Promise<string> {
    try {
      const res = await this.cf.send(
        new GetInvalidationCommand({ DistributionId: distributionId, Id: invalidationId }),
      );
      return res.Invalidation?.Status ?? 'Unknown';
    } catch (error) {
      throw classifyAwsError(error, `Check CloudFront invalidation ${invalidationId}`);
    }
  }

  public async listInvalidations(distributionId: string): Promise<InvalidationSummary[]> {
    try {
      const res = await this.cf.send(
        new ListInvalidationsCommand({ DistributionId: distributionId, MaxItems: 20 }),
      );
      return res.InvalidationList?.Items ?? [];
    } catch (error) {
      throw classifyAwsError(error, `List invalidations for ${distributionId}`);
    }
  }

  public async ensureS3OriginAccessControl(name: string): Promise<string> {
    try {
      const existing = await this.cf.send(new ListOriginAccessControlsCommand({}));
      const found = existing.OriginAccessControlList?.Items?.find((i) => i.Name === name);
      if (found?.Id) return found.Id;

      const created = await this.cf.send(
        new CreateOriginAccessControlCommand({
          OriginAccessControlConfig: {
            Name: name,
            Description: `OAC for ${name} managed by aws-infrastructure-manager`,
            SigningProtocol: 'sigv4',
            SigningBehavior: 'always',
            OriginAccessControlOriginType: 's3',
          },
        }),
      );
      if (!created.OriginAccessControl?.Id) {
        throw new Error('CreateOriginAccessControl did not return an Id.');
      }
      return created.OriginAccessControl.Id;
    } catch (error) {
      throw classifyAwsError(error, `Ensure CloudFront OAC ${name}`);
    }
  }

  public async createS3SpaDistribution(options: {
    callerReference: string;
    comment: string;
    bucketName: string;
    bucketRegion: string;
    originAccessControlId: string;
    aliases?: string[];
    acmCertificateArnUsEast1?: string;
    spaRoutingFallback?: boolean;
  }): Promise<Distribution> {
    const s3Domain =
      options.bucketRegion === 'us-east-1'
        ? `${options.bucketName}.s3.us-east-1.amazonaws.com`
        : `${options.bucketName}.s3.${options.bucketRegion}.amazonaws.com`;
    const originId = `s3-${options.bucketName}`;
    const hasAliases = Boolean(options.aliases && options.aliases.length > 0);
    const useCustomCert = hasAliases && Boolean(options.acmCertificateArnUsEast1);

    try {
      const res = await this.cf.send(
        new CreateDistributionCommand({
          DistributionConfig: {
            CallerReference: options.callerReference,
            Comment: options.comment,
            Enabled: true,
            DefaultRootObject: 'index.html',
            HttpVersion: 'http2and3',
            IsIPV6Enabled: true,
            PriceClass: 'PriceClass_All',
            Aliases: useCustomCert
              ? { Quantity: options.aliases!.length, Items: options.aliases }
              : { Quantity: 0 },
            Origins: {
              Quantity: 1,
              Items: [
                {
                  Id: originId,
                  DomainName: s3Domain,
                  S3OriginConfig: { OriginAccessIdentity: '' },
                  OriginAccessControlId: options.originAccessControlId,
                },
              ],
            },
            DefaultCacheBehavior: {
              TargetOriginId: originId,
              ViewerProtocolPolicy: 'redirect-to-https',
              AllowedMethods: {
                Quantity: 2,
                Items: ['GET', 'HEAD'],
                CachedMethods: { Quantity: 2, Items: ['GET', 'HEAD'] },
              },
              Compress: true,
              CachePolicyId: CLOUDFRONT_CACHING_OPTIMIZED_POLICY_ID,
            },
            CustomErrorResponses:
              (options.spaRoutingFallback ?? true)
                ? {
                    Quantity: 2,
                    Items: [
                      {
                        ErrorCode: 403,
                        ResponsePagePath: '/index.html',
                        ResponseCode: '200',
                        ErrorCachingMinTTL: 10,
                      },
                      {
                        ErrorCode: 404,
                        ResponsePagePath: '/index.html',
                        ResponseCode: '200',
                        ErrorCachingMinTTL: 10,
                      },
                    ],
                  }
                : undefined,
            ViewerCertificate: useCustomCert
              ? {
                  ACMCertificateArn: options.acmCertificateArnUsEast1,
                  SSLSupportMethod: 'sni-only',
                  MinimumProtocolVersion: 'TLSv1.2_2021',
                }
              : {
                  CloudFrontDefaultCertificate: true,
                },
          },
        }),
      );
      if (!res.Distribution) {
        throw new Error('CreateDistribution did not return Distribution.');
      }
      return res.Distribution;
    } catch (error) {
      throw classifyAwsError(error, `Create CloudFront distribution for ${options.bucketName}`);
    }
  }

  public async updateS3SpaDistribution(options: {
    distributionId: string;
    aliases?: string[];
    acmCertificateArnUsEast1?: string;
    spaRoutingFallback?: boolean;
    comment?: string;
  }): Promise<Distribution> {
    try {
      const cfgRes = await this.cf.send(
        new GetDistributionConfigCommand({ Id: options.distributionId }),
      );
      const current = cfgRes.DistributionConfig;
      const eTag = cfgRes.ETag;
      if (!current || !eTag) {
        throw new Error(
          `Unable to load DistributionConfig and ETag for ${options.distributionId}.`,
        );
      }

      const hasAliases = Boolean(options.aliases && options.aliases.length > 0);
      const useCustomCert = hasAliases && Boolean(options.acmCertificateArnUsEast1);

      const nextConfig = {
        ...current,
        Comment: options.comment ?? current.Comment,
        Aliases: useCustomCert
          ? { Quantity: options.aliases!.length, Items: options.aliases }
          : { Quantity: 0 },
        ViewerCertificate: useCustomCert
          ? {
              ACMCertificateArn: options.acmCertificateArnUsEast1,
              SSLSupportMethod: 'sni-only' as const,
              MinimumProtocolVersion: 'TLSv1.2_2021' as const,
            }
          : {
              CloudFrontDefaultCertificate: true,
            },
        CustomErrorResponses:
          options.spaRoutingFallback === undefined
            ? current.CustomErrorResponses
            : options.spaRoutingFallback
              ? {
                  Quantity: 2,
                  Items: [
                    {
                      ErrorCode: 403,
                      ResponsePagePath: '/index.html',
                      ResponseCode: '200',
                      ErrorCachingMinTTL: 10,
                    },
                    {
                      ErrorCode: 404,
                      ResponsePagePath: '/index.html',
                      ResponseCode: '200',
                      ErrorCachingMinTTL: 10,
                    },
                  ],
                }
              : { Quantity: 0 },
      };

      const res = await this.cf.send(
        new UpdateDistributionCommand({
          Id: options.distributionId,
          IfMatch: eTag,
          DistributionConfig: nextConfig,
        }),
      );
      if (!res.Distribution) {
        throw new Error(
          `UpdateDistribution did not return Distribution for ${options.distributionId}.`,
        );
      }
      return res.Distribution;
    } catch (error) {
      throw classifyAwsError(error, `Update CloudFront distribution ${options.distributionId}`);
    }
  }
}
