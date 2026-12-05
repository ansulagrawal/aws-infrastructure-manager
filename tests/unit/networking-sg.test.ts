import { describe, expect, it, vi } from 'vitest';
import { validateNetworkCompatibility } from '../../src/networking/dependency-validator.js';
import {
  buildPresetSecurityGroupRules,
  isOverlyBroadRule,
  SecurityGroupManager,
} from '../../src/networking/security-group-manager.js';
import { SubnetManager } from '../../src/networking/subnet-manager.js';
import { derivePresetSubnetCidrs } from '../../src/networking/vpc-manager.js';

describe('Phase 3 Networking & Security Groups', () => {
  it('blocks overly broad SSH/RDP/DB rules unless explicitly allowed', async () => {
    expect(
      isOverlyBroadRule({ protocol: 'tcp', fromPort: 22, toPort: 22, cidrBlocks: ['0.0.0.0/0'] })
        .risky,
    ).toBe(true);
    expect(
      isOverlyBroadRule({
        protocol: 'tcp',
        fromPort: 5432,
        toPort: 5432,
        cidrBlocks: ['0.0.0.0/0'],
      }).risky,
    ).toBe(true);
    expect(
      isOverlyBroadRule({ protocol: 'tcp', fromPort: 443, toPort: 443, cidrBlocks: ['0.0.0.0/0'] })
        .risky,
    ).toBe(false);

    const mockEc2 = { send: vi.fn() };
    const sgMgr = new SecurityGroupManager(mockEc2 as never);

    await expect(
      sgMgr.createSecurityGroup({
        groupName: 'unsafe-sg',
        description: 'bad',
        vpcId: 'vpc-123',
        ingressRules: [{ protocol: 'tcp', fromPort: 22, toPort: 22, cidrBlocks: ['0.0.0.0/0'] }],
      }),
    ).rejects.toThrow(/Blocked overly permissive ingress rule/);

    const rdsRules = buildPresetSecurityGroupRules({
      preset: 'rds',
      dbPort: 5432,
      sourceSecurityGroupId: 'sg-app',
    });
    expect(rdsRules.ingress[0]?.sourceSecurityGroupId).toBe('sg-app');
    expect(rdsRules.ingress[0]?.fromPort).toBe(5432);
  });

  it('classifies public and private subnets based on IGW routes', () => {
    const subMgr = new SubnetManager({} as never);
    const rts = [
      {
        RouteTableId: 'rtb-pub',
        VpcId: 'vpc-1',
        Associations: [{ SubnetId: 'subnet-pub' }],
        Routes: [{ DestinationCidrBlock: '0.0.0.0/0', GatewayId: 'igw-1' }],
      },
      {
        RouteTableId: 'rtb-priv',
        VpcId: 'vpc-1',
        Associations: [{ SubnetId: 'subnet-priv' }],
        Routes: [{ DestinationCidrBlock: '0.0.0.0/0', NatGatewayId: 'nat-1' }],
      },
    ];

    const pub = subMgr.classifySubnet(
      {
        SubnetId: 'subnet-pub',
        VpcId: 'vpc-1',
        AvailabilityZone: 'us-east-1a',
        CidrBlock: '10.0.0.0/24',
      },
      rts,
    );
    const priv = subMgr.classifySubnet(
      {
        SubnetId: 'subnet-priv',
        VpcId: 'vpc-1',
        AvailabilityZone: 'us-east-1b',
        CidrBlock: '10.0.1.0/24',
      },
      rts,
    );

    expect(pub.tier).toBe('public');
    expect(priv.tier).toBe('private');
  });

  it('validates VPC, AZ coverage, and subnet tier compatibility', () => {
    const cidrs = derivePresetSubnetCidrs('10.0.0.0/16', 2);
    expect(cidrs.publicCidrs).toEqual(['10.0.0.0/24', '10.0.16.0/24']);

    const bad = validateNetworkCompatibility({
      vpcId: 'vpc-1',
      albScheme: 'internet-facing',
      albSubnets: [
        {
          subnetId: 'sub-1',
          vpcId: 'vpc-1',
          cidrBlock: '10.0.0.0/24',
          availabilityZone: 'us-east-1a',
          mapPublicIpOnLaunch: true,
          tier: 'private',
          tags: {},
        },
      ],
    });
    expect(bad.valid).toBe(false);
    expect(bad.errors.length).toBeGreaterThanOrEqual(2);
  });
});
