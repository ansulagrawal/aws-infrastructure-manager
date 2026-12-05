import { GetProductsCommand, type PricingClient } from '@aws-sdk/client-pricing';
import type { ApplicationBlueprint } from '../../config/schemas/index.js';
import { PricingProvider } from './pricing-provider.js';

export interface CostLineItem {
  component: string;
  configuration: string;
  estimatedMonthlyUsd: number | null;
  source: 'aws-pricing-api' | 'unavailable';
  note: string;
}

export interface DeploymentCostReport {
  items: CostLineItem[];
  totalKnownMonthlyUsd: number;
  hasUnavailableItems: boolean;
  costWarnings: string[];
}

const REGION_TO_LOCATION: Record<string, string> = {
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

export class CostEstimator {
  private readonly pricingProvider: PricingProvider;

  constructor(private readonly pricing: PricingClient) {
    this.pricingProvider = new PricingProvider(pricing);
  }

  private extractUsd(priceList?: string[]): number | null {
    if (!priceList || priceList.length === 0) return null;
    try {
      const parsed = JSON.parse(priceList[0]!) as {
        terms?: {
          OnDemand?: Record<
            string,
            { priceDimensions?: Record<string, { pricePerUnit?: { USD?: string } }> }
          >;
        };
      };
      for (const offer of Object.values(parsed.terms?.OnDemand ?? {})) {
        for (const dim of Object.values(offer.priceDimensions ?? {})) {
          const val = Number(dim.pricePerUnit?.USD);
          if (Number.isFinite(val) && val > 0) return val;
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  private async queryUnitPrice(
    serviceCode: string,
    filters: Array<{ Field: string; Value: string }>,
  ): Promise<number | null> {
    try {
      const res = await this.pricing.send(
        new GetProductsCommand({
          ServiceCode: serviceCode,
          Filters: filters.map((f) => ({ Type: 'TERM_MATCH', Field: f.Field, Value: f.Value })),
          MaxResults: 1,
        }),
      );
      return this.extractUsd(res.PriceList);
    } catch {
      return null;
    }
  }

  public async estimateFargateMonthlyCost(options: {
    region: string;
    cpuUnits: number;
    memoryMb: number;
    desiredCount: number;
  }): Promise<CostLineItem> {
    const location = REGION_TO_LOCATION[options.region];
    if (!location) {
      return {
        component: 'ECS Fargate Compute',
        configuration: `${options.desiredCount}x (${options.cpuUnits} CPU, ${options.memoryMb} MB)`,
        estimatedMonthlyUsd: null,
        source: 'unavailable',
        note: `No pricing region mapping for ${options.region}`,
      };
    }

    const [vcpuHr, gbHr] = await Promise.all([
      this.queryUnitPrice('AmazonECS', [
        { Field: 'location', Value: location },
        { Field: 'usagetype', Value: 'Fargate-vCPU-Hours:perCPU' },
      ]),
      this.queryUnitPrice('AmazonECS', [
        { Field: 'location', Value: location },
        { Field: 'usagetype', Value: 'Fargate-GB-Hours' },
      ]),
    ]);

    if (vcpuHr === null || gbHr === null) {
      return {
        component: 'ECS Fargate Compute',
        configuration: `${options.desiredCount}x (${options.cpuUnits} CPU, ${options.memoryMb} MB)`,
        estimatedMonthlyUsd: null,
        source: 'unavailable',
        note: 'Fargate Pricing API SKU unavailable or not permitted',
      };
    }

    const vcpus = options.cpuUnits / 1024;
    const memGb = options.memoryMb / 1024;
    const monthly = (vcpus * vcpuHr + memGb * gbHr) * 730 * options.desiredCount;
    return {
      component: 'ECS Fargate Compute',
      configuration: `${options.desiredCount}x (${vcpus} vCPU, ${memGb} GB)`,
      estimatedMonthlyUsd: monthly,
      source: 'aws-pricing-api',
      note: 'AWS Pricing API On-Demand Fargate vCPU + GB-hours (730 hrs/mo)',
    };
  }

  public async estimateAlbMonthlyCost(region: string): Promise<CostLineItem> {
    const location = REGION_TO_LOCATION[region];
    if (!location) {
      return {
        component: 'Application Load Balancer',
        configuration: 'Base ALB hourly',
        estimatedMonthlyUsd: null,
        source: 'unavailable',
        note: `No pricing region mapping for ${region}`,
      };
    }
    const hourly = await this.queryUnitPrice('AWSELB', [
      { Field: 'location', Value: location },
      { Field: 'productFamily', Value: 'Load Balancer-Application' },
      { Field: 'group', Value: 'ELB:Balancer' },
    ]);
    if (hourly === null) {
      return {
        component: 'Application Load Balancer',
        configuration: 'Base ALB hourly',
        estimatedMonthlyUsd: null,
        source: 'unavailable',
        note: 'ALB Pricing API SKU unavailable (LCU traffic charges also apply)',
      };
    }
    return {
      component: 'Application Load Balancer',
      configuration: 'Base ALB (excluding LCU traffic)',
      estimatedMonthlyUsd: hourly * 730,
      source: 'aws-pricing-api',
      note: '730 hrs/mo base ALB fee; variable LCU usage billed separately',
    };
  }

  public async estimateNatGatewayMonthlyCost(region: string, count: number): Promise<CostLineItem> {
    if (count <= 0) {
      return {
        component: 'NAT Gateway',
        configuration: 'None',
        estimatedMonthlyUsd: 0,
        source: 'aws-pricing-api',
        note: 'No NAT Gateway configured',
      };
    }
    const location = REGION_TO_LOCATION[region];
    if (!location) {
      return {
        component: 'NAT Gateway',
        configuration: `${count}x NAT Gateway`,
        estimatedMonthlyUsd: null,
        source: 'unavailable',
        note: `No pricing region mapping for ${region}`,
      };
    }
    const hourly = await this.queryUnitPrice('AmazonEC2', [
      { Field: 'location', Value: location },
      { Field: 'productFamily', Value: 'NAT Gateway' },
    ]);
    if (hourly === null) {
      return {
        component: 'NAT Gateway',
        configuration: `${count}x NAT Gateway`,
        estimatedMonthlyUsd: null,
        source: 'unavailable',
        note: 'NAT Gateway Pricing API SKU unavailable (data processing fees also apply)',
      };
    }
    return {
      component: 'NAT Gateway',
      configuration: `${count}x NAT Gateway (excluding GB processed)`,
      estimatedMonthlyUsd: hourly * 730 * count,
      source: 'aws-pricing-api',
      note: `${count} x 730 hrs/mo; per-GB NAT data processing billed separately`,
    };
  }

  public collectCostWarnings(blueprint: ApplicationBlueprint): string[] {
    const warnings: string[] = [];

    if (!blueprint.network.useExistingVpc && blueprint.network.preset !== 'cost-optimized') {
      warnings.push(
        'NAT Gateway provisioning incurs continuous hourly charges plus per-GB data processing.',
      );
    }
    if (blueprint.database?.enabled && !blueprint.database.useExisting) {
      if (blueprint.database.multiAz) {
        warnings.push(
          'Multi-AZ RDS doubles database compute and storage costs compared to Single-AZ.',
        );
      }
      if (blueprint.database.allocatedStorageGb >= 500) {
        warnings.push(
          `Large RDS storage allocation (${blueprint.database.allocatedStorageGb} GiB) increases monthly storage cost.`,
        );
      }
    }
    if (blueprint.compute.type === 'ecs-fargate' && blueprint.compute.desiredCount >= 4) {
      warnings.push(
        `High Fargate task count (${blueprint.compute.desiredCount}) multiplies compute billing.`,
      );
    }
    if (blueprint.compute.type === 'ec2' && blueprint.compute.ec2?.instanceType) {
      const t = blueprint.compute.ec2.instanceType;
      if (/\.(2xlarge|4xlarge|8xlarge|12xlarge|16xlarge|24xlarge)/.test(t)) {
        warnings.push(`Large EC2 instance type (${t}) carries significant hourly compute costs.`);
      }
    }
    if (blueprint.network.alb?.enabled && !blueprint.network.alb.useExisting) {
      warnings.push(
        'Dedicated Application Load Balancer adds fixed hourly + LCU costs; consider sharing an ALB across apps in non-prod.',
      );
    }

    return warnings;
  }

  public async estimateBlueprintDeployment(
    blueprint: ApplicationBlueprint,
  ): Promise<DeploymentCostReport> {
    const region = blueprint.application.region;
    const items: CostLineItem[] = [];

    if (blueprint.compute.type === 'ecs-fargate') {
      items.push(
        await this.estimateFargateMonthlyCost({
          region,
          cpuUnits: blueprint.compute.cpu,
          memoryMb: blueprint.compute.memory,
          desiredCount: blueprint.compute.desiredCount,
        }),
      );
    } else if (blueprint.compute.ec2) {
      const ec2Cost = await this.pricingProvider.estimateEc2MonthlyCost({
        instanceType: blueprint.compute.ec2.instanceType,
        region,
        operatingSystem: blueprint.compute.ec2.osFamily === 'windows' ? 'Windows' : 'Linux',
        instanceCount: blueprint.compute.desiredCount,
      });
      items.push({
        component: 'EC2 Compute',
        configuration: `${blueprint.compute.desiredCount}x ${blueprint.compute.ec2.instanceType}`,
        estimatedMonthlyUsd: ec2Cost.monthlyUsd,
        source: ec2Cost.source,
        note: ec2Cost.note,
      });
    }

    if (blueprint.network.alb?.enabled && !blueprint.network.alb.useExisting) {
      items.push(await this.estimateAlbMonthlyCost(region));
    }

    if (!blueprint.network.useExistingVpc && blueprint.network.preset !== 'cost-optimized') {
      items.push(await this.estimateNatGatewayMonthlyCost(region, 1));
    }

    if (blueprint.database?.enabled && !blueprint.database.useExisting) {
      const dbCost = await this.pricingProvider.estimateRdsMonthlyCost({
        instanceClass: blueprint.database.instanceClass,
        region,
        databaseEngine: blueprint.database.engine,
        multiAz: blueprint.database.multiAz,
      });
      items.push({
        component: `RDS (${blueprint.database.engine})`,
        configuration: `${blueprint.database.instanceClass} (${blueprint.database.multiAz ? 'Multi-AZ' : 'Single-AZ'})`,
        estimatedMonthlyUsd: dbCost.monthlyUsd,
        source: dbCost.source,
        note: dbCost.note,
      });
    }

    const totalKnownMonthlyUsd = items.reduce(
      (sum, item) => sum + (item.estimatedMonthlyUsd ?? 0),
      0,
    );

    return {
      items,
      totalKnownMonthlyUsd,
      hasUnavailableItems: items.some((i) => i.estimatedMonthlyUsd === null),
      costWarnings: this.collectCostWarnings(blueprint),
    };
  }
}
