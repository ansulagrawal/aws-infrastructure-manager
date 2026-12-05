import ora from 'ora';
import type { AppContext } from '../../cli/app.js';
import { showKeyValue, showSuccess, showTable } from '../../cli/display.js';
import { promptSelect, promptText } from '../../cli/prompts.js';
import { formatDate } from '../../utils/format.js';
import { CloudFrontManager } from './cloudfront-manager.js';

export async function runCloudFrontWizard(ctx: AppContext): Promise<void> {
  const cfMgr = new CloudFrontManager(ctx.clients.cloudFront());

  while (true) {
    const action = await promptSelect({
      message: 'Amazon CloudFront CDN Management:',
      options: [
        { value: 'list', label: 'Discover & List CloudFront Distributions' },
        { value: 'inspect', label: 'Inspect Distribution Origins, Aliases & SSL' },
        { value: 'invalidate', label: 'Invalidate CloudFront Cache (e.g. /*)' },
        { value: 'invalidations', label: 'View Recent Cache Invalidations' },
        { value: 'back', label: 'Back' },
      ],
    });

    if (action === 'back') return;

    if (action === 'list') {
      const spinner = ora('Fetching CloudFront distributions...').start();
      const dists = await cfMgr.listDistributions();
      spinner.stop();
      showTable(
        'CloudFront Distributions',
        ['ID', 'Domain Name', 'Aliases (CNAMEs)', 'Status', 'Enabled'],
        dists.map((d) => [
          d.Id,
          d.DomainName,
          (d.Aliases?.Items ?? []).join(', ') || '-',
          d.Status,
          d.Enabled ? 'Yes' : 'No',
        ]),
      );
      continue;
    }

    if (action === 'inspect') {
      const id = await selectDistribution(cfMgr);
      const dist = await cfMgr.inspectDistribution(id);
      const cfg = dist.DistributionConfig;
      showKeyValue(`CloudFront Distribution: ${id}`, [
        ['Domain Name', dist.DomainName],
        ['Status', dist.Status],
        ['Enabled', cfg?.Enabled],
        ['Aliases', (cfg?.Aliases?.Items ?? []).join(', ') || 'None'],
        ['Origins', (cfg?.Origins?.Items ?? []).map((o) => `${o.Id} (${o.DomainName})`).join(', ')],
        ['ACM Cert ARN', cfg?.ViewerCertificate?.ACMCertificateArn ?? 'CloudFront Default'],
        ['Price Class', cfg?.PriceClass],
      ]);
      continue;
    }

    if (action === 'invalidate') {
      const id = await selectDistribution(cfMgr);
      const pathsRaw = await promptText({
        message: 'Paths to invalidate (comma-separated):',
        defaultValue: '/*',
      });
      const paths = pathsRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await ctx.executor.execute({
        operation: 'CreateCloudFrontInvalidation',
        resourceType: 'cloudfront',
        resourceId: id,
        changesSummary: { paths },
        fn: () => cfMgr.createInvalidation(id, paths),
      });
      showSuccess(`Invalidation ${res.invalidationId} submitted (${res.status})`);
      continue;
    }

    if (action === 'invalidations') {
      const id = await selectDistribution(cfMgr);
      const invs = await cfMgr.listInvalidations(id);
      showTable(
        `Recent Invalidations (${id})`,
        ['Invalidation ID', 'Status', 'Created'],
        invs.map((i) => [i.Id, i.Status, formatDate(i.CreateTime)]),
      );
    }
  }
}

async function selectDistribution(cfMgr: CloudFrontManager): Promise<string> {
  const dists = await cfMgr.listDistributions();
  if (dists.length === 0) {
    return promptText({ message: 'Enter CloudFront Distribution ID:' });
  }
  return promptSelect({
    message: 'Select CloudFront Distribution:',
    options: dists.map((d) => ({
      value: d.Id ?? '',
      label: `${d.Id} — ${(d.Aliases?.Items ?? []).join(', ') || d.DomainName}`,
      hint: d.Status,
    })),
  });
}
