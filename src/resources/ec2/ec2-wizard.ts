import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import ora from 'ora';
import { PricingProvider } from '../../aws/providers/pricing-provider.js';
import type { AppContext } from '../../cli/app.js';
import { showInfo, showKeyValue, showSuccess, showTable, showWarning } from '../../cli/display.js';
import { promptConfirm, promptMultiSelect, promptSelect, promptText } from '../../cli/prompts.js';
import {
  buildPresetSecurityGroupRules,
  SecurityGroupManager,
} from '../../networking/security-group-manager.js';
import { SubnetManager } from '../../networking/subnet-manager.js';
import { VpcManager } from '../../networking/vpc-manager.js';
import { IamDiscovery } from '../../permissions/iam-discovery.js';
import { APPROVED_EC2_MANAGED_POLICIES } from '../../permissions/permission-presets.js';
import { formatUsd } from '../../utils/format.js';
import { IamManager } from '../iam/iam-manager.js';
import { selectExistingVpc } from '../networking/networking-wizard.js';
import { selectExistingSg } from '../security-groups/sg-wizard.js';
import {
  type EbsVolumeSpec,
  Ec2Manager,
  type LaunchEc2Config,
  type OsFamily,
} from './ec2-manager.js';

export async function runEc2Wizard(ctx: AppContext): Promise<void> {
  const ec2Mgr = new Ec2Manager(ctx.clients.ec2());

  while (true) {
    const action = await promptSelect({
      message: 'Amazon EC2 Management:',
      options: [
        { value: 'list', label: 'Discover & List EC2 Instances' },
        { value: 'create', label: 'Create EC2 Instance Wizard' },
        { value: 'inspect', label: 'Inspect EC2 Instance Details' },
        { value: 'update', label: 'Update EC2 Instance (Type, SG, IAM, EBS, Tags, User Data)' },
        { value: 'lifecycle', label: 'Lifecycle Operations (Start / Stop / Reboot / Terminate)' },
        { value: 'back', label: 'Back' },
      ],
    });

    if (action === 'back') return;

    if (action === 'list') {
      const spinner = ora('Discovering EC2 instances...').start();
      const instances = await ec2Mgr.listInstances();
      spinner.stop();
      showTable(
        'EC2 Instances',
        ['Instance ID', 'Name', 'Type', 'State', 'Private IP', 'Public IP', 'AZ'],
        instances.map((i) => [
          i.InstanceId,
          i.Tags?.find((t) => t.Key === 'Name')?.Value ?? '-',
          i.InstanceType,
          i.State?.Name,
          i.PrivateIpAddress,
          i.PublicIpAddress ?? '-',
          i.Placement?.AvailabilityZone,
        ]),
      );
      continue;
    }

    if (action === 'create') {
      await createEc2Flow(ctx, ec2Mgr);
      continue;
    }

    if (action === 'inspect') {
      const id = await selectExistingInstance(ec2Mgr);
      const info = await ec2Mgr.inspectInstance(id);
      const inst = info.instance;
      showKeyValue(`EC2 Instance: ${id}`, [
        ['Name', info.name ?? '-'],
        ['State', inst.State?.Name],
        ['Instance Type', inst.InstanceType],
        ['AMI ID', inst.ImageId],
        ['Architecture', inst.Architecture],
        ['VPC ID', inst.VpcId],
        ['Subnet ID', inst.SubnetId],
        ['Private IP', inst.PrivateIpAddress],
        ['Public IP', inst.PublicIpAddress ?? 'None'],
        [
          'Security Groups',
          (inst.SecurityGroups ?? []).map((g) => `${g.GroupId} (${g.GroupName})`).join(', '),
        ],
        ['IAM Profile', inst.IamInstanceProfile?.Arn ?? 'None'],
        ['Monitoring', inst.Monitoring?.State],
        [
          'EBS Volumes',
          info.volumes
            .map((v) => `${v.VolumeId} (${v.Size} GiB ${v.VolumeType}, enc=${v.Encrypted})`)
            .join(', '),
        ],
      ]);
      continue;
    }

    if (action === 'update') {
      await updateEc2Flow(ctx, ec2Mgr);
      continue;
    }

    if (action === 'lifecycle') {
      await lifecycleEc2Flow(ctx, ec2Mgr);
    }
  }
}

async function selectExistingInstance(ec2Mgr: Ec2Manager): Promise<string> {
  const instances = await ec2Mgr.listInstances();
  if (instances.length === 0) {
    return promptText({ message: 'Enter EC2 Instance ID (i-...):' });
  }
  return promptSelect({
    message: 'Select EC2 Instance:',
    options: instances.map((i) => ({
      value: i.InstanceId ?? '',
      label: `${i.InstanceId} (${i.Tags?.find((t) => t.Key === 'Name')?.Value ?? 'unnamed'})`,
      hint: `${i.InstanceType} | ${i.State?.Name} | ${i.PrivateIpAddress ?? ''}`,
    })),
  });
}

async function createEc2Flow(ctx: AppContext, ec2Mgr: Ec2Manager): Promise<void> {
  const active = ctx.session.requireActive();
  const vpcMgr = new VpcManager(ctx.clients.ec2());
  const subnetMgr = new SubnetManager(ctx.clients.ec2());
  const sgMgr = new SecurityGroupManager(ctx.clients.ec2());
  const iamDisc = new IamDiscovery(ctx.clients.iam());
  const iamMgr = new IamManager(ctx.clients.iam());
  const pricing = new PricingProvider(ctx.clients.pricing());

  const name = await promptText({ message: 'Instance name:', defaultValue: 'app-server' });
  const environment = await promptSelect({
    message: 'Environment:',
    options: [
      { value: 'development', label: 'development' },
      { value: 'staging', label: 'staging' },
      { value: 'production', label: 'production' },
    ],
  });

  const osFamily = await promptSelect<OsFamily>({
    message: 'Operating System / AMI family:',
    options: [
      { value: 'amazon-linux-2023', label: 'Amazon Linux 2023 (Recommended)' },
      { value: 'ubuntu', label: 'Ubuntu LTS' },
      { value: 'windows', label: 'Windows Server 2022' },
      { value: 'custom', label: 'Custom / Specific AMI Search' },
    ],
  });

  const architecture = await promptSelect<'x86_64' | 'arm64'>({
    message: 'CPU Architecture:',
    options: [
      { value: 'x86_64', label: 'x86_64' },
      { value: 'arm64', label: 'arm64 (Graviton)' },
    ],
  });

  const customSearch =
    osFamily === 'custom'
      ? await promptText({
          message: 'AMI name filter (leave blank to enter AMI ID directly):',
          defaultValue: '',
        })
      : undefined;

  const spinner = ora('Discovering matching AMIs...').start();
  const amis = await ec2Mgr.discoverAmis(osFamily, architecture, customSearch || undefined);
  spinner.stop();

  const selectedAmi =
    amis.length > 0
      ? await promptSelect({
          message: 'Select AMI:',
          options: amis.map((a) => ({
            value: a.imageId,
            label: `${a.imageId} — ${a.name}`,
            hint: `${a.architecture} | owner ${a.ownerId} | ${a.creationDate.slice(0, 10)}`,
          })),
        })
      : await promptText({ message: 'Enter AMI ID (ami-...):' });

  const amiMeta = amis.find((a) => a.imageId === selectedAmi);

  const defaultType = architecture === 'arm64' ? 't4g.micro' : 't3.micro';
  const instanceType = await promptText({
    message: 'Instance type:',
    defaultValue: defaultType,
  });

  const typeInfo = await ec2Mgr.describeInstanceType(instanceType);
  if (typeInfo) {
    ec2Mgr.validateAmiAndInstanceCompatibility(architecture, typeInfo);
    showInfo(
      `Compute specs: ${typeInfo.VCpuInfo?.DefaultVCpus ?? '?'} vCPU, ${((typeInfo.MemoryInfo?.SizeInMiB ?? 0) / 1024).toFixed(1)} GiB RAM`,
    );
  }

  const count = Number(await promptText({ message: 'Number of instances:', defaultValue: '1' }));

  const keyPairs = await ec2Mgr.listKeyPairs();
  let keyName: string | undefined;
  const keyChoice = await promptSelect({
    message: 'SSH Key Pair (SSM Session Manager does not require a key pair):',
    options: [
      { value: '__none__', label: 'None (Use AWS SSM Session Manager — recommended)' },
      { value: '__create__', label: 'Create a new EC2 Key Pair (ed25519)' },
      ...keyPairs.map((k) => ({ value: k.name, label: k.name, hint: k.type })),
    ],
  });
  if (keyChoice === '__create__') {
    const newKeyName = await promptText({
      message: 'New Key Pair name:',
      defaultValue: `${name}-key`,
    });
    const createdKp = await ctx.executor.execute({
      operation: 'CreateEc2KeyPair',
      resourceType: 'ec2',
      resourceId: newKeyName,
      fn: () => ec2Mgr.createKeyPair(newKeyName, 'ed25519'),
    });
    const pemPath = join(ctx.configManager.getPaths().profiles, `${newKeyName}.pem`);
    writeFileSync(pemPath, createdKp.keyMaterial, { encoding: 'utf8', mode: 0o400 });
    keyName = createdKp.keyName;
    showSuccess(`Key pair created and private key saved (chmod 400) at ${pemPath}`);
  } else if (keyChoice !== '__none__') {
    keyName = keyChoice;
  }

  const rootSizeGb = Number(
    await promptText({ message: 'Root EBS volume size (GiB):', defaultValue: '20' }),
  );
  const rootVolumeType = await promptSelect<'gp3' | 'gp2' | 'io2'>({
    message: 'Root EBS volume type:',
    options: [
      { value: 'gp3', label: 'gp3 (General Purpose SSD — recommended)' },
      { value: 'gp2', label: 'gp2' },
      { value: 'io2', label: 'io2 (Provisioned IOPS)' },
    ],
  });
  const encryptEbs = await promptConfirm('Encrypt EBS volumes at rest?', true);
  const additionalVolumes: EbsVolumeSpec[] = [];
  if (await promptConfirm('Attach an additional EBS data volume?', false)) {
    const dataSize = Number(
      await promptText({ message: 'Additional EBS volume size (GiB):', defaultValue: '50' }),
    );
    additionalVolumes.push({
      deviceName: '/dev/xvdf',
      sizeGb: dataSize,
      volumeType: 'gp3',
      encrypted: encryptEbs,
      deleteOnTermination: false,
    });
  }
  const detailedMonitoring = await promptConfirm(
    'Enable detailed CloudWatch monitoring (1-min)?',
    false,
  );

  // Networking
  const vpcId = await selectExistingVpc(vpcMgr);
  const subnets = await subnetMgr.listSubnets(vpcId);
  const subnetId = await promptSelect({
    message: 'Select Subnet:',
    options: subnets.map((s) => ({
      value: s.subnetId,
      label: `${s.subnetId} (${s.name ?? 'unnamed'})`,
      hint: `${s.tier} | ${s.availabilityZone} | ${s.cidrBlock}`,
    })),
  });
  const selectedSubnet = subnets.find((s) => s.subnetId === subnetId);
  const associatePublicIp = await promptConfirm(
    'Auto-assign public IPv4 address?',
    selectedSubnet?.tier === 'public',
  );

  // Security Group
  const sgMode = await promptSelect({
    message: 'Security Group:',
    options: [
      { value: 'existing', label: 'Select existing Security Group(s)' },
      { value: 'create', label: 'Create new least-privilege EC2 Security Group' },
    ],
  });

  let securityGroupIds: string[] = [];
  if (sgMode === 'existing') {
    const sgId = await selectExistingSg(sgMgr, vpcId);
    securityGroupIds = [sgId];
  } else {
    const sgName = `${name}-ec2-sg`;
    const preset = buildPresetSecurityGroupRules({ preset: 'ec2-app', appPort: 80 });
    showInfo('Creating EC2 Security Group without public SSH/RDP (use SSM Session Manager).');
    const sgId = await ctx.executor.execute({
      operation: 'CreateEc2SecurityGroup',
      resourceType: 'security-group',
      resourceId: sgName,
      fn: () =>
        sgMgr.createSecurityGroup({
          groupName: sgName,
          description: preset.description,
          vpcId,
          ingressRules: preset.ingress,
          egressRules: preset.egress,
        }),
    });
    securityGroupIds = [sgId];
  }

  // IAM Instance Profile
  const iamMode = await promptSelect({
    message: 'IAM Instance Profile:',
    options: [
      { value: 'create-ssm', label: 'Create new least-privilege EC2 role (SSM + CloudWatch)' },
      { value: 'existing', label: 'Select existing IAM Instance Profile' },
      { value: 'none', label: 'None' },
    ],
  });

  let iamProfile: string | undefined;
  if (iamMode === 'existing') {
    const profiles = await iamDisc.listInstanceProfiles();
    if (profiles.length > 0) {
      iamProfile = await promptSelect({
        message: 'Select Instance Profile:',
        options: profiles.map((pr) => ({
          value: pr.InstanceProfileName ?? '',
          label: pr.InstanceProfileName ?? '',
        })),
      });
    }
  } else if (iamMode === 'create-ssm') {
    const roleName = `${name}-${environment}-ec2-role`;
    const created = await ctx.executor.execute({
      operation: 'CreateEc2InstanceRole',
      resourceType: 'iam-role',
      resourceId: roleName,
      fn: () =>
        iamMgr.createServiceRole({
          roleName,
          servicePrincipal: 'ec2.amazonaws.com',
          managedPolicyArns: [APPROVED_EC2_MANAGED_POLICIES[0]!.arn],
          createInstanceProfile: true,
        }),
    });
    iamProfile = created.instanceProfileArn ?? roleName;
  }

  // User data
  let userData: string | undefined;
  if (await promptConfirm('Add startup User Data script?', false)) {
    showWarning('User Data is NOT a secrets store! Do not embed passwords or AWS keys.');
    userData = await promptText({
      message:
        osFamily === 'windows'
          ? 'PowerShell user data (<powershell>...</powershell>):'
          : 'Cloud-init / bash script (e.g. #!/bin/bash ...):',
      defaultValue:
        osFamily === 'windows'
          ? '<powershell>\n# startup\n</powershell>'
          : '#!/bin/bash\nset -euo pipefail\n',
    });
    p.note(userData, 'Complete User Data Script');
  }

  const cost = await pricing.estimateEc2MonthlyCost({
    instanceType,
    region: active.region,
    operatingSystem: osFamily === 'windows' ? 'Windows' : 'Linux',
    instanceCount: count,
  });

  const launchConfig: LaunchEc2Config = {
    name,
    environment,
    amiId: selectedAmi,
    instanceType,
    keyName,
    minCount: count,
    maxCount: count,
    subnetId,
    availabilityZone: selectedSubnet?.availabilityZone,
    associatePublicIpAddress: associatePublicIp,
    securityGroupIds,
    iamInstanceProfileArnOrName: iamProfile,
    rootVolume: {
      deviceName: amiMeta?.rootDeviceName ?? '/dev/xvda',
      sizeGb: rootSizeGb,
      volumeType: rootVolumeType,
      encrypted: encryptEbs,
      deleteOnTermination: true,
    },
    additionalVolumes,
    detailedMonitoring,
    userData,
  };

  showKeyValue('EC2 Launch Summary', [
    ['Account / Region', `${active.accountId} / ${active.region}`],
    ['Name / Env', `${name} (${environment})`],
    ['AMI', selectedAmi],
    ['Instance Type', `${instanceType} x${count}`],
    ['Subnet / Public IP', `${subnetId} (publicIP=${associatePublicIp})`],
    ['Security Groups', securityGroupIds.join(', ')],
    ['IAM Profile', iamProfile ?? 'None'],
    ['Root Volume', `${rootSizeGb} GiB ${rootVolumeType} (encrypted=${encryptEbs})`],
    ['Estimated Monthly Cost', `${formatUsd(cost.monthlyUsd)} (${cost.note})`],
  ]);

  const confirm = await promptConfirm(`Launch ${count} EC2 instance(s)?`, false);
  if (!confirm) return;

  const launched = await ctx.executor.execute({
    operation: 'LaunchEc2Instances',
    resourceType: 'ec2',
    resourceId: name,
    changesSummary: { ...launchConfig, userData: userData ? '[script]' : undefined },
    fn: () => ec2Mgr.launchInstances(launchConfig),
  });

  for (const inst of launched) {
    showSuccess(
      `Instance ${inst.InstanceId} running (private IP: ${inst.PrivateIpAddress}, public IP: ${inst.PublicIpAddress ?? 'none'})`,
    );
  }
}

async function updateEc2Flow(ctx: AppContext, ec2Mgr: Ec2Manager): Promise<void> {
  const instanceId = await selectExistingInstance(ec2Mgr);
  const details = await ec2Mgr.inspectInstance(instanceId);

  const updateChoice = await promptSelect({
    message: `Update EC2 ${instanceId} (current type: ${details.instance.InstanceType}, state: ${details.instance.State?.Name}):`,
    options: [
      { value: 'instance-type', label: 'Change Instance Type (handles stop/start in-place)' },
      { value: 'security-groups', label: 'Update Security Groups' },
      { value: 'iam-profile', label: 'Update IAM Instance Profile' },
      { value: 'ebs', label: 'Modify Attached EBS Volume' },
      { value: 'monitoring', label: 'Toggle Detailed Monitoring' },
      { value: 'tags', label: 'Update Tags' },
      { value: 'user-data', label: 'Update User Data (requires stopped state)' },
    ],
  });

  if (updateChoice === 'instance-type') {
    const newType = await promptText({
      message: 'New instance type:',
      defaultValue: details.instance.InstanceType,
    });
    const restart = await promptConfirm(
      'Changing instance type requires stopping the instance temporarily. Stop, update, and restart?',
      false,
    );
    if (!restart) return;

    await ctx.executor.execute({
      operation: 'ChangeEc2InstanceType',
      resourceType: 'ec2',
      resourceId: instanceId,
      changesSummary: { from: details.instance.InstanceType, to: newType },
      fn: () =>
        ec2Mgr.changeInstanceTypeInPlace({
          instanceId,
          newInstanceType: newType,
          restartAfterChange: true,
        }),
    });
    showSuccess(`Updated ${instanceId} to ${newType}`);
  } else if (updateChoice === 'security-groups') {
    const sgMgr = new SecurityGroupManager(ctx.clients.ec2());
    const sgs = await sgMgr.listSecurityGroups(details.instance.VpcId);
    const chosen = await promptMultiSelect({
      message: 'Select Security Groups to attach:',
      options: sgs.map((g) => ({ value: g.GroupId ?? '', label: `${g.GroupId} (${g.GroupName})` })),
      required: true,
    });
    await ctx.executor.execute({
      operation: 'UpdateEc2SecurityGroups',
      resourceType: 'ec2',
      resourceId: instanceId,
      fn: () => ec2Mgr.updateSecurityGroups(instanceId, chosen),
    });
    showSuccess(`Updated Security Groups on ${instanceId}`);
  } else if (updateChoice === 'iam-profile') {
    const iamDisc = new IamDiscovery(ctx.clients.iam());
    const profiles = await iamDisc.listInstanceProfiles();
    const chosen = await promptSelect({
      message: 'Select IAM Instance Profile:',
      options: profiles.map((pr) => ({
        value: pr.InstanceProfileName ?? '',
        label: pr.InstanceProfileName ?? '',
      })),
    });
    await ctx.executor.execute({
      operation: 'UpdateEc2IamProfile',
      resourceType: 'ec2',
      resourceId: instanceId,
      fn: () => ec2Mgr.updateIamInstanceProfile(instanceId, chosen),
    });
    showSuccess(`Updated IAM Instance Profile on ${instanceId}`);
  } else if (updateChoice === 'ebs') {
    if (details.volumes.length === 0) {
      showWarning('No EBS volumes found on this instance.');
      return;
    }
    const volId = await promptSelect({
      message: 'Select EBS volume:',
      options: details.volumes.map((v) => ({
        value: v.VolumeId ?? '',
        label: `${v.VolumeId} (${v.Size} GiB ${v.VolumeType})`,
      })),
    });
    const newSize = Number(await promptText({ message: 'New size (GiB, can only increase):' }));
    await ctx.executor.execute({
      operation: 'ModifyEbsVolume',
      resourceType: 'ec2',
      resourceId: volId,
      fn: () => ec2Mgr.modifyEbsVolume(volId, { sizeGb: newSize }),
    });
    showSuccess(`Modified EBS volume ${volId} to ${newSize} GiB`);
  } else if (updateChoice === 'monitoring') {
    const enabled = details.instance.Monitoring?.State === 'enabled';
    await ctx.executor.execute({
      operation: 'ToggleEc2Monitoring',
      resourceType: 'ec2',
      resourceId: instanceId,
      fn: () => ec2Mgr.setDetailedMonitoring(instanceId, !enabled),
    });
    showSuccess(`Detailed monitoring ${!enabled ? 'enabled' : 'disabled'} on ${instanceId}`);
  } else if (updateChoice === 'tags') {
    const key = await promptText({ message: 'Tag key:' });
    const value = await promptText({ message: 'Tag value:' });
    await ctx.executor.execute({
      operation: 'UpdateEc2Tags',
      resourceType: 'ec2',
      resourceId: instanceId,
      fn: () => ec2Mgr.updateTags(instanceId, { [key]: value }),
    });
    showSuccess(`Tag ${key}=${value} applied to ${instanceId}`);
  } else if (updateChoice === 'user-data') {
    const script = await promptText({ message: 'New User Data script:' });
    await ctx.executor.execute({
      operation: 'UpdateEc2UserData',
      resourceType: 'ec2',
      resourceId: instanceId,
      fn: () => ec2Mgr.updateUserData(instanceId, script),
    });
    showSuccess(`User data updated on ${instanceId}`);
  }
}

async function lifecycleEc2Flow(ctx: AppContext, ec2Mgr: Ec2Manager): Promise<void> {
  const instanceId = await selectExistingInstance(ec2Mgr);
  const action = await promptSelect<'start' | 'stop' | 'reboot' | 'terminate'>({
    message: `Lifecycle action for ${instanceId}:`,
    options: [
      { value: 'start', label: 'Start Instance' },
      { value: 'stop', label: 'Stop Instance' },
      { value: 'reboot', label: 'Reboot Instance' },
      { value: 'terminate', label: 'Terminate Instance (DESTRUCTIVE)' },
    ],
  });

  if (action === 'terminate') {
    await ctx.safety.confirmDestructive({
      actionLabel: 'Terminate EC2 Instance',
      resourceType: 'ec2',
      resourceId: instanceId,
      consequences: [
        `Permanently terminates EC2 instance ${instanceId}.`,
        'Ephemeral storage and EBS volumes with DeleteOnTermination=true will be destroyed.',
      ],
    });
    await ctx.executor.execute({
      operation: 'TerminateEc2Instance',
      resourceType: 'ec2',
      resourceId: instanceId,
      fn: () => ec2Mgr.terminateInstance(instanceId),
    });
    showSuccess(`Instance ${instanceId} terminated.`);
    return;
  }

  const fnMap = {
    start: () => ec2Mgr.startInstance(instanceId),
    stop: () => ec2Mgr.stopInstance(instanceId),
    reboot: () => ec2Mgr.rebootInstance(instanceId),
  };

  await ctx.executor.execute({
    operation: `${action}Ec2Instance`,
    resourceType: 'ec2',
    resourceId: instanceId,
    fn: fnMap[action],
  });
  showSuccess(`EC2 instance ${instanceId} ${action} completed.`);
}
