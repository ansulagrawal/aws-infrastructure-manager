import chalk from 'chalk';
import ora from 'ora';
import type { AppContext } from '../../cli/app.js';
import { showInfo, showSuccess, showTable } from '../../cli/display.js';
import { promptConfirm, promptSelect, promptText } from '../../cli/prompts.js';
import { formatBytes, formatDate } from '../../utils/format.js';
import { CloudWatchLogsManager } from './logs-manager.js';

export async function runCloudWatchLogsWizard(ctx: AppContext): Promise<void> {
  const logsMgr = new CloudWatchLogsManager(ctx.clients.cloudWatchLogs());

  while (true) {
    const action = await promptSelect({
      message: 'CloudWatch Logs & Debugging:',
      options: [
        { value: 'list', label: 'Discover & List Log Groups' },
        { value: 'query', label: 'Search / Filter Recent Log Events' },
        { value: 'tail', label: 'Follow / Poll Live Log Events (30s stream)' },
        { value: 'retention', label: 'Set Log Retention Policy (Cost Control)' },
        { value: 'delete', label: 'Delete Log Group (DESTRUCTIVE)' },
        { value: 'back', label: 'Back' },
      ],
    });

    if (action === 'back') return;

    if (action === 'list') {
      const prefix = await promptText({
        message: 'Filter prefix (e.g. /ecs/ or /aws/lambda/, optional):',
        defaultValue: '',
      });
      const spinner = ora('Fetching CloudWatch Log Groups...').start();
      const groups = await logsMgr.listLogGroups(prefix);
      spinner.stop();
      showTable(
        'CloudWatch Log Groups',
        ['Log Group', 'Retention (Days)', 'Stored Bytes', 'Created'],
        groups.map((g) => [
          g.logGroupName,
          g.retentionInDays ?? 'Never Expire',
          formatBytes(g.storedBytes ?? 0),
          formatDate(g.creationTime),
        ]),
      );
      continue;
    }

    if (action === 'query') {
      const logGroupName = await selectLogGroup(logsMgr);
      const minutesBack = Number(
        await promptText({ message: 'Look back how many minutes?', defaultValue: '60' }),
      );
      const filterPattern = await promptText({
        message: 'Filter pattern (e.g. ERROR, "timeout", optional):',
        defaultValue: '',
      });
      const spinner = ora(`Querying ${logGroupName}...`).start();
      const events = await logsMgr.queryLogs({
        logGroupName,
        minutesBack,
        filterPattern,
        limit: 100,
      });
      spinner.stop();
      if (events.length === 0) {
        showInfo('No matching log events found.');
        continue;
      }
      for (const ev of events) {
        const ts = ev.timestamp ? new Date(ev.timestamp).toISOString() : '';
        console.log(
          `${chalk.dim(ts)} ${chalk.cyan(ev.logStreamName ?? '')} ${ev.message?.trimEnd()}`,
        );
      }
      console.log('');
      continue;
    }

    if (action === 'tail') {
      const logGroupName = await selectLogGroup(logsMgr);
      const filterPattern = await promptText({
        message: 'Optional filter pattern:',
        defaultValue: '',
      });
      showInfo(`Polling ${logGroupName} every 3s for 30s...`);
      const seen = new Set<string>();
      for (let i = 0; i < 10; i++) {
        const events = await logsMgr.queryLogs({
          logGroupName,
          minutesBack: 5,
          filterPattern,
          limit: 50,
        });
        for (const ev of events) {
          if (ev.eventId && !seen.has(ev.eventId)) {
            seen.add(ev.eventId);
            const ts = ev.timestamp ? new Date(ev.timestamp).toISOString().slice(11, 23) : '';
            console.log(`${chalk.dim(ts)} ${ev.message?.trimEnd()}`);
          }
        }
        if (i < 9) await new Promise((r) => setTimeout(r, 3000));
      }
      console.log('');
      continue;
    }

    if (action === 'retention') {
      const logGroupName = await selectLogGroup(logsMgr);
      const days = Number(
        await promptSelect({
          message: 'Select log retention days:',
          options: [
            { value: '7', label: '7 days' },
            { value: '14', label: '14 days' },
            { value: '30', label: '30 days (Recommended)' },
            { value: '90', label: '90 days' },
            { value: '365', label: '365 days' },
          ],
          initialValue: '30',
        }),
      );
      await ctx.executor.execute({
        operation: 'SetCloudWatchLogRetention',
        resourceType: 'cloudwatch-logs',
        resourceId: logGroupName,
        fn: () => logsMgr.setRetention(logGroupName, days),
      });
      showSuccess(`Retention set to ${days} days for ${logGroupName}`);
      continue;
    }

    if (action === 'delete') {
      const logGroupName = await selectLogGroup(logsMgr);
      await ctx.safety.confirmDestructive({
        actionLabel: 'Delete CloudWatch Log Group',
        resourceType: 'cloudwatch-logs',
        resourceId: logGroupName,
        consequences: [
          `Permanently deletes log group ${logGroupName} and all historical log events.`,
        ],
      });
      await ctx.executor.execute({
        operation: 'DeleteCloudWatchLogGroup',
        resourceType: 'cloudwatch-logs',
        resourceId: logGroupName,
        fn: () => logsMgr.deleteLogGroup(logGroupName),
      });
      showSuccess(`Deleted log group ${logGroupName}`);
    }
  }
}

async function selectLogGroup(logsMgr: CloudWatchLogsManager): Promise<string> {
  const groups = await logsMgr.listLogGroups();
  if (groups.length === 0) {
    return promptText({ message: 'Enter Log Group name:' });
  }
  return promptSelect({
    message: 'Select CloudWatch Log Group:',
    options: groups.map((g) => ({
      value: g.logGroupName ?? '',
      label: g.logGroupName ?? '',
      hint: `${g.retentionInDays ?? 'never'}d | ${formatBytes(g.storedBytes ?? 0)}`,
    })),
  });
}
