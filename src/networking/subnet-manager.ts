import {
  CreateSubnetCommand,
  DescribeAvailabilityZonesCommand,
  DescribeInternetGatewaysCommand,
  DescribeNatGatewaysCommand,
  DescribeNetworkAclsCommand,
  DescribeRouteTablesCommand,
  DescribeSubnetsCommand,
  DescribeVpcEndpointsCommand,
  DescribeVpcsCommand,
  type EC2Client,
  type InternetGateway,
  ModifySubnetAttributeCommand,
  type NatGateway,
  type NetworkAcl,
  type RouteTable,
  type Subnet,
  type Vpc,
  type VpcEndpoint,
} from '@aws-sdk/client-ec2';
import { classifyAwsError } from '../utils/errors.js';
import { normalizeTags, toAwsTags } from '../utils/format.js';

export interface ClassifiedSubnet {
  subnetId: string;
  vpcId: string;
  cidrBlock: string;
  availabilityZone: string;
  mapPublicIpOnLaunch: boolean;
  tier: 'public' | 'private';
  routeTableId?: string;
  name?: string;
  tags: Record<string, string>;
}

export interface VpcTopology {
  vpc: Vpc;
  name?: string;
  subnets: ClassifiedSubnet[];
  internetGateways: InternetGateway[];
  natGateways: NatGateway[];
  routeTables: RouteTable[];
  networkAcls: NetworkAcl[];
  vpcEndpoints: VpcEndpoint[];
}

export class SubnetManager {
  constructor(private readonly ec2: EC2Client) {}

  public async listAvailabilityZones(): Promise<string[]> {
    try {
      const res = await this.ec2.send(
        new DescribeAvailabilityZonesCommand({
          Filters: [{ Name: 'state', Values: ['available'] }],
        }),
      );
      return (res.AvailabilityZones ?? [])
        .map((az) => az.ZoneName)
        .filter((z): z is string => Boolean(z))
        .sort();
    } catch (error) {
      throw classifyAwsError(error, 'List availability zones');
    }
  }

  public async listSubnets(vpcId?: string): Promise<ClassifiedSubnet[]> {
    try {
      const filters = vpcId ? [{ Name: 'vpc-id', Values: [vpcId] }] : undefined;
      const [subRes, rtRes] = await Promise.all([
        this.ec2.send(new DescribeSubnetsCommand({ Filters: filters })),
        this.ec2.send(new DescribeRouteTablesCommand({ Filters: filters })),
      ]);

      const routeTables = rtRes.RouteTables ?? [];
      return (subRes.Subnets ?? []).map((sub) => this.classifySubnet(sub, routeTables));
    } catch (error) {
      throw classifyAwsError(error, 'List subnets');
    }
  }

  public classifySubnet(subnet: Subnet, routeTables: RouteTable[]): ClassifiedSubnet {
    const subnetId = subnet.SubnetId ?? '';
    const vpcId = subnet.VpcId ?? '';

    const explicitRt = routeTables.find((rt) =>
      rt.Associations?.some((assoc) => assoc.SubnetId === subnetId),
    );
    const mainRt = routeTables.find(
      (rt) => rt.VpcId === vpcId && rt.Associations?.some((assoc) => assoc.Main),
    );
    const effectiveRt = explicitRt ?? mainRt;

    const hasIgwDefaultRoute = Boolean(
      effectiveRt?.Routes?.some(
        (r) =>
          (r.DestinationCidrBlock === '0.0.0.0/0' || r.DestinationIpv6CidrBlock === '::/0') &&
          r.GatewayId?.startsWith('igw-'),
      ),
    );

    const tags = normalizeTags(subnet.Tags);
    return {
      subnetId,
      vpcId,
      cidrBlock: subnet.CidrBlock ?? '',
      availabilityZone: subnet.AvailabilityZone ?? '',
      mapPublicIpOnLaunch: Boolean(subnet.MapPublicIpOnLaunch),
      tier: hasIgwDefaultRoute ? 'public' : 'private',
      routeTableId: effectiveRt?.RouteTableId,
      name: tags['Name'],
      tags,
    };
  }

  public async createSubnet(options: {
    vpcId: string;
    cidrBlock: string;
    availabilityZone: string;
    name: string;
    mapPublicIpOnLaunch?: boolean;
    tags?: Record<string, string>;
  }): Promise<Subnet> {
    try {
      const res = await this.ec2.send(
        new CreateSubnetCommand({
          VpcId: options.vpcId,
          CidrBlock: options.cidrBlock,
          AvailabilityZone: options.availabilityZone,
          TagSpecifications: [
            {
              ResourceType: 'subnet',
              Tags: toAwsTags({
                Name: options.name,
                ManagedBy: 'aws-infrastructure-manager',
                ...options.tags,
              }),
            },
          ],
        }),
      );

      const subnet = res.Subnet;
      if (subnet?.SubnetId && options.mapPublicIpOnLaunch) {
        await this.ec2.send(
          new ModifySubnetAttributeCommand({
            SubnetId: subnet.SubnetId,
            MapPublicIpOnLaunch: { Value: true },
          }),
        );
      }

      if (!subnet) {
        throw new Error('EC2 CreateSubnet returned empty subnet.');
      }
      return subnet;
    } catch (error) {
      throw classifyAwsError(error, `Create subnet ${options.name}`);
    }
  }
}
