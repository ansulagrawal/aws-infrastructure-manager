import * as p from '@clack/prompts';
import ora from 'ora';
import type { AppContext } from '../../cli/app.js';
import { showInfo, showKeyValue, showSuccess, showTable } from '../../cli/display.js';
import { promptConfirm, promptMultiSelect, promptSelect, promptText } from '../../cli/prompts.js';
import { IamDiscovery } from '../../permissions/iam-discovery.js';
import { APPROVED_EC2_MANAGED_POLICIES } from '../../permissions/permission-presets.js';
import { generateS3PolicyDocument } from '../../permissions/policy-generator.js';
import { formatDate } from '../../utils/format.js';
import { IamManager } from './iam-manager.js';

export async function runIamWizard(ctx: AppContext): Promise<void> {
  const discovery = new IamDiscovery(ctx.clients.iam());
  const iamMgr = new IamManager(ctx.clients.iam());

  while (true) {
    const action = await promptSelect({
      message: 'IAM Roles & Permissions Management:',
      options: [
        { value: 'list-principals', label: 'Discover IAM Roles, Users & Groups' },
        { value: 'inspect', label: 'Inspect Principal Policies' },
        { value: 'create-ec2-role', label: 'Create Least-Privilege EC2 Service Role' },
        { value: 'grant-s3', label: 'Grant S3 Access to Role / User / Group' },
        { value: 'back', label: 'Back' },
      ],
    });

    if (action === 'back') return;

    if (action === 'list-principals') {
      const spinner = ora('Discovering IAM principals...').start();
      const principals = await discovery.listAllPrincipals();
      spinner.stop();
      showTable(
        'IAM Principals',
        ['Kind', 'Name', 'ARN', 'Created'],
        principals.map((pr) => [pr.kind, pr.name, pr.arn, formatDate(pr.createDate)]),
      );
      continue;
    }

    if (action === 'inspect') {
      const principals = await discovery.listAllPrincipals();
      if (principals.length === 0) {
        showInfo('No IAM principals found.');
        continue;
      }
      const chosen = await promptSelect({
        message: 'Select principal to inspect:',
        options: principals.map((pr) => ({
          value: `${pr.kind}:${pr.name}`,
          label: `[${pr.kind.toUpperCase()}] ${pr.name}`,
        })),
      });
      const [kind, name] = chosen.split(':') as ['role' | 'user' | 'group', string];
      const details = await discovery.inspectPrincipalPolicies(kind, name);

      showKeyValue(`Policies for ${kind} ${name}`, [
        [
          'Attached Managed Policies',
          details.attachedPolicies.map((a) => a.name).join(', ') || 'None',
        ],
        ['Inline Policies', details.inlinePolicies.map((i) => i.name).join(', ') || 'None'],
      ]);
      for (const inline of details.inlinePolicies) {
        p.note(JSON.stringify(inline.document, null, 2), `Inline Policy: ${inline.name}`);
      }
      continue;
    }

    if (action === 'create-ec2-role') {
      const roleName = await promptText({
        message: 'New EC2 IAM Role name:',
        validate: (v) => (v.trim().length > 0 ? undefined : 'Role name required'),
      });
      const policies = await promptMultiSelect({
        message: 'Select approved least-privilege managed policies (AdministratorAccess excluded):',
        options: APPROVED_EC2_MANAGED_POLICIES.map((mp) => ({
          value: mp.arn,
          label: mp.name,
          hint: mp.description,
        })),
        initialValues: [APPROVED_EC2_MANAGED_POLICIES[0]!.arn],
      });
      const confirm = await promptConfirm(
        `Create IAM role & instance profile "${roleName}"?`,
        true,
      );
      if (!confirm) continue;

      const created = await ctx.executor.execute({
        operation: 'CreateEc2IamRole',
        resourceType: 'iam-role',
        resourceId: roleName,
        fn: () =>
          iamMgr.createServiceRole({
            roleName,
            servicePrincipal: 'ec2.amazonaws.com',
            description: 'Least-privilege EC2 role created by aws-infrastructure-manager',
            managedPolicyArns: policies,
            createInstanceProfile: true,
          }),
      });
      showSuccess(`Created role ${created.roleArn}`);
      continue;
    }

    if (action === 'grant-s3') {
      const principals = await discovery.listAllPrincipals();
      if (principals.length === 0) {
        showInfo('No IAM principals found.');
        continue;
      }
      const chosen = await promptSelect({
        message: 'Select IAM principal:',
        options: principals.map((pr) => ({
          value: `${pr.kind}:${pr.name}`,
          label: `[${pr.kind.toUpperCase()}] ${pr.name}`,
        })),
      });
      const [kind, name] = chosen.split(':') as ['role' | 'user' | 'group', string];
      const bucketName = await promptText({ message: 'Target S3 bucket name:' });
      const preset = await promptSelect<'read-only' | 'read-write' | 'full-object-access'>({
        message: 'Permission preset:',
        options: [
          { value: 'read-only', label: 'Read Only' },
          { value: 'read-write', label: 'Read and Write' },
          { value: 'full-object-access', label: 'Full Object Access' },
        ],
      });

      const doc = generateS3PolicyDocument({
        bucketName,
        preset,
        policyKind: 'identity-based',
        principalType: kind,
        statementIdSuffix: `${bucketName}${name}`,
      });
      p.note(JSON.stringify(doc, null, 2), 'Identity Policy Preview');
      const ok = await promptConfirm(`Apply identity-based S3 policy to ${kind} ${name}?`, false);
      if (!ok) continue;

      const res = await ctx.executor.execute({
        operation: 'GrantS3IdentityPolicy',
        resourceType: `iam-${kind}`,
        resourceId: name,
        fn: () =>
          iamMgr.mergeAndPutInlinePolicy({
            principalKind: kind,
            principalName: name,
            policyName: `AwsInfraMgr_S3_${bucketName}`,
            incomingPolicy: doc,
          }),
      });
      showSuccess(
        `Merged inline policy (${res.preservedStatementsCount} unrelated statement(s) preserved).`,
      );
    }
  }
}
