import * as p from '@clack/prompts';
import ora from 'ora';
import type { AppContext } from '../../cli/app.js';
import { showInfo, showKeyValue, showSuccess, showTable, showWarning } from '../../cli/display.js';
import { promptConfirm, promptSelect, promptText } from '../../cli/prompts.js';
import { SubnetManager } from '../../networking/subnet-manager.js';
import { VpcManager, type VpcPresetName } from '../../networking/vpc-manager.js';
import { cidrBlockSchema } from '../../utils/validation.js';
import { runSecurityGroupWizard } from '../security-groups/sg-wizard.js';

export async function runNetworkingWizard(ctx: AppContext): Promise<void> {
  const vpcMgr = new VpcManager(ctx.clients.ec2());
  const subnetMgr = new SubnetManager(ctx.clients.ec2());

  while (true) {
    const action = await promptSelect({
      message: 'Networking Management:',
      options: [
        { value: 'list-vpcs', label: 'Discover & List VPCs' },
        { value: 'inspect-vpc', label: 'Inspect VPC Topology (Subnets, IGW, NAT, Routes, NACLs)' },
        { value: 'create-vpc', label: 'Create VPC from Preset (Simple / Cost-Optimized / HA)' },
        { value: 'create-subnet', label: 'Create Individual Subnet' },
        { value: 'security-groups', label: 'Manage Security Groups' },
        { value: 'delete-vpc', label: 'Delete VPC Safely' },
        { value: 'back', label: 'Back' },
      ],
    });

    if (action === 'back') return;

    if (action === 'list-vpcs') {
      const spinner = ora('Discovering VPCs...').start();
      const vpcs = await vpcMgr.listVpcs();
      spinner.stop();
      showTable(
        'VPCs',
        ['VPC ID', 'Name', 'CIDR Block', 'Default'],
        vpcs.map((v) => [v.vpcId, v.name ?? '-', v.cidrBlock, v.isDefault ? 'Yes' : 'No']),
      );
      continue;
    }

    if (action === 'inspect-vpc') {
      const vpcId = await selectExistingVpc(vpcMgr);
      const spinner = ora(`Inspecting VPC ${vpcId}...`).start();
      const topo = await vpcMgr.inspectVpc(vpcId);
      spinner.stop();

      showKeyValue(`VPC ${vpcId}`, [
        ['Name', topo.name ?? '-'],
        ['CIDR Block', topo.vpc.CidrBlock],
        [
          'Internet Gateways',
          topo.internetGateways.map((i) => i.InternetGatewayId).join(', ') || 'None',
        ],
        [
          'NAT Gateways',
          topo.natGateways.map((n) => `${n.NatGatewayId} (${n.State})`).join(', ') || 'None',
        ],
        ['Route Tables', topo.routeTables.length],
        ['Network ACLs', topo.networkAcls.length],
        ['VPC Endpoints', topo.vpcEndpoints.length],
      ]);

      showTable(
        `Subnets in ${vpcId}`,
        ['Subnet ID', 'Name', 'AZ', 'CIDR', 'Tier', 'Public IP Auto'],
        topo.subnets.map((s) => [
          s.subnetId,
          s.name ?? '-',
          s.availabilityZone,
          s.cidrBlock,
          s.tier,
          s.mapPublicIpOnLaunch ? 'Yes' : 'No',
        ]),
      );
      continue;
    }

    if (action === 'create-vpc') {
      await createVpcPresetFlow(ctx, vpcMgr);
      continue;
    }

    if (action === 'create-subnet') {
      const vpcId = await selectExistingVpc(vpcMgr);
      const azs = await subnetMgr.listAvailabilityZones();
      const az = await promptSelect({
        message: 'Availability Zone:',
        options: azs.map((a) => ({ value: a, label: a })),
      });
      const cidrBlock = await promptText({
        message: 'Subnet CIDR block (e.g. 10.0.10.0/24):',
        validate: (v) => {
          const r = cidrBlockSchema.safeParse(v.trim());
          return r.success ? undefined : r.error.issues[0]?.message;
        },
      });
      const name = await promptText({
        message: 'Subnet name:',
        validate: (v) => (v.trim().length > 0 ? undefined : 'Name required'),
      });
      const mapPublic = await promptConfirm('Auto-assign public IPv4 on launch?', false);

      const created = await ctx.executor.execute({
        operation: 'CreateSubnet',
        resourceType: 'subnet',
        resourceId: name,
        fn: () =>
          subnetMgr.createSubnet({
            vpcId,
            cidrBlock,
            availabilityZone: az,
            name,
            mapPublicIpOnLaunch: mapPublic,
          }),
      });
      showSuccess(`Created subnet ${created.SubnetId} in ${az}`);
      continue;
    }

    if (action === 'security-groups') {
      await runSecurityGroupWizard(ctx);
      continue;
    }

    if (action === 'delete-vpc') {
      const vpcId = await selectExistingVpc(vpcMgr);
      await ctx.safety.confirmDestructive({
        actionLabel: 'Delete VPC',
        resourceType: 'vpc',
        resourceId: vpcId,
        consequences: [
          `Deletes subnets, internet gateways, NAT gateways, custom route tables, and VPC ${vpcId}.`,
          'Fails safely if ENIs, EC2 instances, RDS DBs, or ALBs still exist in this VPC.',
        ],
      });
      await ctx.executor.execute({
        operation: 'DeleteVpc',
        resourceType: 'vpc',
        resourceId: vpcId,
        fn: () => vpcMgr.deleteVpcSafely(vpcId),
      });
      showSuccess(`VPC ${vpcId} deleted.`);
    }
  }
}

export async function selectExistingVpc(vpcMgr: VpcManager): Promise<string> {
  const spinner = ora('Loading VPCs...').start();
  const vpcs = await vpcMgr.listVpcs();
  spinner.stop();
  if (vpcs.length === 0) {
    return promptText({ message: 'Enter VPC ID (vpc-...):' });
  }
  return promptSelect({
    message: 'Select VPC:',
    options: vpcs.map((v) => ({
      value: v.vpcId,
      label: `${v.vpcId}${v.name ? ` (${v.name})` : ''}`,
      hint: `${v.cidrBlock}${v.isDefault ? ' [default]' : ''}`,
    })),
  });
}

async function createVpcPresetFlow(ctx: AppContext, vpcMgr: VpcManager): Promise<void> {
  const preset = await promptSelect<VpcPresetName>({
    message: 'Select VPC networking preset:',
    options: [
      {
        value: 'simple',
        label: 'Simple Application VPC',
        hint: '2 AZs: public + private-app + private-db subnets, IGW, 1 NAT Gateway + S3 endpoint',
      },
      {
        value: 'cost-optimized',
        label: 'Cost-Optimized VPC',
        hint: '2 AZs: optional NAT Gateway (saves ~$32/mo) + S3 Gateway Endpoint',
      },
      {
        value: 'highly-available',
        label: 'Highly Available Production VPC',
        hint: 'Multi-AZ (up to 3 AZs), per-AZ NAT Gateways for AZ-resilient outbound access',
      },
    ],
  });

  const name = await promptText({
    message: 'VPC Name:',
    defaultValue: `app-${preset}-vpc`,
  });

  const environment = await promptSelect({
    message: 'Environment:',
    options: [
      { value: 'development', label: 'development' },
      { value: 'staging', label: 'staging' },
      { value: 'production', label: 'production' },
    ],
    initialValue: preset === 'highly-available' ? 'production' : 'development',
  });

  const cidrBlock = await promptText({
    message: 'VPC CIDR block:',
    defaultValue: '10.0.0.0/16',
    validate: (v) => {
      const r = cidrBlockSchema.safeParse(v.trim());
      return r.success ? undefined : r.error.issues[0]?.message;
    },
  });

  let natGatewayMode: 'none' | 'single' | 'per-az' =
    preset === 'highly-available' ? 'per-az' : preset === 'simple' ? 'single' : 'none';

  if (preset === 'cost-optimized') {
    const includeNat = await promptConfirm(
      'Include a NAT Gateway? (Warning: without NAT Gateway, private subnets cannot pull external packages or public Docker images)',
      false,
    );
    natGatewayMode = includeNat ? 'single' : 'none';
    if (!includeNat) {
      showWarning(
        'No NAT Gateway selected. Private subnets will only reach S3 via VPC Gateway Endpoint.',
      );
    }
  } else if (natGatewayMode !== 'none') {
    showWarning('NAT Gateways incur hourly (~$0.045/hr each) and data-processing charges in AWS.');
  }

  const s3Endpoint = await promptConfirm(
    'Create S3 VPC Gateway Endpoint (free, keeps S3 traffic private)?',
    true,
  );

  p.note(
    [
      `Name: ${name}`,
      `Preset: ${preset}`,
      `CIDR: ${cidrBlock}`,
      `NAT Mode: ${natGatewayMode}`,
      `S3 Endpoint: ${s3Endpoint}`,
    ].join('\n'),
    'Planned VPC Creation',
  );

  const ok = await promptConfirm(`Create VPC "${name}"?`, true);
  if (!ok) {
    showInfo('VPC creation cancelled.');
    return;
  }

  const created = await ctx.executor.execute({
    operation: 'CreateVpcPreset',
    resourceType: 'vpc',
    resourceId: name,
    fn: () =>
      vpcMgr.createVpcFromPreset({
        name,
        environment,
        cidrBlock,
        preset,
        natGatewayMode,
        createS3GatewayEndpoint: s3Endpoint,
      }),
  });

  showKeyValue('Created VPC Topology', [
    ['VPC ID', created.vpcId],
    ['Internet Gateway', created.internetGatewayId],
    ['NAT Gateways', created.natGatewayIds.join(', ') || 'None'],
    ['Public Subnets', created.publicSubnetIds.join(', ')],
    ['Private App Subnets', created.privateAppSubnetIds.join(', ')],
    ['Private DB Subnets', created.privateDbSubnetIds.join(', ')],
    ['S3 Endpoint', created.s3EndpointId ?? 'None'],
  ]);
}
