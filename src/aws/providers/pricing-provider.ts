import { GetProductsCommand, type PricingClient } from '@aws-sdk/client-pricing';

const REGION_TO_AWS_LOCATION: Record<string, string> = {
  'us-east-1': 'US East (N. Virginia)',
  'us-east-2': 'US East (Ohio)',
  'us-west-1': 'US West (N. California)',
  'us-west-2': 'US West (Oregon)',
  'ap-south-1': 'Asia Pacific (Mumbai)',
  'ap-south-2': 'Asia Pacific (Hyderabad)',
  'ap-southeast-1': 'Asia Pacific (Singapore)',
  'ap-southeast-2': 'Asia Pacific (Sydney)',
  'ap-northeast-1': 'Asia Pacific (Tokyo)',
  'eu-west-1': 'EU (Ireland)',
  'eu-west-2': 'EU (London)',
  'eu-central-1': 'EU (Frankfurt)',
};

export interface CostEstimateResult {
  monthlyUsd: number | null;
  hourlyUsd: number | null;
  source: 'aws-pricing-api' | 'unavailable';
  note: string;
}

/**
 * Queries the real AWS Price List API when accessible.
 * Never invents prices; returns null if pricing data is unavailable or denied.
 */
export class PricingProvider {
  constructor(private readonly pricing: PricingClient) {}

  private extractUsdFromPriceList(priceList?: string[]): number | null {
    if (!priceList || priceList.length === 0) return null;
    try {
      const parsed = JSON.parse(priceList[0]!) as {
        terms?: {
          OnDemand?: Record<
            string,
            {
              priceDimensions?: Record<string, { pricePerUnit?: { USD?: string } }>;
            }
          >;
        };
      };
      const onDemand = parsed.terms?.OnDemand;
      if (!onDemand) return null;
      for (const offer of Object.values(onDemand)) {
        for (const dim of Object.values(offer.priceDimensions ?? {})) {
          const usd = Number(dim.pricePerUnit?.USD);
          if (Number.isFinite(usd) && usd > 0) return usd;
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  public async estimateEc2MonthlyCost(options: {
    instanceType: string;
    region: string;
    operatingSystem?: 'Linux' | 'Windows';
    instanceCount?: number;
  }): Promise<CostEstimateResult> {
    const location = REGION_TO_AWS_LOCATION[options.region];
    if (!location) {
      return {
        monthlyUsd: null,
        hourlyUsd: null,
        source: 'unavailable',
        note: `No AWS Pricing location mapping for ${options.region}`,
      };
    }

    try {
      const res = await this.pricing.send(
        new GetProductsCommand({
          ServiceCode: 'AmazonEC2',
          Filters: [
            { Type: 'TERM_MATCH', Field: 'instanceType', Value: options.instanceType },
            { Type: 'TERM_MATCH', Field: 'location', Value: location },
            {
              Type: 'TERM_MATCH',
              Field: 'operatingSystem',
              Value: options.operatingSystem ?? 'Linux',
            },
            { Type: 'TERM_MATCH', Field: 'tenancy', Value: 'Shared' },
            { Type: 'TERM_MATCH', Field: 'preInstalledSw', Value: 'NA' },
            { Type: 'TERM_MATCH', Field: 'capacitystatus', Value: 'Used' },
          ],
          MaxResults: 1,
        }),
      );
      const hourly = this.extractUsdFromPriceList(res.PriceList);
      if (hourly === null) {
        return {
          monthlyUsd: null,
          hourlyUsd: null,
          source: 'unavailable',
          note: 'On-Demand EC2 pricing not returned for this SKU/region',
        };
      }
      const count = options.instanceCount ?? 1;
      return {
        monthlyUsd: hourly * 730 * count,
        hourlyUsd: hourly * count,
        source: 'aws-pricing-api',
        note: `Estimate based on AWS On-Demand hourly rate (${count} x ${options.instanceType}, 730 hrs/mo, excluding EBS/data transfer)`,
      };
    } catch {
      return {
        monthlyUsd: null,
        hourlyUsd: null,
        source: 'unavailable',
        note: 'Pricing API unavailable or not permitted (pricing:GetProducts)',
      };
    }
  }

  public async estimateRdsMonthlyCost(options: {
    instanceClass: string;
    region: string;
    databaseEngine: string;
    multiAz?: boolean;
  }): Promise<CostEstimateResult> {
    const location = REGION_TO_AWS_LOCATION[options.region];
    if (!location) {
      return {
        monthlyUsd: null,
        hourlyUsd: null,
        source: 'unavailable',
        note: 'Region pricing mapping unavailable',
      };
    }

    const engineMap: Record<string, string> = {
      postgres: 'PostgreSQL',
      mysql: 'MySQL',
      mariadb: 'MariaDB',
      'aurora-postgresql': 'Aurora PostgreSQL',
      'aurora-mysql': 'Aurora MySQL',
    };

    try {
      const res = await this.pricing.send(
        new GetProductsCommand({
          ServiceCode: 'AmazonRDS',
          Filters: [
            { Type: 'TERM_MATCH', Field: 'instanceType', Value: options.instanceClass },
            { Type: 'TERM_MATCH', Field: 'location', Value: location },
            {
              Type: 'TERM_MATCH',
              Field: 'databaseEngine',
              Value: engineMap[options.databaseEngine] ?? 'PostgreSQL',
            },
            {
              Type: 'TERM_MATCH',
              Field: 'deploymentOption',
              Value: options.multiAz ? 'Multi-AZ' : 'Single-AZ',
            },
          ],
          MaxResults: 1,
        }),
      );
      const hourly = this.extractUsdFromPriceList(res.PriceList);
      if (hourly === null) {
        return {
          monthlyUsd: null,
          hourlyUsd: null,
          source: 'unavailable',
          note: 'RDS On-Demand SKU not found',
        };
      }
      return {
        monthlyUsd: hourly * 730,
        hourlyUsd: hourly,
        source: 'aws-pricing-api',
        note: `Estimate based on AWS RDS ${options.multiAz ? 'Multi-AZ' : 'Single-AZ'} compute rate (excluding storage/backup I/O)`,
      };
    } catch {
      return {
        monthlyUsd: null,
        hourlyUsd: null,
        source: 'unavailable',
        note: 'Pricing API unavailable',
      };
    }
  }
}
