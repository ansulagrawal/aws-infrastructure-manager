import {
  type Change,
  type CloudFormationClient,
  CreateChangeSetCommand,
  DeleteChangeSetCommand,
  DescribeChangeSetCommand,
  ExecuteChangeSetCommand,
} from '@aws-sdk/client-cloudformation';
import { pollWithBackoff } from '../core/execution-engine.js';
import { classifyAwsError } from '../utils/errors.js';
import { toAwsTags } from '../utils/format.js';

export interface ChangeSetPreview {
  changeSetName: string;
  changeSetId: string;
  status: string;
  statusReason?: string;
  hasChanges: boolean;
  changes: Array<{
    action: string;
    logicalResourceId: string;
    physicalResourceId?: string;
    resourceType: string;
    replacement: string;
  }>;
}

export class ChangeSetManager {
  constructor(private readonly cfn: CloudFormationClient) {}

  public async createAndDescribeChangeSet(options: {
    stackName: string;
    changeSetName: string;
    changeSetType: 'CREATE' | 'UPDATE';
    templateBody: string;
    parameters?: Array<{ ParameterKey: string; ParameterValue: string }>;
    tags?: Record<string, string>;
  }): Promise<ChangeSetPreview> {
    try {
      const created = await this.cfn.send(
        new CreateChangeSetCommand({
          StackName: options.stackName,
          ChangeSetName: options.changeSetName,
          ChangeSetType: options.changeSetType,
          TemplateBody: options.templateBody,
          Parameters: options.parameters,
          Capabilities: ['CAPABILITY_NAMED_IAM'],
          Tags: toAwsTags({ ManagedBy: 'aws-infrastructure-manager', ...options.tags }),
        }),
      );

      const csId = created.Id ?? options.changeSetName;

      const described = await pollWithBackoff({
        label: `CloudFormation ChangeSet (${options.changeSetName})`,
        initialDelayMs: 2000,
        maxDelayMs: 6000,
        timeoutMs: 120000,
        check: async () => {
          const res = await this.cfn.send(
            new DescribeChangeSetCommand({
              StackName: options.stackName,
              ChangeSetName: options.changeSetName,
            }),
          );
          if (res.Status === 'FAILED') {
            const noChanges = (res.StatusReason ?? '').includes("didn't contain changes");
            if (noChanges) {
              return { done: true, value: res };
            }
            return {
              done: false,
              failed: true,
              reason: res.StatusReason ?? 'ChangeSet creation failed',
            };
          }
          return {
            done: res.Status === 'CREATE_COMPLETE',
            statusText: `ChangeSet status: ${res.Status}`,
            value: res,
          };
        },
      });

      const changes = (described.Changes ?? []).map((c: Change) => ({
        action: c.ResourceChange?.Action ?? 'Modify',
        logicalResourceId: c.ResourceChange?.LogicalResourceId ?? '',
        physicalResourceId: c.ResourceChange?.PhysicalResourceId,
        resourceType: c.ResourceChange?.ResourceType ?? '',
        replacement: c.ResourceChange?.Replacement ?? 'False',
      }));

      return {
        changeSetName: options.changeSetName,
        changeSetId: csId,
        status: described.Status ?? 'UNKNOWN',
        statusReason: described.StatusReason,
        hasChanges: changes.length > 0 && described.Status === 'CREATE_COMPLETE',
        changes,
      };
    } catch (error) {
      throw classifyAwsError(error, `Create ChangeSet ${options.changeSetName}`);
    }
  }

  public async executeChangeSet(stackName: string, changeSetName: string): Promise<void> {
    try {
      await this.cfn.send(
        new ExecuteChangeSetCommand({
          StackName: stackName,
          ChangeSetName: changeSetName,
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Execute ChangeSet ${changeSetName}`);
    }
  }

  public async deleteChangeSet(stackName: string, changeSetName: string): Promise<void> {
    try {
      await this.cfn.send(
        new DeleteChangeSetCommand({
          StackName: stackName,
          ChangeSetName: changeSetName,
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Delete ChangeSet ${changeSetName}`);
    }
  }
}
