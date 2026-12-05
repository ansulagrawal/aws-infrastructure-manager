import {
  AddRoleToInstanceProfileCommand,
  AttachRolePolicyCommand,
  CreateInstanceProfileCommand,
  CreateRoleCommand,
  GetGroupPolicyCommand,
  GetRoleCommand,
  GetRolePolicyCommand,
  GetUserPolicyCommand,
  type IAMClient,
  PutGroupPolicyCommand,
  PutRolePolicyCommand,
  PutUserPolicyCommand,
  type Role,
} from '@aws-sdk/client-iam';
import type { IamPolicyDocument } from '../../permissions/policy-generator.js';
import { mergePolicyDocuments, type PolicyMergeResult } from '../../permissions/policy-merger.js';
import { classifyAwsError } from '../../utils/errors.js';
import { toAwsTags } from '../../utils/format.js';

export class IamManager {
  constructor(private readonly iam: IAMClient) {}

  public async getRole(roleName: string): Promise<Role | null> {
    try {
      const res = await this.iam.send(new GetRoleCommand({ RoleName: roleName }));
      return res.Role ?? null;
    } catch (error) {
      const classified = classifyAwsError(error, `Get IAM role ${roleName}`);
      if (classified.code === 'AWS_NOT_FOUND') return null;
      throw classified;
    }
  }

  public async createServiceRole(options: {
    roleName: string;
    servicePrincipal: string;
    description?: string;
    managedPolicyArns?: string[];
    inlinePolicy?: { name: string; document: IamPolicyDocument };
    createInstanceProfile?: boolean;
    tags?: Record<string, string>;
  }): Promise<{ roleArn: string; instanceProfileArn?: string }> {
    try {
      const trustPolicy = {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: options.servicePrincipal },
            Action: 'sts:AssumeRole',
          },
        ],
      };

      const roleRes = await this.iam.send(
        new CreateRoleCommand({
          RoleName: options.roleName,
          Description: options.description,
          AssumeRolePolicyDocument: JSON.stringify(trustPolicy),
          Tags: toAwsTags(options.tags),
        }),
      );

      for (const policyArn of options.managedPolicyArns ?? []) {
        await this.iam.send(
          new AttachRolePolicyCommand({
            RoleName: options.roleName,
            PolicyArn: policyArn,
          }),
        );
      }

      if (options.inlinePolicy) {
        await this.iam.send(
          new PutRolePolicyCommand({
            RoleName: options.roleName,
            PolicyName: options.inlinePolicy.name,
            PolicyDocument: JSON.stringify(options.inlinePolicy.document),
          }),
        );
      }

      let instanceProfileArn: string | undefined;
      if (options.createInstanceProfile) {
        const prof = await this.iam.send(
          new CreateInstanceProfileCommand({
            InstanceProfileName: options.roleName,
            Tags: toAwsTags(options.tags),
          }),
        );
        await this.iam.send(
          new AddRoleToInstanceProfileCommand({
            InstanceProfileName: options.roleName,
            RoleName: options.roleName,
          }),
        );
        instanceProfileArn = prof.InstanceProfile?.Arn;
      }

      return {
        roleArn: roleRes.Role?.Arn ?? '',
        instanceProfileArn,
      };
    } catch (error) {
      throw classifyAwsError(error, `Create IAM role ${options.roleName}`);
    }
  }

  public async mergeAndPutInlinePolicy(options: {
    principalKind: 'role' | 'user' | 'group';
    principalName: string;
    policyName: string;
    incomingPolicy: IamPolicyDocument;
    sidPrefixToReplace?: string;
  }): Promise<PolicyMergeResult> {
    let existingDoc: IamPolicyDocument | null = null;
    try {
      if (options.principalKind === 'role') {
        const res = await this.iam.send(
          new GetRolePolicyCommand({
            RoleName: options.principalName,
            PolicyName: options.policyName,
          }),
        );
        if (res.PolicyDocument) {
          existingDoc = JSON.parse(decodeURIComponent(res.PolicyDocument)) as IamPolicyDocument;
        }
      } else if (options.principalKind === 'user') {
        const res = await this.iam.send(
          new GetUserPolicyCommand({
            UserName: options.principalName,
            PolicyName: options.policyName,
          }),
        );
        if (res.PolicyDocument) {
          existingDoc = JSON.parse(decodeURIComponent(res.PolicyDocument)) as IamPolicyDocument;
        }
      } else {
        const res = await this.iam.send(
          new GetGroupPolicyCommand({
            GroupName: options.principalName,
            PolicyName: options.policyName,
          }),
        );
        if (res.PolicyDocument) {
          existingDoc = JSON.parse(decodeURIComponent(res.PolicyDocument)) as IamPolicyDocument;
        }
      }
    } catch (error) {
      const classified = classifyAwsError(error);
      if (classified.code !== 'AWS_NOT_FOUND') {
        throw classified;
      }
    }

    const mergeResult = mergePolicyDocuments(existingDoc, options.incomingPolicy, {
      sidPrefixToReplace: options.sidPrefixToReplace,
    });

    const serialized = JSON.stringify(mergeResult.merged);
    try {
      if (options.principalKind === 'role') {
        await this.iam.send(
          new PutRolePolicyCommand({
            RoleName: options.principalName,
            PolicyName: options.policyName,
            PolicyDocument: serialized,
          }),
        );
      } else if (options.principalKind === 'user') {
        await this.iam.send(
          new PutUserPolicyCommand({
            UserName: options.principalName,
            PolicyName: options.policyName,
            PolicyDocument: serialized,
          }),
        );
      } else {
        await this.iam.send(
          new PutGroupPolicyCommand({
            GroupName: options.principalName,
            PolicyName: options.policyName,
            PolicyDocument: serialized,
          }),
        );
      }
      return mergeResult;
    } catch (error) {
      throw classifyAwsError(error, `Apply inline policy ${options.policyName}`);
    }
  }
}
