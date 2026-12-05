import { DependencyError } from '../utils/errors.js';
import type { ClassifiedSubnet } from './subnet-manager.js';

export interface NetworkValidationInput {
  vpcId: string;
  albSubnets?: ClassifiedSubnet[];
  albScheme?: 'internet-facing' | 'internal';
  computeSubnets?: ClassifiedSubnet[];
  dbSubnets?: ClassifiedSubnet[];
  securityGroupVpcIds?: string[];
}

export interface NetworkValidationResult {
  valid: boolean;
  warnings: string[];
  errors: string[];
}

export function validateNetworkCompatibility(
  input: NetworkValidationInput,
): NetworkValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const checkSameVpc = (label: string, subnets?: ClassifiedSubnet[]) => {
    for (const s of subnets ?? []) {
      if (s.vpcId !== input.vpcId) {
        errors.push(
          `${label} subnet ${s.subnetId} belongs to VPC ${s.vpcId}, expected ${input.vpcId}.`,
        );
      }
    }
  };

  checkSameVpc('ALB', input.albSubnets);
  checkSameVpc('Compute', input.computeSubnets);
  checkSameVpc('Database', input.dbSubnets);

  for (const sgVpc of input.securityGroupVpcIds ?? []) {
    if (sgVpc !== input.vpcId) {
      errors.push(`Security Group VPC (${sgVpc}) does not match target VPC (${input.vpcId}).`);
    }
  }

  if (input.albSubnets && input.albSubnets.length > 0) {
    const distinctAzs = new Set(input.albSubnets.map((s) => s.availabilityZone));
    if (distinctAzs.size < 2) {
      errors.push(
        'Application Load Balancer requires subnets in at least 2 distinct Availability Zones.',
      );
    }
    if (input.albScheme === 'internet-facing') {
      const nonPublic = input.albSubnets.filter((s) => s.tier !== 'public');
      if (nonPublic.length > 0) {
        errors.push(
          `Internet-facing ALB requires public subnets (with Internet Gateway route), but found private subnet(s): ${nonPublic.map((s) => s.subnetId).join(', ')}.`,
        );
      }
    }
  }

  if (input.dbSubnets && input.dbSubnets.length > 0) {
    const distinctDbAzs = new Set(input.dbSubnets.map((s) => s.availabilityZone));
    if (distinctDbAzs.size < 2) {
      errors.push(
        'RDS DB Subnet Group requires subnets in at least 2 distinct Availability Zones.',
      );
    }
    const publicDb = input.dbSubnets.filter((s) => s.tier === 'public');
    if (publicDb.length > 0) {
      warnings.push(
        `Database subnet(s) ${publicDb.map((s) => s.subnetId).join(', ')} have an Internet Gateway route. Private subnets are strongly recommended for RDS.`,
      );
    }
  }

  return {
    valid: errors.length === 0,
    warnings,
    errors,
  };
}

export function assertNetworkCompatibility(input: NetworkValidationInput): string[] {
  const result = validateNetworkCompatibility(input);
  if (!result.valid) {
    throw new DependencyError(
      `Network compatibility validation failed:\n  - ${result.errors.join('\n  - ')}`,
      'Ensure all subnets and security groups belong to the same VPC and satisfy AZ/tier requirements.',
    );
  }
  return result.warnings;
}
