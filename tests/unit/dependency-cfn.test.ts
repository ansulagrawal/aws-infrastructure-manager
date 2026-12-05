import { describe, expect, it } from 'vitest';
import { applicationBlueprintSchema } from '../../src/config/schemas/index.js';
import { DependencyGraph } from '../../src/core/dependency-engine.js';
import { buildBlueprintDependencyGraph } from '../../src/deployments/stack-planner.js';
import { generateApplicationStackTemplate } from '../../src/orchestration/templates/application-stack-template.js';

describe('Phase 8 Dependency Engine & CloudFormation Orchestration', () => {
  it('computes valid topological creation and reverse deletion order and detects cycles', () => {
    const graph = new DependencyGraph();
    graph.addNode({
      id: 'vpc',
      type: 'vpc',
      label: 'main-vpc',
      action: 'create',
      ownership: 'cloudformation-managed',
      dependsOn: [],
    });
    graph.addNode({
      id: 'sg',
      type: 'security-group',
      label: 'app-sg',
      action: 'create',
      ownership: 'cloudformation-managed',
      dependsOn: ['vpc'],
    });
    graph.addNode({
      id: 'ecs',
      type: 'ecs-service',
      label: 'api',
      action: 'create',
      ownership: 'cloudformation-managed',
      dependsOn: ['sg'],
    });

    const createOrder = graph.getCreationOrder().map((n) => n.id);
    expect(createOrder).toEqual(['vpc', 'sg', 'ecs']);
    const deleteOrder = graph.getDeletionOrder().map((n) => n.id);
    expect(deleteOrder).toEqual(['ecs', 'sg', 'vpc']);

    // Cycle detection
    const cyclic = new DependencyGraph();
    cyclic.addNode({
      id: 'a',
      type: 'vpc',
      label: 'a',
      action: 'create',
      ownership: 'cloudformation-managed',
      dependsOn: ['b'],
    });
    cyclic.addNode({
      id: 'b',
      type: 'subnet',
      label: 'b',
      action: 'create',
      ownership: 'cloudformation-managed',
      dependsOn: ['a'],
    });
    expect(() => cyclic.getCreationOrder()).toThrow(/Circular dependency/);
  });

  it('generates complete CloudFormation template for containerized app + RDS + S3 + ALB + Route53', () => {
    const bp = applicationBlueprintSchema.parse({
      application: { name: 'acme-api', environment: 'production', region: 'ap-south-1' },
      network: {
        useExistingVpc: false,
        preset: 'highly-available',
        alb: {
          enabled: true,
          scheme: 'internet-facing',
          listeners: [
            { port: 80, protocol: 'HTTP', action: 'redirect-https' },
            { port: 443, protocol: 'HTTPS', action: 'forward' },
          ],
          domain: { enabled: true, hostname: 'api.example.com' },
        },
      },
      compute: {
        type: 'ecs-fargate',
        image: { repository: 'acme-api', tag: 'v1.2.0' },
        cpu: 512,
        memory: 1024,
        desiredCount: 2,
        containerPort: 3000,
      },
      database: {
        enabled: true,
        engine: 'postgres',
        instanceClass: 'db.t4g.medium',
        publiclyAccessible: false,
        encryption: true,
        backupRetention: 7,
      },
      storage: {
        enabled: true,
        bucketName: 'acme-api-assets-prod',
        versioning: true,
        encryption: 'AES256',
      },
    });

    const graph = buildBlueprintDependencyGraph(bp, {
      acmCertificateArn: 'arn:aws:acm:ap-south-1:123456789012:certificate/cert-1',
      hostedZoneId: '/hostedzone/Z123',
    });
    expect(graph.validateDependencies().valid).toBe(true);

    const cfn = generateApplicationStackTemplate({
      blueprint: bp,
      availabilityZones: ['ap-south-1a', 'ap-south-1b'],
      existing: {
        acmCertificateArn: 'arn:aws:acm:ap-south-1:123456789012:certificate/cert-1',
        hostedZoneId: '/hostedzone/Z123',
      },
    });

    const resources = cfn.template['Resources'] as Record<
      string,
      { Type: string; DeletionPolicy?: string }
    >;
    expect(resources['AppVpc']?.Type).toBe('AWS::EC2::VPC');
    expect(resources['AppDatabase']?.Type).toBe('AWS::RDS::DBInstance');
    expect(resources['AppDatabase']?.DeletionPolicy).toBe('Snapshot');
    expect(resources['AppS3Bucket']?.DeletionPolicy).toBe('Retain');
    expect(resources['DbCredentialsSecret']?.Type).toBe('AWS::SecretsManager::Secret');
    expect(resources['HttpsListener']?.Type).toBe('AWS::ElasticLoadBalancingV2::Listener');
    expect(resources['EcsService']?.Type).toBe('AWS::ECS::Service');
    expect(resources['DnsAliasRecord']?.Type).toBe('AWS::Route53::RecordSet');

    // Ensure no plaintext DB password exists in the template
    expect(cfn.templateBody).toContain('resolve:secretsmanager');
    expect(cfn.templateBody).not.toContain('MasterUserPassword":"');
  });

  it('reuses existing VPC and Cluster in generated CloudFormation template without duplicating them', () => {
    const bp = applicationBlueprintSchema.parse({
      application: { name: 'orders-api', environment: 'staging', region: 'us-east-1' },
      network: {
        useExistingVpc: true,
        vpcId: 'vpc-0999',
        alb: { enabled: true, scheme: 'internet-facing' },
      },
      compute: {
        type: 'ecs-fargate',
        useExistingCluster: true,
        clusterName: 'shared-staging',
        image: { repository: 'orders-api', tag: 'latest', useExistingEcr: true },
        cpu: 256,
        memory: 512,
        desiredCount: 1,
        containerPort: 8080,
      },
    });

    const cfn = generateApplicationStackTemplate({
      blueprint: bp,
      availabilityZones: ['us-east-1a', 'us-east-1b'],
      existing: {
        vpcId: 'vpc-0999',
        publicSubnetIds: ['subnet-p1', 'subnet-p2'],
        privateAppSubnetIds: ['subnet-a1', 'subnet-a2'],
        ecsClusterName: 'shared-staging',
        ecrRepositoryUri: '123456789012.dkr.ecr.us-east-1.amazonaws.com/orders-api',
      },
    });

    const resources = cfn.template['Resources'] as Record<string, unknown>;
    expect(resources['AppVpc']).toBeUndefined();
    expect(resources['EcsCluster']).toBeUndefined();
    expect(resources['AppEcrRepository']).toBeUndefined();
    expect(resources['EcsService']).toBeDefined();

    // Missing required subnets on existing VPC throws ValidationError
    expect(() =>
      generateApplicationStackTemplate({
        blueprint: bp,
        availabilityZones: ['us-east-1a', 'us-east-1b'],
        existing: { vpcId: 'vpc-0999' },
      }),
    ).toThrow(/requires at least 2 publicSubnetIds/);
  });

  it('generates Aurora DBCluster + writer instance for aurora-postgresql blueprints', () => {
    const bp = applicationBlueprintSchema.parse({
      application: { name: 'ledger-api', environment: 'production', region: 'ap-south-1' },
      network: { useExistingVpc: false, preset: 'simple', alb: { enabled: false } },
      compute: {
        type: 'ecs-fargate',
        image: { repository: 'ledger-api', tag: 'v1' },
        cpu: 512,
        memory: 1024,
        desiredCount: 2,
        containerPort: 3000,
      },
      database: {
        enabled: true,
        engine: 'aurora-postgresql',
        instanceClass: 'db.r6g.large',
      },
    });

    const cfn = generateApplicationStackTemplate({
      blueprint: bp,
      availabilityZones: ['ap-south-1a', 'ap-south-1b'],
    });
    const resources = cfn.template['Resources'] as Record<string, { Type: string }>;
    expect(resources['AppDatabaseCluster']?.Type).toBe('AWS::RDS::DBCluster');
    expect(resources['AppDatabaseWriter']?.Type).toBe('AWS::RDS::DBInstance');
  });
});
