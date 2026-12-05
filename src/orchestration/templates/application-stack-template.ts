import type { ApplicationBlueprint } from '../../config/schemas/index.js';
import { getDefaultPortForEngine } from '../../resources/rds/rds-manager.js';
import { ValidationError } from '../../utils/errors.js';

export interface StackTemplateInput {
  blueprint: ApplicationBlueprint;
  /** Resolved existing resource identifiers when reusing infrastructure */
  existing?: {
    vpcId?: string;
    publicSubnetIds?: string[];
    privateAppSubnetIds?: string[];
    privateDbSubnetIds?: string[];
    albArn?: string;
    albSecurityGroupId?: string;
    albDnsName?: string;
    albCanonicalHostedZoneId?: string;
    ecsClusterName?: string;
    acmCertificateArn?: string;
    hostedZoneId?: string;
    ecrRepositoryUri?: string;
    rdsEndpoint?: string;
    rdsSecretArn?: string;
    s3BucketName?: string;
  };
  availabilityZones: string[];
}

export interface GeneratedCloudFormationResult {
  template: Record<string, unknown>;
  templateBody: string;
  parameters: Array<{ ParameterKey: string; ParameterValue: string }>;
}

/**
 * Generates an AWS CloudFormation template for an interconnected application stack.
 * Supports seamless reuse of existing VPC, subnets, ALB, ACM cert, ECS cluster, RDS, and S3,
 * while orchestrating new resources in AWS-native dependency order.
 */
export function generateApplicationStackTemplate(
  input: StackTemplateInput,
): GeneratedCloudFormationResult {
  const { blueprint, existing = {}, availabilityZones } = input;
  const appName = blueprint.application.name;
  const env = blueprint.application.environment;
  const prefix = `${appName}-${env}`.replace(/[^a-zA-Z0-9-]/g, '-');

  const resources: Record<string, unknown> = {};
  const outputs: Record<string, unknown> = {};
  const parameters: Record<string, unknown> = {};
  const parameterValues: Array<{ ParameterKey: string; ParameterValue: string }> = [];

  const commonTags = [
    { Key: 'Application', Value: appName },
    { Key: 'Environment', Value: env },
    { Key: 'ManagedBy', Value: 'aws-infrastructure-manager' },
  ];

  // 1. Networking (Create new VPC/Subnets OR reuse existing)
  let vpcRef: unknown;
  let publicSubnetRefs: unknown[];
  let privateAppSubnetRefs: unknown[];
  let privateDbSubnetRefs: unknown[];

  if (blueprint.network.useExistingVpc && existing.vpcId) {
    vpcRef = existing.vpcId;
    publicSubnetRefs = existing.publicSubnetIds ?? [];
    privateAppSubnetRefs = existing.privateAppSubnetIds ?? existing.publicSubnetIds ?? [];
    privateDbSubnetRefs = existing.privateDbSubnetIds ?? privateAppSubnetRefs;

    if (
      blueprint.network.alb?.enabled &&
      !blueprint.network.alb.useExisting &&
      publicSubnetRefs.length < 2 &&
      blueprint.network.alb.scheme === 'internet-facing'
    ) {
      throw new ValidationError(
        'Reusing an existing VPC with an internet-facing ALB requires at least 2 publicSubnetIds.',
      );
    }
    if (blueprint.compute.type === 'ecs-fargate' && privateAppSubnetRefs.length === 0) {
      throw new ValidationError(
        'Reusing an existing VPC with ECS Fargate requires at least 1 privateAppSubnetIds (or subnet) ID.',
      );
    }
    if (
      blueprint.database?.enabled &&
      !blueprint.database.useExisting &&
      privateDbSubnetRefs.length < 2
    ) {
      throw new ValidationError(
        'Reusing an existing VPC with a new RDS database requires at least 2 privateDbSubnetIds in distinct AZs.',
      );
    }
  } else {
    const vpcCidr = blueprint.network.vpcCidr ?? '10.0.0.0/16';
    const az1 = availabilityZones[0] ?? `${blueprint.application.region}a`;
    const az2 = availabilityZones[1] ?? `${blueprint.application.region}b`;

    resources['AppVpc'] = {
      Type: 'AWS::EC2::VPC',
      Properties: {
        CidrBlock: vpcCidr,
        EnableDnsSupport: true,
        EnableDnsHostnames: true,
        Tags: [{ Key: 'Name', Value: `${prefix}-vpc` }, ...commonTags],
      },
    };
    resources['InternetGateway'] = {
      Type: 'AWS::EC2::InternetGateway',
      Properties: { Tags: [{ Key: 'Name', Value: `${prefix}-igw` }, ...commonTags] },
    };
    resources['VpcGatewayAttachment'] = {
      Type: 'AWS::EC2::VPCGatewayAttachment',
      Properties: {
        VpcId: { Ref: 'AppVpc' },
        InternetGatewayId: { Ref: 'InternetGateway' },
      },
    };
    resources['PublicRouteTable'] = {
      Type: 'AWS::EC2::RouteTable',
      Properties: {
        VpcId: { Ref: 'AppVpc' },
        Tags: [{ Key: 'Name', Value: `${prefix}-public-rt` }, ...commonTags],
      },
    };
    resources['PublicDefaultRoute'] = {
      Type: 'AWS::EC2::Route',
      DependsOn: 'VpcGatewayAttachment',
      Properties: {
        RouteTableId: { Ref: 'PublicRouteTable' },
        DestinationCidrBlock: '0.0.0.0/0',
        GatewayId: { Ref: 'InternetGateway' },
      },
    };

    const octets = vpcCidr.split('/')[0]!.split('.').map(Number);
    const p0 = octets[0] ?? 10;
    const p1 = octets[1] ?? 0;

    resources['PublicSubnetA'] = {
      Type: 'AWS::EC2::Subnet',
      Properties: {
        VpcId: { Ref: 'AppVpc' },
        AvailabilityZone: az1,
        CidrBlock: `${p0}.${p1}.0.0/24`,
        MapPublicIpOnLaunch: true,
        Tags: [{ Key: 'Name', Value: `${prefix}-public-a` }, ...commonTags],
      },
    };
    resources['PublicSubnetB'] = {
      Type: 'AWS::EC2::Subnet',
      Properties: {
        VpcId: { Ref: 'AppVpc' },
        AvailabilityZone: az2,
        CidrBlock: `${p0}.${p1}.16.0/24`,
        MapPublicIpOnLaunch: true,
        Tags: [{ Key: 'Name', Value: `${prefix}-public-b` }, ...commonTags],
      },
    };
    resources['PublicSubnetAAssoc'] = {
      Type: 'AWS::EC2::SubnetRouteTableAssociation',
      Properties: { SubnetId: { Ref: 'PublicSubnetA' }, RouteTableId: { Ref: 'PublicRouteTable' } },
    };
    resources['PublicSubnetBAssoc'] = {
      Type: 'AWS::EC2::SubnetRouteTableAssociation',
      Properties: { SubnetId: { Ref: 'PublicSubnetB' }, RouteTableId: { Ref: 'PublicRouteTable' } },
    };

    resources['PrivateAppSubnetA'] = {
      Type: 'AWS::EC2::Subnet',
      Properties: {
        VpcId: { Ref: 'AppVpc' },
        AvailabilityZone: az1,
        CidrBlock: `${p0}.${p1}.1.0/24`,
        MapPublicIpOnLaunch: false,
        Tags: [{ Key: 'Name', Value: `${prefix}-private-app-a` }, ...commonTags],
      },
    };
    resources['PrivateAppSubnetB'] = {
      Type: 'AWS::EC2::Subnet',
      Properties: {
        VpcId: { Ref: 'AppVpc' },
        AvailabilityZone: az2,
        CidrBlock: `${p0}.${p1}.17.0/24`,
        MapPublicIpOnLaunch: false,
        Tags: [{ Key: 'Name', Value: `${prefix}-private-app-b` }, ...commonTags],
      },
    };
    resources['PrivateDbSubnetA'] = {
      Type: 'AWS::EC2::Subnet',
      Properties: {
        VpcId: { Ref: 'AppVpc' },
        AvailabilityZone: az1,
        CidrBlock: `${p0}.${p1}.2.0/24`,
        MapPublicIpOnLaunch: false,
        Tags: [{ Key: 'Name', Value: `${prefix}-private-db-a` }, ...commonTags],
      },
    };
    resources['PrivateDbSubnetB'] = {
      Type: 'AWS::EC2::Subnet',
      Properties: {
        VpcId: { Ref: 'AppVpc' },
        AvailabilityZone: az2,
        CidrBlock: `${p0}.${p1}.18.0/24`,
        MapPublicIpOnLaunch: false,
        Tags: [{ Key: 'Name', Value: `${prefix}-private-db-b` }, ...commonTags],
      },
    };

    if (blueprint.network.preset !== 'cost-optimized') {
      resources['NatEip'] = {
        Type: 'AWS::EC2::EIP',
        DependsOn: 'VpcGatewayAttachment',
        Properties: {
          Domain: 'vpc',
          Tags: [{ Key: 'Name', Value: `${prefix}-nat-eip` }, ...commonTags],
        },
      };
      resources['NatGateway'] = {
        Type: 'AWS::EC2::NatGateway',
        Properties: {
          AllocationId: { 'Fn::GetAtt': ['NatEip', 'AllocationId'] },
          SubnetId: { Ref: 'PublicSubnetA' },
          Tags: [{ Key: 'Name', Value: `${prefix}-nat` }, ...commonTags],
        },
      };
      resources['PrivateRouteTable'] = {
        Type: 'AWS::EC2::RouteTable',
        Properties: {
          VpcId: { Ref: 'AppVpc' },
          Tags: [{ Key: 'Name', Value: `${prefix}-private-rt` }, ...commonTags],
        },
      };
      resources['PrivateDefaultRoute'] = {
        Type: 'AWS::EC2::Route',
        Properties: {
          RouteTableId: { Ref: 'PrivateRouteTable' },
          DestinationCidrBlock: '0.0.0.0/0',
          NatGatewayId: { Ref: 'NatGateway' },
        },
      };
      for (const [idx, subName] of [
        'PrivateAppSubnetA',
        'PrivateAppSubnetB',
        'PrivateDbSubnetA',
        'PrivateDbSubnetB',
      ].entries()) {
        resources[`PrivateAssoc${idx}`] = {
          Type: 'AWS::EC2::SubnetRouteTableAssociation',
          Properties: { SubnetId: { Ref: subName }, RouteTableId: { Ref: 'PrivateRouteTable' } },
        };
      }
    }

    vpcRef = { Ref: 'AppVpc' };
    publicSubnetRefs = [{ Ref: 'PublicSubnetA' }, { Ref: 'PublicSubnetB' }];
    privateAppSubnetRefs = [{ Ref: 'PrivateAppSubnetA' }, { Ref: 'PrivateAppSubnetB' }];
    privateDbSubnetRefs = [{ Ref: 'PrivateDbSubnetA' }, { Ref: 'PrivateDbSubnetB' }];
    outputs['VpcId'] = { Value: vpcRef };
  }

  // 2. Security Groups
  let albSgRef: unknown = existing.albSecurityGroupId;
  if (blueprint.network.alb?.enabled && !existing.albSecurityGroupId) {
    const allowedCidrs = blueprint.security.allowedPublicCidrs ?? ['0.0.0.0/0'];
    resources['AlbSecurityGroup'] = {
      Type: 'AWS::EC2::SecurityGroup',
      Properties: {
        GroupName: `${prefix}-alb-sg`,
        GroupDescription: 'ALB HTTP/HTTPS ingress',
        VpcId: vpcRef,
        SecurityGroupIngress: allowedCidrs.flatMap((cidr) => [
          { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: cidr },
          { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: cidr },
        ]),
        Tags: commonTags,
      },
    };
    albSgRef = { Ref: 'AlbSecurityGroup' };
  }

  resources['AppSecurityGroup'] = {
    Type: 'AWS::EC2::SecurityGroup',
    Properties: {
      GroupName: `${prefix}-app-sg`,
      GroupDescription: 'Application security group accepting traffic only from ALB',
      VpcId: vpcRef,
      SecurityGroupIngress: albSgRef
        ? [
            {
              IpProtocol: 'tcp',
              FromPort: blueprint.compute.containerPort,
              ToPort: blueprint.compute.containerPort,
              SourceSecurityGroupId: albSgRef,
            },
          ]
        : [],
      Tags: commonTags,
    },
  };

  // 3. S3 Bucket (if enabled and not reusing existing)
  let s3BucketNameRef: unknown = existing.s3BucketName ?? blueprint.storage?.bucketName;
  if (blueprint.storage?.enabled && !blueprint.storage.useExisting) {
    resources['AppS3Bucket'] = {
      Type: 'AWS::S3::Bucket',
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        BucketName: blueprint.storage.bucketName,
        VersioningConfiguration: blueprint.storage.versioning ? { Status: 'Enabled' } : undefined,
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [
            {
              ServerSideEncryptionByDefault: {
                SSEAlgorithm: blueprint.storage.encryption,
                KMSMasterKeyID:
                  blueprint.storage.encryption === 'aws:kms'
                    ? blueprint.storage.kmsKeyId
                    : undefined,
              },
            },
          ],
        },
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          IgnorePublicAcls: true,
          BlockPublicPolicy: true,
          RestrictPublicBuckets: true,
        },
        OwnershipControls: {
          Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }],
        },
        Tags: commonTags,
      },
    };
    s3BucketNameRef = { Ref: 'AppS3Bucket' };
    outputs['S3BucketName'] = { Value: s3BucketNameRef };
  }

  // 4. RDS Database + Secrets Manager (if enabled and not reusing existing)
  let dbSecretArnRef: unknown = existing.rdsSecretArn;
  let dbEndpointRef: unknown = existing.rdsEndpoint;
  let dbPort = blueprint.database?.enabled
    ? getDefaultPortForEngine(blueprint.database.engine)
    : 5432;

  if (blueprint.database?.enabled && !blueprint.database.useExisting) {
    const dbCfg = blueprint.database;
    dbPort = getDefaultPortForEngine(dbCfg.engine);

    resources['DbSecurityGroup'] = {
      Type: 'AWS::EC2::SecurityGroup',
      Properties: {
        GroupName: `${prefix}-db-sg`,
        GroupDescription: 'Database security group accepting traffic only from App SG',
        VpcId: vpcRef,
        SecurityGroupIngress: [
          {
            IpProtocol: 'tcp',
            FromPort: dbPort,
            ToPort: dbPort,
            SourceSecurityGroupId: { Ref: 'AppSecurityGroup' },
          },
        ],
        Tags: commonTags,
      },
    };

    resources['DbSubnetGroup'] = {
      Type: 'AWS::RDS::DBSubnetGroup',
      Properties: {
        DBSubnetGroupName: `${prefix}-db-subnet-group`,
        DBSubnetGroupDescription: `Private DB subnets for ${prefix}`,
        SubnetIds: privateDbSubnetRefs,
        Tags: commonTags,
      },
    };

    resources['DbCredentialsSecret'] = {
      Type: 'AWS::SecretsManager::Secret',
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        Name: `${env}/${appName}/db-credentials`,
        Description: `RDS credentials for ${prefix}`,
        GenerateSecretString: {
          SecretStringTemplate: JSON.stringify({ username: dbCfg.masterUsername }),
          GenerateStringKey: 'password',
          PasswordLength: 24,
          ExcludeCharacters: '/@" \\',
        },
        Tags: commonTags,
      },
    };

    const isAurora = dbCfg.engine === 'aurora-postgresql' || dbCfg.engine === 'aurora-mysql';
    if (isAurora) {
      resources['AppDatabaseCluster'] = {
        Type: 'AWS::RDS::DBCluster',
        DeletionPolicy: 'Snapshot',
        UpdateReplacePolicy: 'Snapshot',
        Properties: {
          DBClusterIdentifier: `${prefix}-cluster`,
          Engine: dbCfg.engine,
          EngineVersion: dbCfg.engineVersion,
          DatabaseName: dbCfg.databaseName,
          MasterUsername: {
            'Fn::Sub': '{{resolve:secretsmanager:${DbCredentialsSecret}:SecretString:username}}',
          },
          MasterUserPassword: {
            'Fn::Sub': '{{resolve:secretsmanager:${DbCredentialsSecret}:SecretString:password}}',
          },
          DBSubnetGroupName: { Ref: 'DbSubnetGroup' },
          VpcSecurityGroupIds: [{ Ref: 'DbSecurityGroup' }],
          StorageEncrypted: dbCfg.encryption,
          BackupRetentionPeriod: dbCfg.backupRetention,
          DeletionProtection: dbCfg.deletionProtection,
          Tags: commonTags,
        },
      };
      resources['AppDatabaseWriter'] = {
        Type: 'AWS::RDS::DBInstance',
        Properties: {
          DBInstanceIdentifier: `${prefix}-writer`,
          DBClusterIdentifier: { Ref: 'AppDatabaseCluster' },
          Engine: dbCfg.engine,
          DBInstanceClass: dbCfg.instanceClass,
          PubliclyAccessible: dbCfg.publiclyAccessible,
          Tags: commonTags,
        },
      };
      dbEndpointRef = { 'Fn::GetAtt': ['AppDatabaseCluster', 'Endpoint.Address'] };
    } else {
      resources['AppDatabase'] = {
        Type: 'AWS::RDS::DBInstance',
        DeletionPolicy: 'Snapshot',
        UpdateReplacePolicy: 'Snapshot',
        Properties: {
          DBInstanceIdentifier: `${prefix}-db`,
          Engine: dbCfg.engine,
          EngineVersion: dbCfg.engineVersion,
          DBInstanceClass: dbCfg.instanceClass,
          AllocatedStorage: String(dbCfg.allocatedStorageGb),
          StorageType: 'gp3',
          DBName: dbCfg.databaseName,
          MasterUsername: {
            'Fn::Sub': '{{resolve:secretsmanager:${DbCredentialsSecret}:SecretString:username}}',
          },
          MasterUserPassword: {
            'Fn::Sub': '{{resolve:secretsmanager:${DbCredentialsSecret}:SecretString:password}}',
          },
          DBSubnetGroupName: { Ref: 'DbSubnetGroup' },
          VPCSecurityGroups: [{ Ref: 'DbSecurityGroup' }],
          PubliclyAccessible: dbCfg.publiclyAccessible,
          MultiAZ: dbCfg.multiAz,
          StorageEncrypted: dbCfg.encryption,
          BackupRetentionPeriod: dbCfg.backupRetention,
          DeletionProtection: dbCfg.deletionProtection,
          Tags: commonTags,
        },
      };
      dbEndpointRef = { 'Fn::GetAtt': ['AppDatabase', 'Endpoint.Address'] };
    }

    dbSecretArnRef = { Ref: 'DbCredentialsSecret' };
    outputs['RdsEndpoint'] = { Value: dbEndpointRef };
    outputs['RdsSecretArn'] = { Value: dbSecretArnRef };
  }

  // 5. ECR Repository (if needed)
  let imageRef: unknown = blueprint.compute.image?.externalImageUri ?? existing.ecrRepositoryUri;
  if (
    blueprint.compute.type === 'ecs-fargate' &&
    blueprint.compute.image &&
    !blueprint.compute.image.useExistingEcr &&
    !blueprint.compute.image.externalImageUri
  ) {
    resources['AppEcrRepository'] = {
      Type: 'AWS::ECR::Repository',
      Properties: {
        RepositoryName: blueprint.compute.image.repository,
        ImageScanningConfiguration: { ScanOnPush: true },
        ImageTagMutability: 'IMMUTABLE',
        EncryptionConfiguration: { EncryptionType: 'AES256' },
        Tags: commonTags,
      },
    };
    imageRef = {
      'Fn::Sub': `\${AWS::AccountId}.dkr.ecr.\${AWS::Region}.amazonaws.com/${blueprint.compute.image.repository}:${blueprint.compute.image.tag}`,
    };
    outputs['EcrRepositoryUri'] = {
      Value: { 'Fn::GetAtt': ['AppEcrRepository', 'RepositoryUri'] },
    };
  } else if (existing.ecrRepositoryUri && blueprint.compute.image) {
    imageRef = `${existing.ecrRepositoryUri}:${blueprint.compute.image.tag}`;
  }

  // 6. ALB & Target Group
  let targetGroupRef: unknown;
  let albDnsRef: unknown = existing.albDnsName;
  let albZoneRef: unknown = existing.albCanonicalHostedZoneId;

  if (blueprint.network.alb?.enabled) {
    const tgName = `${prefix}-tg`.slice(0, 32);
    resources['AppTargetGroup'] = {
      Type: 'AWS::ElasticLoadBalancingV2::TargetGroup',
      Properties: {
        Name: tgName,
        VpcId: vpcRef,
        Port: blueprint.compute.containerPort,
        Protocol: 'HTTP',
        TargetType: blueprint.compute.type === 'ecs-fargate' ? 'ip' : 'instance',
        HealthCheckPath: blueprint.compute.healthCheckPath,
        HealthCheckIntervalSeconds: 30,
        HealthyThresholdCount: 2,
        UnhealthyThresholdCount: 3,
        Matcher: { HttpCode: '200-399' },
        Tags: commonTags,
      },
    };
    targetGroupRef = { Ref: 'AppTargetGroup' };
    outputs['TargetGroupArn'] = { Value: targetGroupRef };

    let albRef: unknown = existing.albArn;
    if (!blueprint.network.alb.useExisting) {
      resources['AppLoadBalancer'] = {
        Type: 'AWS::ElasticLoadBalancingV2::LoadBalancer',
        Properties: {
          Name: `${prefix}-alb`.slice(0, 32),
          Type: 'application',
          Scheme: blueprint.network.alb.scheme,
          Subnets:
            blueprint.network.alb.scheme === 'internet-facing'
              ? publicSubnetRefs
              : privateAppSubnetRefs,
          SecurityGroups: [albSgRef],
          Tags: commonTags,
        },
      };
      albRef = { Ref: 'AppLoadBalancer' };
      albDnsRef = { 'Fn::GetAtt': ['AppLoadBalancer', 'DNSName'] };
      albZoneRef = { 'Fn::GetAtt': ['AppLoadBalancer', 'CanonicalHostedZoneID'] };
      outputs['AlbDnsName'] = { Value: albDnsRef };

      const hasHttps =
        blueprint.network.alb.listeners.some((l) => l.protocol === 'HTTPS') &&
        Boolean(existing.acmCertificateArn);

      resources['HttpListener'] = {
        Type: 'AWS::ElasticLoadBalancingV2::Listener',
        Properties: {
          LoadBalancerArn: albRef,
          Port: 80,
          Protocol: 'HTTP',
          DefaultActions: hasHttps
            ? [
                {
                  Type: 'redirect',
                  RedirectConfig: { Protocol: 'HTTPS', Port: '443', StatusCode: 'HTTP_301' },
                },
              ]
            : [{ Type: 'forward', TargetGroupArn: targetGroupRef }],
        },
      };

      if (hasHttps && existing.acmCertificateArn) {
        resources['HttpsListener'] = {
          Type: 'AWS::ElasticLoadBalancingV2::Listener',
          Properties: {
            LoadBalancerArn: albRef,
            Port: 443,
            Protocol: 'HTTPS',
            SslPolicy: 'ELBSecurityPolicy-TLS13-1-2-2021-06',
            Certificates: [{ CertificateArn: existing.acmCertificateArn }],
            DefaultActions: [{ Type: 'forward', TargetGroupArn: targetGroupRef }],
          },
        };
      }
    }
  }

  // 7. ECS Fargate Cluster, IAM Roles, Task Definition, Service
  if (blueprint.compute.type === 'ecs-fargate') {
    const clusterName =
      blueprint.compute.useExistingCluster && existing.ecsClusterName
        ? existing.ecsClusterName
        : `${prefix}-cluster`;

    if (!blueprint.compute.useExistingCluster) {
      resources['EcsCluster'] = {
        Type: 'AWS::ECS::Cluster',
        Properties: {
          ClusterName: clusterName,
          ClusterSettings: [{ Name: 'containerInsights', Value: 'enabled' }],
          Tags: commonTags,
        },
      };
    }

    resources['EcsLogGroup'] = {
      Type: 'AWS::Logs::LogGroup',
      Properties: {
        LogGroupName: `/ecs/${prefix}`,
        RetentionInDays: 30,
      },
    };

    const execPolicyStatements: unknown[] = [];
    if (dbSecretArnRef) {
      execPolicyStatements.push({
        Effect: 'Allow',
        Action: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
        Resource: dbSecretArnRef,
      });
    }

    resources['EcsTaskExecutionRole'] = {
      Type: 'AWS::IAM::Role',
      Properties: {
        RoleName: `${prefix}-ecs-exec-role`,
        AssumeRolePolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { Service: 'ecs-tasks.amazonaws.com' },
              Action: 'sts:AssumeRole',
            },
          ],
        },
        ManagedPolicyArns: [
          'arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy',
        ],
        Policies:
          execPolicyStatements.length > 0
            ? [
                {
                  PolicyName: 'ReadAppSecrets',
                  PolicyDocument: { Version: '2012-10-17', Statement: execPolicyStatements },
                },
              ]
            : undefined,
      },
    };

    const taskPolicyStatements: unknown[] = [];
    if (s3BucketNameRef) {
      taskPolicyStatements.push({
        Effect: 'Allow',
        Action: ['s3:ListBucket', 's3:GetObject', 's3:PutObject'],
        Resource: [
          { 'Fn::Sub': ['arn:aws:s3:::${B}', { B: s3BucketNameRef }] },
          { 'Fn::Sub': ['arn:aws:s3:::${B}/*', { B: s3BucketNameRef }] },
        ],
      });
    }

    resources['EcsTaskRole'] = {
      Type: 'AWS::IAM::Role',
      Properties: {
        RoleName: `${prefix}-ecs-task-role`,
        AssumeRolePolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { Service: 'ecs-tasks.amazonaws.com' },
              Action: 'sts:AssumeRole',
            },
          ],
        },
        Policies:
          taskPolicyStatements.length > 0
            ? [
                {
                  PolicyName: 'LeastPrivilegeAppAccess',
                  PolicyDocument: { Version: '2012-10-17', Statement: taskPolicyStatements },
                },
              ]
            : undefined,
      },
    };

    const containerEnv: Array<{ Name: string; Value: unknown }> = Object.entries(
      blueprint.compute.environmentVariables,
    ).map(([Name, Value]) => ({ Name, Value }));
    if (dbEndpointRef) {
      containerEnv.push({ Name: 'DB_HOST', Value: dbEndpointRef });
      containerEnv.push({ Name: 'DB_PORT', Value: String(dbPort) });
    }
    if (s3BucketNameRef) {
      containerEnv.push({ Name: 'S3_BUCKET', Value: s3BucketNameRef });
    }

    const containerSecrets: Array<{ Name: string; ValueFrom: unknown }> = Object.entries(
      blueprint.compute.secretReferences,
    ).map(([Name, ValueFrom]) => ({ Name, ValueFrom }));
    if (dbSecretArnRef) {
      containerSecrets.push({
        Name: 'DB_PASSWORD',
        ValueFrom:
          typeof dbSecretArnRef === 'string'
            ? `${dbSecretArnRef}:password::`
            : { 'Fn::Sub': '${DbCredentialsSecret}:password::' },
      });
      containerSecrets.push({
        Name: 'DB_USERNAME',
        ValueFrom:
          typeof dbSecretArnRef === 'string'
            ? `${dbSecretArnRef}:username::`
            : { 'Fn::Sub': '${DbCredentialsSecret}:username::' },
      });
    }

    resources['EcsTaskDefinition'] = {
      Type: 'AWS::ECS::TaskDefinition',
      Properties: {
        Family: prefix,
        RequiresCompatibilities: ['FARGATE'],
        NetworkMode: 'awsvpc',
        Cpu: String(blueprint.compute.cpu),
        Memory: String(blueprint.compute.memory),
        ExecutionRoleArn: { 'Fn::GetAtt': ['EcsTaskExecutionRole', 'Arn'] },
        TaskRoleArn: { 'Fn::GetAtt': ['EcsTaskRole', 'Arn'] },
        ContainerDefinitions: [
          {
            Name: appName,
            Image: imageRef,
            Essential: true,
            PortMappings: [{ ContainerPort: blueprint.compute.containerPort, Protocol: 'tcp' }],
            Environment: containerEnv,
            Secrets: containerSecrets.length > 0 ? containerSecrets : undefined,
            LogConfiguration: {
              LogDriver: 'awslogs',
              Options: {
                'awslogs-group': { Ref: 'EcsLogGroup' },
                'awslogs-region': { Ref: 'AWS::Region' },
                'awslogs-stream-prefix': appName,
              },
            },
          },
        ],
        Tags: commonTags,
      },
    };

    const dependsOn: string[] = [];
    if (resources['HttpListener']) dependsOn.push('HttpListener');
    if (resources['HttpsListener']) dependsOn.push('HttpsListener');

    resources['EcsService'] = {
      Type: 'AWS::ECS::Service',
      DependsOn: dependsOn.length > 0 ? dependsOn : undefined,
      Properties: {
        ServiceName: `${prefix}-service`,
        Cluster: blueprint.compute.useExistingCluster ? clusterName : { Ref: 'EcsCluster' },
        TaskDefinition: { Ref: 'EcsTaskDefinition' },
        DesiredCount: blueprint.compute.desiredCount,
        LaunchType: 'FARGATE',
        DeploymentConfiguration: {
          MinimumHealthyPercent: 100,
          MaximumPercent: 200,
          DeploymentCircuitBreaker: {
            Enable: true,
            Rollback: blueprint.deployment.automaticRollback,
          },
        },
        NetworkConfiguration: {
          AwsvpcConfiguration: {
            Subnets: privateAppSubnetRefs,
            SecurityGroups: [{ Ref: 'AppSecurityGroup' }],
            AssignPublicIp: 'DISABLED',
          },
        },
        LoadBalancers: targetGroupRef
          ? [
              {
                TargetGroupArn: targetGroupRef,
                ContainerName: appName,
                ContainerPort: blueprint.compute.containerPort,
              },
            ]
          : undefined,
        HealthCheckGracePeriodSeconds: targetGroupRef ? 60 : undefined,
        Tags: commonTags,
      },
    };
    outputs['EcsServiceName'] = { Value: `${prefix}-service` };
  }

  // 8. Route 53 Alias Record (when hostedZoneId is in Route 53 and ALB created/known)
  if (
    blueprint.network.alb?.domain?.enabled &&
    blueprint.network.alb.domain.hostname &&
    existing.hostedZoneId &&
    albDnsRef &&
    albZoneRef
  ) {
    resources['DnsAliasRecord'] = {
      Type: 'AWS::Route53::RecordSet',
      Properties: {
        HostedZoneId: existing.hostedZoneId.replace('/hostedzone/', ''),
        Name: blueprint.network.alb.domain.hostname,
        Type: 'A',
        AliasTarget: {
          DNSName: albDnsRef,
          HostedZoneId: albZoneRef,
          EvaluateTargetHealth: true,
        },
      },
    };
    outputs['DomainUrl'] = {
      Value: `https://${blueprint.network.alb.domain.hostname}`,
    };
  }

  const template = {
    AWSTemplateFormatVersion: '2010-09-09',
    Description: `AWS Infrastructure Manager stack for ${appName} (${env})`,
    ...(Object.keys(parameters).length > 0 ? { Parameters: parameters } : {}),
    Resources: resources,
    Outputs: outputs,
  };

  return {
    template,
    templateBody: JSON.stringify(template, null, 2),
    parameters: parameterValues,
  };
}
