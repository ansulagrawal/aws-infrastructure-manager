import { ACMClient } from '@aws-sdk/client-acm';
import { ApplicationAutoScalingClient } from '@aws-sdk/client-application-auto-scaling';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { EC2Client } from '@aws-sdk/client-ec2';
import { ECRClient } from '@aws-sdk/client-ecr';
import { ECSClient } from '@aws-sdk/client-ecs';
import { ElasticLoadBalancingV2Client } from '@aws-sdk/client-elastic-load-balancing-v2';
import { IAMClient } from '@aws-sdk/client-iam';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { PricingClient } from '@aws-sdk/client-pricing';
import { RDSClient } from '@aws-sdk/client-rds';
import { Route53Client } from '@aws-sdk/client-route-53';
import { S3Client } from '@aws-sdk/client-s3';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SNSClient } from '@aws-sdk/client-sns';
import { SQSClient } from '@aws-sdk/client-sqs';
import { SSMClient } from '@aws-sdk/client-ssm';
import { STSClient } from '@aws-sdk/client-sts';
import type { AwsSession } from '../../core/aws-session.js';
import { getAwsRequestHandlerConfig } from './http-agent.js';

export interface AwsClientsBundle {
  sts: STSClient;
  s3: S3Client;
  iam: IAMClient;
  ec2: EC2Client;
  rds: RDSClient;
  secretsManager: SecretsManagerClient;
  ecs: ECSClient;
  ecr: ECRClient;
  elbv2: ElasticLoadBalancingV2Client;
  route53: Route53Client;
  acm: ACMClient;
  cloudFormation: CloudFormationClient;
  cloudFront: CloudFrontClient;
  cloudWatchLogs: CloudWatchLogsClient;
  autoScaling: ApplicationAutoScalingClient;
  lambda: LambdaClient;
  sqs: SQSClient;
  sns: SNSClient;
  ssm: SSMClient;
  pricing: PricingClient;
}

export class AwsClientFactory {
  constructor(
    private readonly session: AwsSession,
    private readonly overrides?: Partial<AwsClientsBundle>,
  ) {}

  private getConfig(regionOverride?: string) {
    const active = this.session.requireActive();
    return {
      region: regionOverride ?? active.region,
      credentials: active.credentials,
      maxAttempts: 5,
      requestHandler: getAwsRequestHandlerConfig(),
    };
  }

  public sts(): STSClient {
    return this.overrides?.sts ?? new STSClient(this.getConfig());
  }

  public s3(regionOverride?: string): S3Client {
    return this.overrides?.s3 ?? new S3Client(this.getConfig(regionOverride));
  }

  public iam(): IAMClient {
    return this.overrides?.iam ?? new IAMClient(this.getConfig('us-east-1'));
  }

  public ec2(regionOverride?: string): EC2Client {
    return this.overrides?.ec2 ?? new EC2Client(this.getConfig(regionOverride));
  }

  public rds(regionOverride?: string): RDSClient {
    return this.overrides?.rds ?? new RDSClient(this.getConfig(regionOverride));
  }

  public secretsManager(regionOverride?: string): SecretsManagerClient {
    return (
      this.overrides?.secretsManager ?? new SecretsManagerClient(this.getConfig(regionOverride))
    );
  }

  public ecs(regionOverride?: string): ECSClient {
    return this.overrides?.ecs ?? new ECSClient(this.getConfig(regionOverride));
  }

  public ecr(regionOverride?: string): ECRClient {
    return this.overrides?.ecr ?? new ECRClient(this.getConfig(regionOverride));
  }

  public elbv2(regionOverride?: string): ElasticLoadBalancingV2Client {
    return (
      this.overrides?.elbv2 ?? new ElasticLoadBalancingV2Client(this.getConfig(regionOverride))
    );
  }

  public route53(): Route53Client {
    return this.overrides?.route53 ?? new Route53Client(this.getConfig('us-east-1'));
  }

  public acm(regionOverride?: string): ACMClient {
    return this.overrides?.acm ?? new ACMClient(this.getConfig(regionOverride));
  }

  public cloudFormation(regionOverride?: string): CloudFormationClient {
    return (
      this.overrides?.cloudFormation ?? new CloudFormationClient(this.getConfig(regionOverride))
    );
  }

  public cloudFront(): CloudFrontClient {
    return this.overrides?.cloudFront ?? new CloudFrontClient(this.getConfig('us-east-1'));
  }

  public lambda(regionOverride?: string): LambdaClient {
    return this.overrides?.lambda ?? new LambdaClient(this.getConfig(regionOverride));
  }

  public sqs(regionOverride?: string): SQSClient {
    return this.overrides?.sqs ?? new SQSClient(this.getConfig(regionOverride));
  }

  public sns(regionOverride?: string): SNSClient {
    return this.overrides?.sns ?? new SNSClient(this.getConfig(regionOverride));
  }

  public cloudWatchLogs(regionOverride?: string): CloudWatchLogsClient {
    return (
      this.overrides?.cloudWatchLogs ?? new CloudWatchLogsClient(this.getConfig(regionOverride))
    );
  }

  public autoScaling(regionOverride?: string): ApplicationAutoScalingClient {
    return (
      this.overrides?.autoScaling ??
      new ApplicationAutoScalingClient(this.getConfig(regionOverride))
    );
  }

  public ssm(regionOverride?: string): SSMClient {
    return this.overrides?.ssm ?? new SSMClient(this.getConfig(regionOverride));
  }

  public pricing(): PricingClient {
    // AWS Price List Query API is hosted in us-east-1 and ap-south-1
    return this.overrides?.pricing ?? new PricingClient(this.getConfig('us-east-1'));
  }
}
