import * as p from '@clack/prompts';
import type { AppContext } from '../../cli/app.js';
import { showSuccess, showTable, showWarning } from '../../cli/display.js';
import { promptConfirm, promptPassword, promptSelect, promptText } from '../../cli/prompts.js';
import { formatDate } from '../../utils/format.js';
import { SecretsAndSsmManager } from './secrets-ssm-manager.js';

export async function runSecretsAndSsmWizard(ctx: AppContext): Promise<void> {
  const mgr = new SecretsAndSsmManager(ctx.clients.secretsManager(), ctx.clients.ssm());

  while (true) {
    const action = await promptSelect({
      message: 'Secrets Manager & SSM Parameter Store:',
      options: [
        { value: 'list-secrets', label: 'List Secrets Manager Secrets (Metadata Only)' },
        { value: 'create-secret', label: 'Create Secrets Manager Secret' },
        { value: 'update-secret', label: 'Update Secrets Manager Secret Value' },
        { value: 'reveal-secret', label: 'Reveal Secret Value (Explicit Opt-In, Never Logged)' },
        { value: 'delete-secret', label: 'Schedule Secret Deletion (7-30 Day Recovery)' },
        { value: 'list-params', label: 'List SSM Parameters' },
        { value: 'put-param', label: 'Create / Update SSM Parameter (SecureString / String)' },
        { value: 'reveal-param', label: 'Read SSM Parameter Value' },
        { value: 'delete-param', label: 'Delete SSM Parameter' },
        { value: 'back', label: 'Back' },
      ],
    });

    if (action === 'back') return;

    if (action === 'list-secrets') {
      const secrets = await mgr.listSecrets();
      showTable(
        'AWS Secrets Manager Secrets',
        ['Name', 'ARN', 'Last Changed', 'Rotation'],
        secrets.map((s) => [
          s.Name,
          s.ARN,
          formatDate(s.LastChangedDate),
          s.RotationEnabled ? 'Enabled' : 'Off',
        ]),
      );
      continue;
    }

    if (action === 'create-secret') {
      const name = await promptText({ message: 'Secret name (e.g. production/app/api-key):' });
      const description = await promptText({
        message: 'Description (optional):',
        defaultValue: '',
      });
      const value = await promptPassword({
        message: 'Secret value (JSON or string — masked & never logged):',
      });
      const created = await ctx.executor.execute({
        operation: 'CreateSecret',
        resourceType: 'secrets-manager',
        resourceId: name,
        fn: () =>
          mgr.createSecret({ name, description: description || undefined, secretString: value }),
      });
      showSuccess(`Secret created: ${created.arn}`);
      continue;
    }

    if (action === 'update-secret') {
      const secrets = await mgr.listSecrets();
      const secretId =
        secrets.length > 0
          ? await promptSelect({
              message: 'Select secret:',
              options: secrets.map((s) => ({ value: s.Name ?? '', label: s.Name ?? '' })),
            })
          : await promptText({ message: 'Secret name or ARN:' });
      const value = await promptPassword({ message: 'New secret value (masked & never logged):' });
      await ctx.executor.execute({
        operation: 'UpdateSecretValue',
        resourceType: 'secrets-manager',
        resourceId: secretId,
        fn: () => mgr.updateSecretValue(secretId, value),
      });
      showSuccess(`Updated secret ${secretId}`);
      continue;
    }

    if (action === 'reveal-secret') {
      showWarning('Secret value will be printed to your terminal only and never logged or saved.');
      if (!(await promptConfirm('Reveal a secret value now?', false))) continue;
      const secrets = await mgr.listSecrets();
      const secretId =
        secrets.length > 0
          ? await promptSelect({
              message: 'Select secret:',
              options: secrets.map((s) => ({ value: s.Name ?? '', label: s.Name ?? '' })),
            })
          : await promptText({ message: 'Secret name or ARN:' });
      const val = await mgr.getSecretValue(secretId);
      p.note(val, `Secret Value (${secretId})`);
      continue;
    }

    if (action === 'delete-secret') {
      const secretId = await promptText({ message: 'Secret name or ARN to schedule deletion:' });
      await ctx.safety.confirmDestructive({
        actionLabel: 'Schedule Secret Deletion',
        resourceType: 'secrets-manager',
        resourceId: secretId,
        consequences: [
          'Schedules secret deletion with a 7-day recovery window. Dependent ECS tasks may fail.',
        ],
      });
      await ctx.executor.execute({
        operation: 'DeleteSecret',
        resourceType: 'secrets-manager',
        resourceId: secretId,
        fn: () => mgr.deleteSecret(secretId, 7),
      });
      showSuccess(`Scheduled deletion of ${secretId} (7-day recovery window).`);
      continue;
    }

    if (action === 'list-params') {
      const prefix = await promptText({
        message: 'Path prefix (e.g. /production/, optional):',
        defaultValue: '',
      });
      const params = await mgr.listParameters(prefix || undefined);
      showTable(
        'SSM Parameter Store',
        ['Name', 'Type', 'Version', 'Last Modified'],
        params.map((pm) => [pm.Name, pm.Type, pm.Version, formatDate(pm.LastModifiedDate)]),
      );
      continue;
    }

    if (action === 'put-param') {
      const name = await promptText({ message: 'Parameter name (e.g. /production/app/PORT):' });
      const type = await promptSelect<'SecureString' | 'String' | 'StringList'>({
        message: 'Parameter type:',
        options: [
          {
            value: 'SecureString',
            label: 'SecureString (KMS Encrypted — recommended for sensitive configs)',
          },
          { value: 'String', label: 'String' },
          { value: 'StringList', label: 'StringList' },
        ],
      });
      const value =
        type === 'SecureString'
          ? await promptPassword({ message: 'Parameter value (masked):' })
          : await promptText({ message: 'Parameter value:' });
      const version = await ctx.executor.execute({
        operation: 'PutSsmParameter',
        resourceType: 'ssm-parameter',
        resourceId: name,
        fn: () => mgr.putParameter({ name, value, type }),
      });
      showSuccess(`Parameter ${name} saved (version ${version})`);
      continue;
    }

    if (action === 'reveal-param') {
      const name = await promptText({ message: 'SSM Parameter name:' });
      const decrypt = await promptConfirm('Decrypt SecureString if encrypted?', false);
      const res = await mgr.getParameterValue(name, decrypt);
      p.note(`Type: ${res.type}\nValue: ${res.value}`, `SSM Parameter: ${name}`);
      continue;
    }

    if (action === 'delete-param') {
      const name = await promptText({ message: 'SSM Parameter name to delete:' });
      await ctx.safety.confirmDestructive({
        actionLabel: 'Delete SSM Parameter',
        resourceType: 'ssm-parameter',
        resourceId: name,
        consequences: [`Permanently deletes SSM parameter ${name}.`],
      });
      await ctx.executor.execute({
        operation: 'DeleteSsmParameter',
        resourceType: 'ssm-parameter',
        resourceId: name,
        fn: () => mgr.deleteParameter(name),
      });
      showSuccess(`Deleted parameter ${name}`);
    }
  }
}
