import {
  AssociateIamInstanceProfileCommand,
  type BlockDeviceMapping,
  CreateKeyPairCommand,
  CreateTagsCommand,
  DescribeIamInstanceProfileAssociationsCommand,
  DescribeImagesCommand,
  DescribeInstancesCommand,
  DescribeInstanceTypesCommand,
  DescribeKeyPairsCommand,
  DescribeVolumesCommand,
  type EC2Client,
  type Image,
  type Instance,
  type InstanceTypeInfo,
  ModifyInstanceAttributeCommand,
  ModifyVolumeCommand,
  MonitorInstancesCommand,
  RebootInstancesCommand,
  ReplaceIamInstanceProfileAssociationCommand,
  RunInstancesCommand,
  StartInstancesCommand,
  StopInstancesCommand,
  TerminateInstancesCommand,
  UnmonitorInstancesCommand,
  type Volume,
} from '@aws-sdk/client-ec2';
import { pollWithBackoff } from '../../core/execution-engine.js';
import { classifyAwsError, ValidationError } from '../../utils/errors.js';
import { normalizeTags, toAwsTags } from '../../utils/format.js';

export type OsFamily = 'amazon-linux-2023' | 'ubuntu' | 'windows' | 'custom';

export interface DiscoveredAmi {
  imageId: string;
  name: string;
  ownerId: string;
  architecture: string;
  creationDate: string;
  rootDeviceName: string;
  platformDetails: string;
}

export interface EbsVolumeSpec {
  deviceName: string;
  sizeGb: number;
  volumeType: 'gp3' | 'gp2' | 'io2' | 'st1';
  encrypted: boolean;
  deleteOnTermination: boolean;
}

export interface LaunchEc2Config {
  name: string;
  environment: string;
  amiId: string;
  instanceType: string;
  keyName?: string;
  minCount: number;
  maxCount: number;
  subnetId: string;
  availabilityZone?: string;
  associatePublicIpAddress: boolean;
  privateIpAddress?: string;
  securityGroupIds: string[];
  iamInstanceProfileArnOrName?: string;
  rootVolume: EbsVolumeSpec;
  additionalVolumes?: EbsVolumeSpec[];
  detailedMonitoring: boolean;
  userData?: string;
  tags?: Record<string, string>;
}

export interface Ec2InspectionDetails {
  instance: Instance;
  name?: string;
  tags: Record<string, string>;
  volumes: Volume[];
}

export class Ec2Manager {
  constructor(private readonly ec2: EC2Client) {}

  public async discoverAmis(
    osFamily: OsFamily,
    architecture: 'x86_64' | 'arm64' = 'x86_64',
    customSearch?: string,
  ): Promise<DiscoveredAmi[]> {
    try {
      let owners: string[] = ['amazon'];
      let namePatterns: string[] = ['al2023-ami-2023.*'];

      if (osFamily === 'amazon-linux-2023') {
        owners = ['amazon'];
        namePatterns = ['al2023-ami-2023*-kernel-*'];
      } else if (osFamily === 'ubuntu') {
        owners = ['099720109477']; // Canonical
        namePatterns = [
          'ubuntu/images/hvm-ssd*/ubuntu-noble-24.04-*',
          'ubuntu/images/hvm-ssd/ubuntu-jammy-22.04-*',
        ];
      } else if (osFamily === 'windows') {
        owners = ['amazon'];
        namePatterns = ['Windows_Server-2022-English-Full-Base-*'];
      } else if (customSearch) {
        owners = ['self', 'amazon'];
        namePatterns = [`*${customSearch}*`];
      }

      const res = await this.ec2.send(
        new DescribeImagesCommand({
          Owners: owners,
          Filters: [
            { Name: 'name', Values: namePatterns },
            { Name: 'state', Values: ['available'] },
            { Name: 'architecture', Values: [architecture] },
            { Name: 'virtualization-type', Values: ['hvm'] },
          ],
        }),
      );

      const images = (res.Images ?? [])
        .sort((a: Image, b: Image) => (b.CreationDate ?? '').localeCompare(a.CreationDate ?? ''))
        .slice(0, 10);

      return images.map((img) => ({
        imageId: img.ImageId ?? '',
        name: img.Name ?? 'unnamed',
        ownerId: img.OwnerId ?? '',
        architecture: img.Architecture ?? architecture,
        creationDate: img.CreationDate ?? '',
        rootDeviceName: img.RootDeviceName ?? '/dev/xvda',
        platformDetails: img.PlatformDetails ?? 'Linux/UNIX',
      }));
    } catch (error) {
      throw classifyAwsError(error, 'Discover AMIs');
    }
  }

  public async describeInstanceType(instanceType: string): Promise<InstanceTypeInfo | null> {
    try {
      const res = await this.ec2.send(
        new DescribeInstanceTypesCommand({ InstanceTypes: [instanceType as never] }),
      );
      return res.InstanceTypes?.[0] ?? null;
    } catch (error) {
      const classified = classifyAwsError(error, `Describe instance type ${instanceType}`);
      if (classified.code === 'AWS_NOT_FOUND') return null;
      throw classified;
    }
  }

  public validateAmiAndInstanceCompatibility(
    amiArchitecture: string,
    instanceTypeInfo: InstanceTypeInfo,
  ): void {
    const supported = (instanceTypeInfo.ProcessorInfo?.SupportedArchitectures ?? []) as string[];
    if (supported.length > 0 && !supported.includes(amiArchitecture)) {
      throw new ValidationError(
        `AMI architecture '${amiArchitecture}' is incompatible with instance type '${instanceTypeInfo.InstanceType}' (supports: ${supported.join(', ')}).`,
      );
    }
  }

  public async listKeyPairs(): Promise<Array<{ name: string; keyPairId: string; type?: string }>> {
    try {
      const res = await this.ec2.send(new DescribeKeyPairsCommand({}));
      return (res.KeyPairs ?? []).map((kp) => ({
        name: kp.KeyName ?? '',
        keyPairId: kp.KeyPairId ?? '',
        type: kp.KeyType,
      }));
    } catch (error) {
      throw classifyAwsError(error, 'List EC2 key pairs');
    }
  }

  public async createKeyPair(
    keyName: string,
    keyType: 'ed25519' | 'rsa' = 'ed25519',
  ): Promise<{
    keyName: string;
    keyPairId: string;
    keyMaterial: string;
  }> {
    try {
      const res = await this.ec2.send(
        new CreateKeyPairCommand({
          KeyName: keyName,
          KeyType: keyType,
          TagSpecifications: [
            {
              ResourceType: 'key-pair',
              Tags: toAwsTags({ Name: keyName, ManagedBy: 'aws-infrastructure-manager' }),
            },
          ],
        }),
      );
      if (!res.KeyMaterial || !res.KeyPairId) {
        throw new Error('CreateKeyPair did not return key material.');
      }
      return {
        keyName: res.KeyName ?? keyName,
        keyPairId: res.KeyPairId,
        keyMaterial: res.KeyMaterial,
      };
    } catch (error) {
      throw classifyAwsError(error, `Create EC2 key pair ${keyName}`);
    }
  }

  public async listInstances(filters?: { state?: string; vpcId?: string }): Promise<Instance[]> {
    try {
      const ec2Filters = [];
      if (filters?.state) ec2Filters.push({ Name: 'instance-state-name', Values: [filters.state] });
      if (filters?.vpcId) ec2Filters.push({ Name: 'vpc-id', Values: [filters.vpcId] });

      const res = await this.ec2.send(
        new DescribeInstancesCommand({
          Filters: ec2Filters.length > 0 ? ec2Filters : undefined,
        }),
      );
      const instances: Instance[] = [];
      for (const reservation of res.Reservations ?? []) {
        instances.push(...(reservation.Instances ?? []));
      }
      return instances;
    } catch (error) {
      throw classifyAwsError(error, 'List EC2 instances');
    }
  }

  public async inspectInstance(instanceId: string): Promise<Ec2InspectionDetails> {
    try {
      const res = await this.ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
      const instance = res.Reservations?.[0]?.Instances?.[0];
      if (!instance) {
        throw new Error(`EC2 instance ${instanceId} not found.`);
      }
      const volIds = (instance.BlockDeviceMappings ?? [])
        .map((b) => b.Ebs?.VolumeId)
        .filter((id): id is string => Boolean(id));
      let volumes: Volume[] = [];
      if (volIds.length > 0) {
        const volRes = await this.ec2.send(new DescribeVolumesCommand({ VolumeIds: volIds }));
        volumes = volRes.Volumes ?? [];
      }
      const tags = normalizeTags(instance.Tags);
      return {
        instance,
        name: tags['Name'],
        tags,
        volumes,
      };
    } catch (error) {
      throw classifyAwsError(error, `Inspect EC2 instance ${instanceId}`);
    }
  }

  public async launchInstances(config: LaunchEc2Config): Promise<Instance[]> {
    try {
      const blockDeviceMappings: BlockDeviceMapping[] = [
        {
          DeviceName: config.rootVolume.deviceName,
          Ebs: {
            VolumeSize: config.rootVolume.sizeGb,
            VolumeType: config.rootVolume.volumeType,
            Encrypted: config.rootVolume.encrypted,
            DeleteOnTermination: config.rootVolume.deleteOnTermination,
          },
        },
        ...(config.additionalVolumes ?? []).map((v) => ({
          DeviceName: v.deviceName,
          Ebs: {
            VolumeSize: v.sizeGb,
            VolumeType: v.volumeType,
            Encrypted: v.encrypted,
            DeleteOnTermination: v.deleteOnTermination,
          },
        })),
      ];

      const res = await this.ec2.send(
        new RunInstancesCommand({
          ImageId: config.amiId,
          InstanceType: config.instanceType as never,
          KeyName: config.keyName,
          MinCount: config.minCount,
          MaxCount: config.maxCount,
          Placement: config.availabilityZone
            ? { AvailabilityZone: config.availabilityZone }
            : undefined,
          NetworkInterfaces: [
            {
              DeviceIndex: 0,
              SubnetId: config.subnetId,
              Groups: config.securityGroupIds,
              AssociatePublicIpAddress: config.associatePublicIpAddress,
              PrivateIpAddress: config.privateIpAddress,
            },
          ],
          IamInstanceProfile: config.iamInstanceProfileArnOrName
            ? config.iamInstanceProfileArnOrName.startsWith('arn:')
              ? { Arn: config.iamInstanceProfileArnOrName }
              : { Name: config.iamInstanceProfileArnOrName }
            : undefined,
          BlockDeviceMappings: blockDeviceMappings,
          Monitoring: { Enabled: config.detailedMonitoring },
          UserData: config.userData
            ? Buffer.from(config.userData, 'utf8').toString('base64')
            : undefined,
          MetadataOptions: {
            HttpTokens: 'required', // IMDSv2 security best practice
            HttpEndpoint: 'enabled',
          },
          TagSpecifications: [
            {
              ResourceType: 'instance',
              Tags: toAwsTags({
                Name: config.name,
                Environment: config.environment,
                ManagedBy: 'aws-infrastructure-manager',
                ...config.tags,
              }),
            },
            {
              ResourceType: 'volume',
              Tags: toAwsTags({
                Name: `${config.name}-ebs`,
                Environment: config.environment,
                ManagedBy: 'aws-infrastructure-manager',
              }),
            },
          ],
        }),
      );

      const instances = res.Instances ?? [];
      const ids = instances.map((i) => i.InstanceId).filter((id): id is string => Boolean(id));
      if (ids.length === 0) return instances;

      return await pollWithBackoff({
        label: 'EC2 instance launch',
        initialDelayMs: 4000,
        timeoutMs: 300000,
        check: async () => {
          const checkRes = await this.ec2.send(new DescribeInstancesCommand({ InstanceIds: ids }));
          const current = (checkRes.Reservations ?? []).flatMap((r) => r.Instances ?? []);
          const states = current.map((i) => i.State?.Name);
          if (states.some((s) => s === 'terminated' || s === 'shutting-down')) {
            return {
              done: false,
              failed: true,
              reason: 'Instance entered shutting-down/terminated state',
            };
          }
          return {
            done: current.length === ids.length && states.every((s) => s === 'running'),
            statusText: `Instance states: ${states.join(', ')}`,
            value: current,
          };
        },
      });
    } catch (error) {
      throw classifyAwsError(error, `Launch EC2 instance ${config.name}`);
    }
  }

  public async startInstance(instanceId: string): Promise<void> {
    try {
      await this.ec2.send(new StartInstancesCommand({ InstanceIds: [instanceId] }));
      await this.waitForInstanceState(instanceId, 'running');
    } catch (error) {
      throw classifyAwsError(error, `Start instance ${instanceId}`);
    }
  }

  public async stopInstance(instanceId: string): Promise<void> {
    try {
      await this.ec2.send(new StopInstancesCommand({ InstanceIds: [instanceId] }));
      await this.waitForInstanceState(instanceId, 'stopped');
    } catch (error) {
      throw classifyAwsError(error, `Stop instance ${instanceId}`);
    }
  }

  public async rebootInstance(instanceId: string): Promise<void> {
    try {
      await this.ec2.send(new RebootInstancesCommand({ InstanceIds: [instanceId] }));
    } catch (error) {
      throw classifyAwsError(error, `Reboot instance ${instanceId}`);
    }
  }

  public async terminateInstance(instanceId: string): Promise<void> {
    try {
      await this.ec2.send(new TerminateInstancesCommand({ InstanceIds: [instanceId] }));
      await this.waitForInstanceState(instanceId, 'terminated');
    } catch (error) {
      throw classifyAwsError(error, `Terminate instance ${instanceId}`);
    }
  }

  public async changeInstanceTypeInPlace(options: {
    instanceId: string;
    newInstanceType: string;
    restartAfterChange?: boolean;
  }): Promise<{ wasRunning: boolean }> {
    const details = await this.inspectInstance(options.instanceId);
    const currentState = details.instance.State?.Name;
    const wasRunning = currentState === 'running';

    try {
      if (wasRunning) {
        await this.stopInstance(options.instanceId);
      } else if (currentState !== 'stopped') {
        throw new ValidationError(
          `Instance ${options.instanceId} is in state '${currentState}'. Must be running or stopped to change instance type.`,
        );
      }

      await this.ec2.send(
        new ModifyInstanceAttributeCommand({
          InstanceId: options.instanceId,
          InstanceType: { Value: options.newInstanceType },
        }),
      );

      if (wasRunning && (options.restartAfterChange ?? true)) {
        await this.startInstance(options.instanceId);
      }
      return { wasRunning };
    } catch (error) {
      throw classifyAwsError(error, `Change instance type for ${options.instanceId}`);
    }
  }

  public async updateSecurityGroups(instanceId: string, securityGroupIds: string[]): Promise<void> {
    try {
      await this.ec2.send(
        new ModifyInstanceAttributeCommand({
          InstanceId: instanceId,
          Groups: securityGroupIds,
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Update security groups on ${instanceId}`);
    }
  }

  public async updateIamInstanceProfile(
    instanceId: string,
    profileNameOrArn: string,
  ): Promise<void> {
    try {
      const assoc = await this.ec2.send(
        new DescribeIamInstanceProfileAssociationsCommand({
          Filters: [{ Name: 'instance-id', Values: [instanceId] }],
        }),
      );
      const profileSpec = profileNameOrArn.startsWith('arn:')
        ? { Arn: profileNameOrArn }
        : { Name: profileNameOrArn };

      const existing = assoc.IamInstanceProfileAssociations?.[0];
      if (existing?.AssociationId) {
        await this.ec2.send(
          new ReplaceIamInstanceProfileAssociationCommand({
            AssociationId: existing.AssociationId,
            IamInstanceProfile: profileSpec,
          }),
        );
      } else {
        await this.ec2.send(
          new AssociateIamInstanceProfileCommand({
            InstanceId: instanceId,
            IamInstanceProfile: profileSpec,
          }),
        );
      }
    } catch (error) {
      throw classifyAwsError(error, `Update IAM instance profile on ${instanceId}`);
    }
  }

  public async modifyEbsVolume(
    volumeId: string,
    options: { sizeGb?: number; volumeType?: 'gp3' | 'gp2' | 'io2' },
  ): Promise<void> {
    try {
      await this.ec2.send(
        new ModifyVolumeCommand({
          VolumeId: volumeId,
          Size: options.sizeGb,
          VolumeType: options.volumeType,
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Modify EBS volume ${volumeId}`);
    }
  }

  public async updateUserData(instanceId: string, userData: string): Promise<void> {
    const details = await this.inspectInstance(instanceId);
    if (details.instance.State?.Name !== 'stopped') {
      throw new ValidationError('EC2 instance must be stopped before updating user data.');
    }
    try {
      await this.ec2.send(
        new ModifyInstanceAttributeCommand({
          InstanceId: instanceId,
          UserData: { Value: Buffer.from(userData, 'utf8') },
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Update user data on ${instanceId}`);
    }
  }

  public async setDetailedMonitoring(instanceId: string, enabled: boolean): Promise<void> {
    try {
      if (enabled) {
        await this.ec2.send(new MonitorInstancesCommand({ InstanceIds: [instanceId] }));
      } else {
        await this.ec2.send(new UnmonitorInstancesCommand({ InstanceIds: [instanceId] }));
      }
    } catch (error) {
      throw classifyAwsError(error, `Update monitoring on ${instanceId}`);
    }
  }

  public async updateTags(resourceId: string, tags: Record<string, string>): Promise<void> {
    try {
      await this.ec2.send(
        new CreateTagsCommand({ Resources: [resourceId], Tags: toAwsTags(tags) }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Update tags on ${resourceId}`);
    }
  }

  private async waitForInstanceState(instanceId: string, desiredState: string): Promise<void> {
    await pollWithBackoff({
      label: `EC2 ${instanceId} -> ${desiredState}`,
      initialDelayMs: 3000,
      timeoutMs: 300000,
      check: async () => {
        const res = await this.ec2.send(
          new DescribeInstancesCommand({ InstanceIds: [instanceId] }),
        );
        const state = res.Reservations?.[0]?.Instances?.[0]?.State?.Name;
        return {
          done: state === desiredState,
          statusText: `Current state: ${state}`,
        };
      },
    });
  }
}
