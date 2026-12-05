import {
  AllocateAddressCommand,
  AssociateRouteTableCommand,
  AttachInternetGatewayCommand,
  CreateInternetGatewayCommand,
  CreateNatGatewayCommand,
  CreateRouteCommand,
  CreateRouteTableCommand,
  CreateVpcCommand,
  CreateVpcEndpointCommand,
  DeleteInternetGatewayCommand,
  DeleteNatGatewayCommand,
  DeleteRouteTableCommand,
  DeleteSubnetCommand,
  DeleteVpcCommand,
  DescribeInternetGatewaysCommand,
  DescribeNatGatewaysCommand,
  DescribeNetworkAclsCommand,
  DescribeRouteTablesCommand,
  DescribeVpcEndpointsCommand,
  DescribeVpcsCommand,
  DetachInternetGatewayCommand,
  type EC2Client,
  ModifyVpcAttributeCommand,
  type Vpc,
} from '@aws-sdk/client-ec2';
import { pollWithBackoff } from '../core/execution-engine.js';
import { classifyAwsError } from '../utils/errors.js';
import { normalizeTags, toAwsTags } from '../utils/format.js';
import { SubnetManager, type VpcTopology } from './subnet-manager.js';

export type VpcPresetName = 'simple' | 'cost-optimized' | 'highly-available';

export interface CreateVpcPresetOptions {
  name: string;
  environment: string;
  cidrBlock: string;
  preset: VpcPresetName;
  azCount?: number;
  natGatewayMode: 'none' | 'single' | 'per-az';
  createS3GatewayEndpoint?: boolean;
  tags?: Record<string, string>;
}

export interface CreatedVpcTopology {
  vpcId: string;
  internetGatewayId: string;
  natGatewayIds: string[];
  publicSubnetIds: string[];
  privateAppSubnetIds: string[];
  privateDbSubnetIds: string[];
  publicRouteTableId: string;
  privateRouteTableIds: string[];
  s3EndpointId?: string;
}

export function derivePresetSubnetCidrs(
  vpcCidr: string,
  azCount: number,
): {
  publicCidrs: string[];
  privateAppCidrs: string[];
  privateDbCidrs: string[];
} {
  const [baseIp] = vpcCidr.split('/');
  const octets = (baseIp ?? '10.0.0.0').split('.').map(Number);
  const b0 = octets[0] ?? 10;
  const b1 = octets[1] ?? 0;

  const publicCidrs: string[] = [];
  const privateAppCidrs: string[] = [];
  const privateDbCidrs: string[] = [];

  for (let i = 0; i < azCount; i++) {
    publicCidrs.push(`${b0}.${b1}.${i * 16}.0/24`);
    privateAppCidrs.push(`${b0}.${b1}.${i * 16 + 1}.0/24`);
    privateDbCidrs.push(`${b0}.${b1}.${i * 16 + 2}.0/24`);
  }

  return { publicCidrs, privateAppCidrs, privateDbCidrs };
}

export class VpcManager {
  private readonly subnetMgr: SubnetManager;

  constructor(private readonly ec2: EC2Client) {
    this.subnetMgr = new SubnetManager(ec2);
  }

  public async listVpcs(): Promise<
    Array<{
      vpcId: string;
      cidrBlock: string;
      isDefault: boolean;
      name?: string;
      tags: Record<string, string>;
    }>
  > {
    try {
      const res = await this.ec2.send(new DescribeVpcsCommand({}));
      return (res.Vpcs ?? []).map((v: Vpc) => {
        const tags = normalizeTags(v.Tags);
        return {
          vpcId: v.VpcId ?? '',
          cidrBlock: v.CidrBlock ?? '',
          isDefault: Boolean(v.IsDefault),
          name: tags['Name'],
          tags,
        };
      });
    } catch (error) {
      throw classifyAwsError(error, 'List VPCs');
    }
  }

  public async inspectVpc(vpcId: string): Promise<VpcTopology> {
    try {
      const [vpcRes, subnets, igwRes, natRes, rtRes, naclRes, vpceRes] = await Promise.all([
        this.ec2.send(new DescribeVpcsCommand({ VpcIds: [vpcId] })),
        this.subnetMgr.listSubnets(vpcId),
        this.ec2.send(
          new DescribeInternetGatewaysCommand({
            Filters: [{ Name: 'attachment.vpc-id', Values: [vpcId] }],
          }),
        ),
        this.ec2.send(
          new DescribeNatGatewaysCommand({ Filter: [{ Name: 'vpc-id', Values: [vpcId] }] }),
        ),
        this.ec2.send(
          new DescribeRouteTablesCommand({ Filters: [{ Name: 'vpc-id', Values: [vpcId] }] }),
        ),
        this.ec2.send(
          new DescribeNetworkAclsCommand({ Filters: [{ Name: 'vpc-id', Values: [vpcId] }] }),
        ),
        this.ec2.send(
          new DescribeVpcEndpointsCommand({ Filters: [{ Name: 'vpc-id', Values: [vpcId] }] }),
        ),
      ]);

      const vpc = vpcRes.Vpcs?.[0];
      if (!vpc) {
        throw new Error(`VPC ${vpcId} not found.`);
      }
      const tags = normalizeTags(vpc.Tags);
      return {
        vpc,
        name: tags['Name'],
        subnets,
        internetGateways: igwRes.InternetGateways ?? [],
        natGateways: natRes.NatGateways ?? [],
        routeTables: rtRes.RouteTables ?? [],
        networkAcls: naclRes.NetworkAcls ?? [],
        vpcEndpoints: vpceRes.VpcEndpoints ?? [],
      };
    } catch (error) {
      throw classifyAwsError(error, `Inspect VPC ${vpcId}`);
    }
  }

  public async createVpcFromPreset(options: CreateVpcPresetOptions): Promise<CreatedVpcTopology> {
    const azs = await this.subnetMgr.listAvailabilityZones();
    const desiredAzCount =
      options.azCount ??
      (options.preset === 'highly-available' ? Math.min(3, Math.max(2, azs.length)) : 2);
    const selectedAzs = azs.slice(0, Math.min(desiredAzCount, azs.length));
    if (selectedAzs.length < 2) {
      throw new Error('At least 2 Availability Zones are required for ALB / RDS compatibility.');
    }

    const baseTags = {
      ManagedBy: 'aws-infrastructure-manager',
      Environment: options.environment,
      ...options.tags,
    };

    try {
      const vpcRes = await this.ec2.send(
        new CreateVpcCommand({
          CidrBlock: options.cidrBlock,
          TagSpecifications: [
            { ResourceType: 'vpc', Tags: toAwsTags({ Name: options.name, ...baseTags }) },
          ],
        }),
      );
      const vpcId = vpcRes.Vpc?.VpcId;
      if (!vpcId) throw new Error('CreateVpc did not return a VpcId.');

      await this.ec2.send(
        new ModifyVpcAttributeCommand({ VpcId: vpcId, EnableDnsSupport: { Value: true } }),
      );
      await this.ec2.send(
        new ModifyVpcAttributeCommand({ VpcId: vpcId, EnableDnsHostnames: { Value: true } }),
      );

      const igwRes = await this.ec2.send(
        new CreateInternetGatewayCommand({
          TagSpecifications: [
            {
              ResourceType: 'internet-gateway',
              Tags: toAwsTags({ Name: `${options.name}-igw`, ...baseTags }),
            },
          ],
        }),
      );
      const igwId = igwRes.InternetGateway?.InternetGatewayId;
      if (!igwId) throw new Error('CreateInternetGateway returned empty InternetGatewayId.');
      await this.ec2.send(
        new AttachInternetGatewayCommand({ InternetGatewayId: igwId, VpcId: vpcId }),
      );

      const { publicCidrs, privateAppCidrs, privateDbCidrs } = derivePresetSubnetCidrs(
        options.cidrBlock,
        selectedAzs.length,
      );

      const publicSubnetIds: string[] = [];
      const privateAppSubnetIds: string[] = [];
      const privateDbSubnetIds: string[] = [];

      for (let i = 0; i < selectedAzs.length; i++) {
        const az = selectedAzs[i]!;
        const pubSub = await this.subnetMgr.createSubnet({
          vpcId,
          cidrBlock: publicCidrs[i]!,
          availabilityZone: az,
          name: `${options.name}-public-${az}`,
          mapPublicIpOnLaunch: true,
          tags: { ...baseTags, Tier: 'public' },
        });
        publicSubnetIds.push(pubSub.SubnetId!);

        const appSub = await this.subnetMgr.createSubnet({
          vpcId,
          cidrBlock: privateAppCidrs[i]!,
          availabilityZone: az,
          name: `${options.name}-private-app-${az}`,
          mapPublicIpOnLaunch: false,
          tags: { ...baseTags, Tier: 'private-app' },
        });
        privateAppSubnetIds.push(appSub.SubnetId!);

        const dbSub = await this.subnetMgr.createSubnet({
          vpcId,
          cidrBlock: privateDbCidrs[i]!,
          availabilityZone: az,
          name: `${options.name}-private-db-${az}`,
          mapPublicIpOnLaunch: false,
          tags: { ...baseTags, Tier: 'private-db' },
        });
        privateDbSubnetIds.push(dbSub.SubnetId!);
      }

      // Public Route Table -> IGW
      const pubRtRes = await this.ec2.send(
        new CreateRouteTableCommand({
          VpcId: vpcId,
          TagSpecifications: [
            {
              ResourceType: 'route-table',
              Tags: toAwsTags({ Name: `${options.name}-public-rt`, ...baseTags }),
            },
          ],
        }),
      );
      const publicRouteTableId = pubRtRes.RouteTable?.RouteTableId;
      if (!publicRouteTableId) throw new Error('CreateRouteTable returned empty RouteTableId.');
      await this.ec2.send(
        new CreateRouteCommand({
          RouteTableId: publicRouteTableId,
          DestinationCidrBlock: '0.0.0.0/0',
          GatewayId: igwId,
        }),
      );
      for (const pubSubId of publicSubnetIds) {
        await this.ec2.send(
          new AssociateRouteTableCommand({ RouteTableId: publicRouteTableId, SubnetId: pubSubId }),
        );
      }

      // NAT Gateways (none | single | per-az)
      const natGatewayIds: string[] = [];
      const natCount =
        options.natGatewayMode === 'none'
          ? 0
          : options.natGatewayMode === 'single'
            ? 1
            : publicSubnetIds.length;

      for (let i = 0; i < natCount; i++) {
        const eip = await this.ec2.send(
          new AllocateAddressCommand({
            Domain: 'vpc',
            TagSpecifications: [
              {
                ResourceType: 'elastic-ip',
                Tags: toAwsTags({ Name: `${options.name}-nat-eip-${i + 1}`, ...baseTags }),
              },
            ],
          }),
        );
        const nat = await this.ec2.send(
          new CreateNatGatewayCommand({
            SubnetId: publicSubnetIds[i]!,
            AllocationId: eip.AllocationId!,
            TagSpecifications: [
              {
                ResourceType: 'natgateway',
                Tags: toAwsTags({ Name: `${options.name}-nat-${i + 1}`, ...baseTags }),
              },
            ],
          }),
        );
        const natId = nat.NatGateway?.NatGatewayId;
        if (!natId) throw new Error('CreateNatGateway returned empty NatGatewayId.');
        natGatewayIds.push(natId);
      }

      if (natGatewayIds.length > 0) {
        await pollWithBackoff({
          label: 'NAT Gateway availability',
          initialDelayMs: 5000,
          timeoutMs: 300000,
          check: async () => {
            const res = await this.ec2.send(
              new DescribeNatGatewaysCommand({ NatGatewayIds: natGatewayIds }),
            );
            const states = (res.NatGateways ?? []).map((n) => n.State);
            if (states.some((s) => s === 'failed')) {
              return { done: false, failed: true, reason: 'NAT Gateway failed to provision' };
            }
            return {
              done: states.every((s) => s === 'available'),
              statusText: `NAT Gateway states: ${states.join(', ')}`,
            };
          },
        });
      }

      const privateRouteTableIds: string[] = [];
      if (natGatewayIds.length <= 1) {
        const privRtRes = await this.ec2.send(
          new CreateRouteTableCommand({
            VpcId: vpcId,
            TagSpecifications: [
              {
                ResourceType: 'route-table',
                Tags: toAwsTags({ Name: `${options.name}-private-rt`, ...baseTags }),
              },
            ],
          }),
        );
        const privRtId = privRtRes.RouteTable?.RouteTableId;
        if (!privRtId) throw new Error('CreateRouteTable returned empty RouteTableId.');
        privateRouteTableIds.push(privRtId);

        if (natGatewayIds[0]) {
          await this.ec2.send(
            new CreateRouteCommand({
              RouteTableId: privRtId,
              DestinationCidrBlock: '0.0.0.0/0',
              NatGatewayId: natGatewayIds[0],
            }),
          );
        }
        for (const subId of [...privateAppSubnetIds, ...privateDbSubnetIds]) {
          await this.ec2.send(
            new AssociateRouteTableCommand({ RouteTableId: privRtId, SubnetId: subId }),
          );
        }
      } else {
        for (let i = 0; i < selectedAzs.length; i++) {
          const privRtRes = await this.ec2.send(
            new CreateRouteTableCommand({
              VpcId: vpcId,
              TagSpecifications: [
                {
                  ResourceType: 'route-table',
                  Tags: toAwsTags({ Name: `${options.name}-private-rt-${i + 1}`, ...baseTags }),
                },
              ],
            }),
          );
          const privRtId = privRtRes.RouteTable?.RouteTableId;
          if (!privRtId) throw new Error('CreateRouteTable returned empty RouteTableId.');
          privateRouteTableIds.push(privRtId);
          await this.ec2.send(
            new CreateRouteCommand({
              RouteTableId: privRtId,
              DestinationCidrBlock: '0.0.0.0/0',
              NatGatewayId: natGatewayIds[i]!,
            }),
          );
          await this.ec2.send(
            new AssociateRouteTableCommand({
              RouteTableId: privRtId,
              SubnetId: privateAppSubnetIds[i]!,
            }),
          );
          await this.ec2.send(
            new AssociateRouteTableCommand({
              RouteTableId: privRtId,
              SubnetId: privateDbSubnetIds[i]!,
            }),
          );
        }
      }

      let s3EndpointId: string | undefined;
      if (options.createS3GatewayEndpoint && privateRouteTableIds.length > 0) {
        const region = await this.ec2.config.region();
        const ep = await this.ec2.send(
          new CreateVpcEndpointCommand({
            VpcId: vpcId,
            ServiceName: `com.amazonaws.${region}.s3`,
            VpcEndpointType: 'Gateway',
            RouteTableIds: [publicRouteTableId, ...privateRouteTableIds],
          }),
        );
        s3EndpointId = ep.VpcEndpoint?.VpcEndpointId;
      }

      return {
        vpcId,
        internetGatewayId: igwId,
        natGatewayIds,
        publicSubnetIds,
        privateAppSubnetIds,
        privateDbSubnetIds,
        publicRouteTableId,
        privateRouteTableIds,
        s3EndpointId,
      };
    } catch (error) {
      throw classifyAwsError(error, `Create VPC preset ${options.name}`);
    }
  }

  public async deleteVpcSafely(vpcId: string): Promise<void> {
    const topology = await this.inspectVpc(vpcId);
    try {
      for (const nat of topology.natGateways) {
        if (nat.NatGatewayId && nat.State !== 'deleted') {
          await this.ec2.send(new DeleteNatGatewayCommand({ NatGatewayId: nat.NatGatewayId }));
        }
      }
      for (const sub of topology.subnets) {
        await this.ec2.send(new DeleteSubnetCommand({ SubnetId: sub.subnetId }));
      }
      for (const igw of topology.internetGateways) {
        if (igw.InternetGatewayId) {
          await this.ec2.send(
            new DetachInternetGatewayCommand({
              InternetGatewayId: igw.InternetGatewayId,
              VpcId: vpcId,
            }),
          );
          await this.ec2.send(
            new DeleteInternetGatewayCommand({ InternetGatewayId: igw.InternetGatewayId }),
          );
        }
      }
      for (const rt of topology.routeTables) {
        const isMain = rt.Associations?.some((a) => a.Main);
        if (!isMain && rt.RouteTableId) {
          await this.ec2.send(new DeleteRouteTableCommand({ RouteTableId: rt.RouteTableId }));
        }
      }
      await this.ec2.send(new DeleteVpcCommand({ VpcId: vpcId }));
    } catch (error) {
      throw classifyAwsError(error, `Delete VPC ${vpcId}`);
    }
  }
}
