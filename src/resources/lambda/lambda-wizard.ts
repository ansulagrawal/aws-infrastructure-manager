import * as p from '@clack/prompts';
import ora from 'ora';
import type { AppContext } from '../../cli/app.js';
import { showKeyValue, showSuccess, showTable, showWarning } from '../../cli/display.js';
import { promptConfirm, promptSelect, promptText } from '../../cli/prompts.js';
import { redactSensitiveData } from '../../utils/validation.js';
import { CloudWatchLogsManager } from '../cloudwatch/logs-manager.js';
import { LambdaManager } from './lambda-manager.js';

export async function runLambdaWizard(ctx: AppContext): Promise<void> {
  const lambdaMgr = new LambdaManager(ctx.clients.lambda());
  const logsMgr = new CloudWatchLogsManager(ctx.clients.cloudWatchLogs());

  while (true) {
    const action = await promptSelect({
      message: 'AWS Lambda Management:',
      options: [
        { value: 'list', label: 'Discover & List Lambda Functions' },
        { value: 'inspect', label: 'Inspect Function Config, Env Keys & URL' },
        { value: 'update', label: 'Update Memory, Timeout or Environment Variable' },
        { value: 'invoke', label: 'Invoke Function with Test JSON Payload' },
        { value: 'logs', label: 'View Recent Function CloudWatch Logs' },
        { value: 'url', label: 'Create Function URL (AWS_IAM or Public)' },
        { value: 'delete', label: 'Delete Lambda Function (DESTRUCTIVE)' },
        { value: 'back', label: 'Back' },
      ],
    });

    if (action === 'back') return;

    if (action === 'list') {
      const spinner = ora('Discovering Lambda functions...').start();
      const fns = await lambdaMgr.listFunctions();
      spinner.stop();
      showTable(
        'AWS Lambda Functions',
        ['Name', 'Runtime', 'Memory (MB)', 'Timeout (s)', 'Last Modified'],
        fns.map((f) => [f.FunctionName, f.Runtime, f.MemorySize, f.Timeout, f.LastModified]),
      );
      continue;
    }

    if (action === 'inspect') {
      const fnName = await selectFunction(lambdaMgr);
      const info = await lambdaMgr.inspectFunction(fnName);
      const cfg = info.config;
      const redactedEnv = redactSensitiveData(cfg.Environment?.Variables ?? {});
      showKeyValue(`Lambda: ${fnName}`, [
        ['ARN', cfg.FunctionArn],
        ['Runtime / Arch', `${cfg.Runtime} (${(cfg.Architectures ?? ['x86_64']).join(', ')})`],
        ['Memory / Timeout', `${cfg.MemorySize} MB / ${cfg.Timeout}s`],
        ['Role', cfg.Role],
        ['VPC ID', cfg.VpcConfig?.VpcId || 'None (AWS-managed)'],
        ['Function URL', info.functionUrl ?? 'None'],
        ['Env Keys', Object.keys(redactedEnv).join(', ') || 'None'],
      ]);
      continue;
    }

    if (action === 'update') {
      const fnName = await selectFunction(lambdaMgr);
      const info = await lambdaMgr.inspectFunction(fnName);
      const memorySize = Number(
        await promptText({
          message: 'Memory (MB, 128-10240):',
          defaultValue: String(info.config.MemorySize ?? 128),
        }),
      );
      const timeoutSeconds = Number(
        await promptText({
          message: 'Timeout (seconds, 1-900):',
          defaultValue: String(info.config.Timeout ?? 3),
        }),
      );
      const addEnv = await promptConfirm(
        'Add/update an environment variable (merged safely)?',
        false,
      );
      let envVars: Record<string, string> | undefined;
      if (addEnv) {
        const k = await promptText({ message: 'Env variable key:' });
        const v = await promptText({ message: 'Env variable value:' });
        envVars = { [k]: v };
      }

      await ctx.executor.execute({
        operation: 'UpdateLambdaConfiguration',
        resourceType: 'lambda',
        resourceId: fnName,
        fn: () =>
          lambdaMgr.updateConfiguration({
            functionName: fnName,
            memorySize,
            timeoutSeconds,
            environmentVariables: envVars,
            mergeEnvironment: true,
          }),
      });
      showSuccess(`Updated Lambda ${fnName}`);
      continue;
    }

    if (action === 'invoke') {
      const fnName = await selectFunction(lambdaMgr);
      const payload = await promptText({ message: 'JSON test payload:', defaultValue: '{}' });
      const res = await ctx.executor.execute({
        operation: 'InvokeLambdaTest',
        resourceType: 'lambda',
        resourceId: fnName,
        fn: () => lambdaMgr.invokeTest(fnName, payload),
      });
      p.note(
        [
          `Status Code: ${res.statusCode}${res.functionError ? ` (ERROR: ${res.functionError})` : ''}`,
          '',
          'Response Payload:',
          res.payload || '(empty)',
          ...(res.logTail ? ['', 'Execution Log Tail:', res.logTail] : []),
        ].join('\n'),
        `Lambda Invoke Result: ${fnName}`,
      );
      continue;
    }

    if (action === 'logs') {
      const fnName = await selectFunction(lambdaMgr);
      const events = await logsMgr.queryLogs({
        logGroupName: `/aws/lambda/${fnName}`,
        minutesBack: 60,
        limit: 50,
      });
      p.note(
        events
          .map(
            (e) =>
              `${new Date(e.timestamp ?? 0).toISOString().slice(11, 23)} ${e.message?.trimEnd()}`,
          )
          .join('\n') || '(no recent logs in last 60 minutes)',
        `Logs: /aws/lambda/${fnName}`,
      );
      continue;
    }

    if (action === 'url') {
      const fnName = await selectFunction(lambdaMgr);
      const authType = await promptSelect<'AWS_IAM' | 'NONE'>({
        message: 'Function URL auth type:',
        options: [
          { value: 'AWS_IAM', label: 'AWS_IAM (Authenticated — Recommended)' },
          { value: 'NONE', label: 'NONE (Public HTTPS endpoint)' },
        ],
      });
      if (authType === 'NONE') {
        showWarning('AuthType=NONE exposes the Lambda URL publicly on the internet.');
      }
      const url = await ctx.executor.execute({
        operation: 'CreateLambdaFunctionUrl',
        resourceType: 'lambda',
        resourceId: fnName,
        fn: () => lambdaMgr.createFunctionUrl(fnName, authType),
      });
      showSuccess(`Function URL: ${url}`);
      continue;
    }

    if (action === 'delete') {
      const fnName = await selectFunction(lambdaMgr);
      await ctx.safety.confirmDestructive({
        actionLabel: 'Delete Lambda Function',
        resourceType: 'lambda',
        resourceId: fnName,
        consequences: [
          `Permanently deletes Lambda function ${fnName} and its event source mappings.`,
        ],
      });
      await ctx.executor.execute({
        operation: 'DeleteLambdaFunction',
        resourceType: 'lambda',
        resourceId: fnName,
        fn: () => lambdaMgr.deleteFunction(fnName),
      });
      showSuccess(`Deleted Lambda function ${fnName}`);
    }
  }
}

async function selectFunction(lambdaMgr: LambdaManager): Promise<string> {
  const fns = await lambdaMgr.listFunctions();
  if (fns.length === 0) {
    return promptText({ message: 'Enter Lambda function name:' });
  }
  return promptSelect({
    message: 'Select Lambda Function:',
    options: fns.map((f) => ({
      value: f.FunctionName ?? '',
      label: `${f.FunctionName} (${f.Runtime})`,
      hint: `${f.MemorySize}MB | ${f.Timeout}s`,
    })),
  });
}
