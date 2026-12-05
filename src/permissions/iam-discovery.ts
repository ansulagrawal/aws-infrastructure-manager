import {
  GetGroupPolicyCommand,
  GetRolePolicyCommand,
  GetUserPolicyCommand,
  type Group,
  type IAMClient,
  type InstanceProfile,
  ListAttachedGroupPoliciesCommand,
  ListAttachedRolePoliciesCommand,
  ListAttachedUserPoliciesCommand,
  ListGroupPoliciesCommand,
  ListGroupsCommand,
  ListInstanceProfilesCommand,
  ListPoliciesCommand,
  ListRolePoliciesCommand,
  ListRolesCommand,
  ListUserPoliciesCommand,
  ListUsersCommand,
  type Policy,
  type Role,
  type User,
} from '@aws-sdk/client-iam';
import { classifyAwsError } from '../utils/errors.js';

export interface DiscoveredIamPrincipal {
  kind: 'role' | 'user' | 'group';
  name: string;
  arn: string;
  id: string;
  createDate?: Date;
}

export class IamDiscovery {
  constructor(private readonly iam: IAMClient) {}

  public async listRoles(prefix?: string): Promise<Role[]> {
    try {
      const roles: Role[] = [];
      let marker: string | undefined;
      do {
        const res = await this.iam.send(
          new ListRolesCommand({ PathPrefix: prefix, Marker: marker }),
        );
        roles.push(...(res.Roles ?? []));
        marker = res.IsTruncated ? res.Marker : undefined;
      } while (marker);
      return roles;
    } catch (error) {
      throw classifyAwsError(error, 'List IAM roles');
    }
  }

  public async listUsers(): Promise<User[]> {
    try {
      const users: User[] = [];
      let marker: string | undefined;
      do {
        const res = await this.iam.send(new ListUsersCommand({ Marker: marker }));
        users.push(...(res.Users ?? []));
        marker = res.IsTruncated ? res.Marker : undefined;
      } while (marker);
      return users;
    } catch (error) {
      throw classifyAwsError(error, 'List IAM users');
    }
  }

  public async listGroups(): Promise<Group[]> {
    try {
      const groups: Group[] = [];
      let marker: string | undefined;
      do {
        const res = await this.iam.send(new ListGroupsCommand({ Marker: marker }));
        groups.push(...(res.Groups ?? []));
        marker = res.IsTruncated ? res.Marker : undefined;
      } while (marker);
      return groups;
    } catch (error) {
      throw classifyAwsError(error, 'List IAM groups');
    }
  }

  public async listCustomerManagedPolicies(onlyAttached = false): Promise<Policy[]> {
    try {
      const policies: Policy[] = [];
      let marker: string | undefined;
      do {
        const res = await this.iam.send(
          new ListPoliciesCommand({ Scope: 'Local', OnlyAttached: onlyAttached, Marker: marker }),
        );
        policies.push(...(res.Policies ?? []));
        marker = res.IsTruncated ? res.Marker : undefined;
      } while (marker);
      return policies;
    } catch (error) {
      throw classifyAwsError(error, 'List IAM policies');
    }
  }

  public async listInstanceProfiles(): Promise<InstanceProfile[]> {
    try {
      const profiles: InstanceProfile[] = [];
      let marker: string | undefined;
      do {
        const res = await this.iam.send(new ListInstanceProfilesCommand({ Marker: marker }));
        profiles.push(...(res.InstanceProfiles ?? []));
        marker = res.IsTruncated ? res.Marker : undefined;
      } while (marker);
      return profiles;
    } catch (error) {
      throw classifyAwsError(error, 'List IAM instance profiles');
    }
  }

  public async listAllPrincipals(): Promise<DiscoveredIamPrincipal[]> {
    const [roles, users, groups] = await Promise.all([
      this.listRoles(),
      this.listUsers(),
      this.listGroups(),
    ]);

    return [
      ...roles.map((r) => ({
        kind: 'role' as const,
        name: r.RoleName ?? '',
        arn: r.Arn ?? '',
        id: r.RoleId ?? '',
        createDate: r.CreateDate,
      })),
      ...users.map((u) => ({
        kind: 'user' as const,
        name: u.UserName ?? '',
        arn: u.Arn ?? '',
        id: u.UserId ?? '',
        createDate: u.CreateDate,
      })),
      ...groups.map((g) => ({
        kind: 'group' as const,
        name: g.GroupName ?? '',
        arn: g.Arn ?? '',
        id: g.GroupId ?? '',
        createDate: g.CreateDate,
      })),
    ];
  }

  public async inspectPrincipalPolicies(
    kind: 'role' | 'user' | 'group',
    name: string,
  ): Promise<{
    attachedPolicies: Array<{ name: string; arn: string }>;
    inlinePolicies: Array<{ name: string; document: Record<string, unknown> }>;
  }> {
    try {
      const attachedPolicies: Array<{ name: string; arn: string }> = [];
      const inlinePolicies: Array<{ name: string; document: Record<string, unknown> }> = [];

      if (kind === 'role') {
        const attached = await this.iam.send(
          new ListAttachedRolePoliciesCommand({ RoleName: name }),
        );
        for (const p of attached.AttachedPolicies ?? []) {
          if (p.PolicyName && p.PolicyArn)
            attachedPolicies.push({ name: p.PolicyName, arn: p.PolicyArn });
        }
        const inline = await this.iam.send(new ListRolePoliciesCommand({ RoleName: name }));
        for (const policyName of inline.PolicyNames ?? []) {
          const doc = await this.iam.send(
            new GetRolePolicyCommand({ RoleName: name, PolicyName: policyName }),
          );
          if (doc.PolicyDocument) {
            inlinePolicies.push({
              name: policyName,
              document: JSON.parse(decodeURIComponent(doc.PolicyDocument)) as Record<
                string,
                unknown
              >,
            });
          }
        }
      } else if (kind === 'user') {
        const attached = await this.iam.send(
          new ListAttachedUserPoliciesCommand({ UserName: name }),
        );
        for (const p of attached.AttachedPolicies ?? []) {
          if (p.PolicyName && p.PolicyArn)
            attachedPolicies.push({ name: p.PolicyName, arn: p.PolicyArn });
        }
        const inline = await this.iam.send(new ListUserPoliciesCommand({ UserName: name }));
        for (const policyName of inline.PolicyNames ?? []) {
          const doc = await this.iam.send(
            new GetUserPolicyCommand({ UserName: name, PolicyName: policyName }),
          );
          if (doc.PolicyDocument) {
            inlinePolicies.push({
              name: policyName,
              document: JSON.parse(decodeURIComponent(doc.PolicyDocument)) as Record<
                string,
                unknown
              >,
            });
          }
        }
      } else {
        const attached = await this.iam.send(
          new ListAttachedGroupPoliciesCommand({ GroupName: name }),
        );
        for (const p of attached.AttachedPolicies ?? []) {
          if (p.PolicyName && p.PolicyArn)
            attachedPolicies.push({ name: p.PolicyName, arn: p.PolicyArn });
        }
        const inline = await this.iam.send(new ListGroupPoliciesCommand({ GroupName: name }));
        for (const policyName of inline.PolicyNames ?? []) {
          const doc = await this.iam.send(
            new GetGroupPolicyCommand({ GroupName: name, PolicyName: policyName }),
          );
          if (doc.PolicyDocument) {
            inlinePolicies.push({
              name: policyName,
              document: JSON.parse(decodeURIComponent(doc.PolicyDocument)) as Record<
                string,
                unknown
              >,
            });
          }
        }
      }

      return { attachedPolicies, inlinePolicies };
    } catch (error) {
      throw classifyAwsError(error, `Inspect ${kind} ${name} policies`);
    }
  }
}
