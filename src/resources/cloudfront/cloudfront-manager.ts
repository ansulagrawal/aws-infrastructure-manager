import {
  CloudFrontClient,
  ListDistributionsCommand,
  GetDistributionCommand,
  CreateInvalidationCommand,
  GetInvalidationCommand,
  ListInvalidationsCommand,
  DistributionSummary,
  Distribution,
  InvalidationSummary,
} from '@aws-sdk/client-cloudfront';
import { classifyAwsError } from '../../utils/errors.js';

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

  public async getInvalidationStatus(distributionId: string, invalidationId: string): Promise<string> {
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
}
