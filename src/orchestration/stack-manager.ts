import {
  type CloudFormationClient,
  CreateStackCommand,
  DeleteStackCommand,
  DescribeStackDriftDetectionStatusCommand,
  DescribeStackEventsCommand,
  DescribeStackResourcesCommand,
  DescribeStacksCommand,
  DetectStackDriftCommand,
  type Stack,
  type StackEvent,
  type StackResource,
  UpdateStackCommand,
} from '@aws-sdk/client-cloudformation';
import { pollWithBackoff } from '../core/execution-engine.js';
import { classifyAwsError } from '../utils/errors.js';
import { toAwsTags } from '../utils/format.js';

export class StackManager {
  constructor(private readonly cfn: CloudFormationClient) {}

  public async describeStack(stackName: string): Promise<Stack | null> {
    try {
      const res = await this.cfn.send(new DescribeStacksCommand({ StackName: stackName }));
      return res.Stacks?.[0] ?? null;
    } catch (error) {
      const classified = classifyAwsError(error);
      if (classified.message.includes('does not exist') || classified.code === 'AWS_NOT_FOUND') {
        return null;
      }
      throw classified;
    }
  }

  public async listManagedStacks(): Promise<Stack[]> {
    try {
      const res = await this.cfn.send(new DescribeStacksCommand({}));
      return (res.Stacks ?? []).filter((s) =>
        s.Tags?.some((t) => t.Key === 'ManagedBy' && t.Value === 'aws-infrastructure-manager'),
      );
    } catch (error) {
      throw classifyAwsError(error, 'List CloudFormation stacks');
    }
  }

  public async listStackResources(stackName: string): Promise<StackResource[]> {
    try {
      const res = await this.cfn.send(new DescribeStackResourcesCommand({ StackName: stackName }));
      return res.StackResources ?? [];
    } catch (error) {
      throw classifyAwsError(error, `Describe stack resources for ${stackName}`);
    }
  }

  public async getRecentStackEvents(stackName: string, limit = 25): Promise<StackEvent[]> {
    try {
      const res = await this.cfn.send(new DescribeStackEventsCommand({ StackName: stackName }));
      return (res.StackEvents ?? []).slice(0, limit);
    } catch (error) {
      throw classifyAwsError(error, `Describe stack events for ${stackName}`);
    }
  }

  public async createStack(options: {
    stackName: string;
    templateBody: string;
    parameters?: Array<{ ParameterKey: string; ParameterValue: string }>;
    tags?: Record<string, string>;
    disableRollback?: boolean;
  }): Promise<string> {
    try {
      const res = await this.cfn.send(
        new CreateStackCommand({
          StackName: options.stackName,
          TemplateBody: options.templateBody,
          Parameters: options.parameters,
          Capabilities: ['CAPABILITY_NAMED_IAM'],
          DisableRollback: options.disableRollback,
          Tags: toAwsTags({ ManagedBy: 'aws-infrastructure-manager', ...options.tags }),
        }),
      );
      return res.StackId ?? options.stackName;
    } catch (error) {
      throw classifyAwsError(error, `Create stack ${options.stackName}`);
    }
  }

  public async updateStack(options: {
    stackName: string;
    templateBody: string;
    parameters?: Array<{ ParameterKey: string; ParameterValue: string }>;
  }): Promise<void> {
    try {
      await this.cfn.send(
        new UpdateStackCommand({
          StackName: options.stackName,
          TemplateBody: options.templateBody,
          Parameters: options.parameters,
          Capabilities: ['CAPABILITY_NAMED_IAM'],
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Update stack ${options.stackName}`);
    }
  }

  public async deleteStack(stackName: string, retainResources?: string[]): Promise<void> {
    try {
      await this.cfn.send(
        new DeleteStackCommand({
          StackName: stackName,
          RetainResources:
            retainResources && retainResources.length > 0 ? retainResources : undefined,
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Delete stack ${stackName}`);
    }
  }

  public async detectDrift(
    stackName: string,
  ): Promise<{ driftStatus: string; driftedCount: number }> {
    try {
      const start = await this.cfn.send(new DetectStackDriftCommand({ StackName: stackName }));
      const detectionId = start.StackDriftDetectionId;
      if (!detectionId) {
        return { driftStatus: 'UNKNOWN', driftedCount: 0 };
      }

      return await pollWithBackoff({
        label: `Stack drift detection (${stackName})`,
        initialDelayMs: 2000,
        timeoutMs: 120000,
        check: async () => {
          const status = await this.cfn.send(
            new DescribeStackDriftDetectionStatusCommand({ StackDriftDetectionId: detectionId }),
          );
          if (status.DetectionStatus === 'DETECTION_FAILED') {
            return {
              done: false,
              failed: true,
              reason: status.DetectionStatusReason ?? 'Drift detection failed',
            };
          }
          return {
            done: status.DetectionStatus === 'DETECTION_COMPLETE',
            value: {
              driftStatus: status.StackDriftStatus ?? 'UNKNOWN',
              driftedCount: status.DriftedStackResourceCount ?? 0,
            },
          };
        },
      });
    } catch (error) {
      throw classifyAwsError(error, `Detect drift for stack ${stackName}`);
    }
  }
}
