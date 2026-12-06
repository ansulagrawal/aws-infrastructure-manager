import { DescribeRegionsCommand, EC2Client } from '@aws-sdk/client-ec2';
import type { AwsCredentialIdentityProvider } from '@smithy/types';
import { getAwsRequestHandlerConfig } from '../aws/clients/http-agent.js';
import { awsRegionSchema } from '../utils/validation.js';

export interface AwsRegionInfo {
  code: string;
  name: string;
}

export const COMMON_AWS_REGIONS: AwsRegionInfo[] = [
  { code: 'us-east-1', name: 'US East (N. Virginia)' },
  { code: 'us-east-2', name: 'US East (Ohio)' },
  { code: 'us-west-1', name: 'US West (N. California)' },
  { code: 'us-west-2', name: 'US West (Oregon)' },
  { code: 'ap-south-1', name: 'Asia Pacific (Mumbai)' },
  { code: 'ap-south-2', name: 'Asia Pacific (Hyderabad)' },
  { code: 'ap-southeast-1', name: 'Asia Pacific (Singapore)' },
  { code: 'ap-southeast-2', name: 'Asia Pacific (Sydney)' },
  { code: 'ap-northeast-1', name: 'Asia Pacific (Tokyo)' },
  { code: 'ap-northeast-2', name: 'Asia Pacific (Seoul)' },
  { code: 'eu-west-1', name: 'Europe (Ireland)' },
  { code: 'eu-west-2', name: 'Europe (London)' },
  { code: 'eu-central-1', name: 'Europe (Frankfurt)' },
  { code: 'eu-north-1', name: 'Europe (Stockholm)' },
  { code: 'ca-central-1', name: 'Canada (Central)' },
  { code: 'sa-east-1', name: 'South America (Sao Paulo)' },
  { code: 'me-central-1', name: 'Middle East (UAE)' },
];

export class RegionManager {
  private activeRegion: string;

  constructor(initialRegion = 'us-east-1') {
    this.activeRegion = awsRegionSchema.parse(initialRegion);
  }

  public getRegion(): string {
    return this.activeRegion;
  }

  public setRegion(region: string): string {
    this.activeRegion = awsRegionSchema.parse(region);
    return this.activeRegion;
  }

  public async listAvailableRegions(
    credentials?: AwsCredentialIdentityProvider,
  ): Promise<AwsRegionInfo[]> {
    if (!credentials) {
      return COMMON_AWS_REGIONS;
    }

    try {
      const ec2 = new EC2Client({
        region: this.activeRegion,
        credentials,
        requestHandler: getAwsRequestHandlerConfig(),
      });
      const res = await ec2.send(new DescribeRegionsCommand({ AllRegions: false }));
      const nameByCode = new Map(COMMON_AWS_REGIONS.map((r) => [r.code, r.name]));
      const discovered = (res.Regions ?? [])
        .map((r) => r.RegionName)
        .filter((code): code is string => Boolean(code))
        .sort()
        .map((code) => ({
          code,
          name: nameByCode.get(code) ?? code,
        }));
      return discovered.length > 0 ? discovered : COMMON_AWS_REGIONS;
    } catch {
      return COMMON_AWS_REGIONS;
    }
  }
}
