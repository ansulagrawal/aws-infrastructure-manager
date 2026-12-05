import * as p from '@clack/prompts';
import ora from 'ora';
import type { AppContext } from '../../cli/app.js';
import { showInfo, showKeyValue, showSuccess, showTable, showWarning } from '../../cli/display.js';
import { promptConfirm, promptSelect, promptText } from '../../cli/prompts.js';
import { formatDate } from '../../utils/format.js';
import { domainNameSchema } from '../../utils/validation.js';
import { AcmManager } from '../acm/acm-manager.js';
import { AlbManager } from '../alb/alb-manager.js';
import { isZoneAuthoritativeForDomain, Route53Manager } from './route53-manager.js';

export async function runDomainAndSslWizard(ctx: AppContext): Promise<void> {
  const region = ctx.session.requireActive().region;
  const acmMgr = new AcmManager(ctx.clients.acm(), region);
  const r53Mgr = new Route53Manager(ctx.clients.route53());
  const albMgr = new AlbManager(ctx.clients.elbv2());

  while (true) {
    const action = await promptSelect({
      message: `Domains (Route 53) & SSL (ACM in ${region}):`,
      options: [
        { value: 'map-domain', label: 'Map Domain / Subdomain to ALB (with optional ACM SSL)' },
        { value: 'list-zones', label: 'Discover Route 53 Hosted Zones & Records' },
        { value: 'create-zone', label: 'Create Route 53 Hosted Zone' },
        { value: 'list-certs', label: 'Discover & Inspect ACM Certificates' },
        { value: 'request-cert', label: 'Request New ACM SSL Certificate (DNS Validation)' },
        { value: 'back', label: 'Back' },
      ],
    });

    if (action === 'back') return;

    if (action === 'list-zones') {
      const zones = await r53Mgr.listHostedZones();
      showTable(
        'Route 53 Hosted Zones',
        ['Zone ID', 'Name', 'Private', 'Record Count'],
        zones.map((z) => [
          z.Id?.replace('/hostedzone/', ''),
          z.Name,
          z.Config?.PrivateZone ? 'Yes' : 'No',
          z.ResourceRecordSetCount,
        ]),
      );
      if (
        zones.length > 0 &&
        (await promptConfirm('Inspect DNS records in one of these zones?', false))
      ) {
        const zoneId = await promptSelect({
          message: 'Select Hosted Zone:',
          options: zones.map((z) => ({
            value: z.Id ?? '',
            label: `${z.Name} (${z.Id?.replace('/hostedzone/', '')})`,
          })),
        });
        const recs = await r53Mgr.listRecords(zoneId);
        showTable(
          `DNS Records in ${zoneId}`,
          ['Name', 'Type', 'TTL', 'Target / Values'],
          recs.map((r) => [
            r.Name,
            r.Type,
            r.TTL ?? 'Alias',
            r.AliasTarget?.DNSName ?? r.ResourceRecords?.map((rr) => rr.Value).join(', ') ?? '-',
          ]),
        );
      }
      continue;
    }

    if (action === 'create-zone') {
      const domain = await promptText({
        message: 'Root domain name (e.g. example.com):',
        validate: (v) => {
          const r = domainNameSchema.safeParse(v.trim());
          return r.success ? undefined : r.error.issues[0]?.message;
        },
      });
      const zone = await ctx.executor.execute({
        operation: 'CreateHostedZone',
        resourceType: 'route53-zone',
        resourceId: domain,
        fn: () => r53Mgr.createHostedZone(domain, 'Created by aws-infrastructure-manager'),
      });
      showSuccess(
        `Created Hosted Zone ${zone.Id}. Update your registrar NS records to delegate DNS to Route 53.`,
      );
      continue;
    }

    if (action === 'list-certs') {
      const certs = await acmMgr.listCertificates();
      showTable(
        `ACM Certificates (${region})`,
        ['Domain', 'Status', 'Type', 'ARN'],
        certs.map((c) => [c.DomainName, c.Status, c.Type, c.CertificateArn]),
      );
      if (certs.length > 0 && (await promptConfirm('Inspect a certificate in detail?', false))) {
        const certArn = await promptSelect({
          message: 'Select certificate:',
          options: certs.map((c) => ({
            value: c.CertificateArn ?? '',
            label: `${c.DomainName} (${c.Status})`,
          })),
        });
        const detail = await acmMgr.describeCertificate(certArn);
        showKeyValue(`ACM Certificate: ${detail.DomainName}`, [
          ['Status', detail.Status],
          ['SANs', (detail.SubjectAlternativeNames ?? []).join(', ')],
          ['Not After (Expiry)', formatDate(detail.NotAfter)],
          ['In Use By', (detail.InUseBy ?? []).join(', ') || 'None'],
        ]);
      }
      continue;
    }

    if (action === 'request-cert') {
      await requestCertificateFlow(ctx, acmMgr, r53Mgr);
      continue;
    }

    if (action === 'map-domain') {
      await mapDomainToAlbFlow(ctx, r53Mgr, albMgr);
    }
  }
}

async function requestCertificateFlow(
  ctx: AppContext,
  acmMgr: AcmManager,
  r53Mgr: Route53Manager,
): Promise<string> {
  const domainName = await promptText({
    message: 'Primary domain name (e.g. api.example.com or *.example.com):',
    validate: (v) => {
      const r = domainNameSchema.safeParse(v.trim());
      return r.success ? undefined : r.error.issues[0]?.message;
    },
  });
  const sansRaw = await promptText({
    message: 'Additional Subject Alternative Names (comma-separated, optional):',
    defaultValue: '',
  });
  const sans = sansRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const req = await ctx.executor.execute({
    operation: 'RequestAcmCertificate',
    resourceType: 'acm-certificate',
    resourceId: domainName,
    fn: () => acmMgr.requestCertificate({ domainName, subjectAlternativeNames: sans }),
  });

  showTable(
    'ACM DNS Validation CNAME Records',
    ['Domain', 'Record Name', 'Type', 'Record Value'],
    req.validationRecords.map((r) => [r.domainName, r.recordName, r.recordType, r.recordValue]),
  );

  const zones = await r53Mgr.listHostedZones();
  const matchingZone = zones.find(
    (z) => z.Name && isZoneAuthoritativeForDomain(z.Name, domainName),
  );

  if (matchingZone?.Id && matchingZone.Name) {
    const autoCreate = await promptConfirm(
      `Found authoritative Route 53 Hosted Zone "${matchingZone.Name}". Create DNS validation CNAME records automatically?`,
      true,
    );
    if (autoCreate) {
      for (const rec of req.validationRecords) {
        await r53Mgr.upsertStandardRecord({
          hostedZoneId: matchingZone.Id,
          hostedZoneName: matchingZone.Name,
          recordName: rec.recordName,
          recordType: 'CNAME',
          values: [rec.recordValue],
        });
      }
      showSuccess('Route 53 DNS validation records created.');
    }
  } else {
    showWarning(
      `No authoritative Route 53 hosted zone found for ${domainName}. If using Cloudflare, Namecheap, or another DNS provider, add the CNAME record(s) shown above at your DNS provider.`,
    );
  }

  if (await promptConfirm('Wait and poll until ACM issues the certificate?', true)) {
    const spinner = ora('Polling ACM for ISSUED status...').start();
    await acmMgr.waitForCertificateIssued(req.certificateArn, {
      onProgress: (s) => {
        spinner.text = s;
      },
    });
    spinner.succeed(`ACM certificate ISSUED: ${req.certificateArn}`);
  }

  return req.certificateArn;
}

async function mapDomainToAlbFlow(
  ctx: AppContext,
  r53Mgr: Route53Manager,
  albMgr: AlbManager,
): Promise<void> {
  const domain = await promptText({
    message: 'Domain or subdomain to map (e.g. api.example.com):',
    validate: (v) => {
      const r = domainNameSchema.safeParse(v.trim());
      return r.success ? undefined : r.error.issues[0]?.message;
    },
  });

  const lbs = await albMgr.listLoadBalancers();
  if (lbs.length === 0) {
    showWarning('No ALBs found in the active region. Create an ALB first.');
    return;
  }

  const albArn = await promptSelect({
    message: 'Select target Application Load Balancer:',
    options: lbs.map((lb) => ({
      value: lb.LoadBalancerArn ?? '',
      label: `${lb.LoadBalancerName} (${lb.DNSName})`,
    })),
  });
  const alb = lbs.find((lb) => lb.LoadBalancerArn === albArn)!;

  const zones = await r53Mgr.listHostedZones();
  const authoritativeZones = zones.filter(
    (z) => z.Name && isZoneAuthoritativeForDomain(z.Name, domain),
  );

  if (authoritativeZones.length === 0) {
    p.note(
      [
        `No authoritative Route 53 Hosted Zone found for "${domain}".`,
        'If your domain is managed by Cloudflare, Namecheap, or another external DNS provider:',
        '  1. Create a CNAME (or ALIAS/ANAME if apex) record at your DNS provider:',
        `     Name:   ${domain}`,
        `     Target: ${alb.DNSName}`,
        '  2. Note: Route 53 was NOT modified.',
      ].join('\n'),
      'External DNS Configuration Required',
    );
    return;
  }

  const zoneId = await promptSelect({
    message: 'Select authoritative Route 53 Hosted Zone:',
    options: authoritativeZones.map((z) => ({
      value: z.Id ?? '',
      label: `${z.Name} (${z.Id?.replace('/hostedzone/', '')})`,
    })),
  });
  const zone = authoritativeZones.find((z) => z.Id === zoneId)!;

  const existing = await r53Mgr.findExistingRecord(zoneId, domain, 'A');
  if (existing) {
    showWarning(
      `Existing A record found for ${domain}: ${existing.AliasTarget?.DNSName ?? existing.ResourceRecords?.map((r) => r.Value).join(', ')}`,
    );
  }

  const ok = await promptConfirm(
    `Upsert Route 53 Alias A record "${domain}" -> ${alb.DNSName}?`,
    false,
  );
  if (!ok) return;

  await ctx.executor.execute({
    operation: 'UpsertRoute53AlbAlias',
    resourceType: 'route53-record',
    resourceId: domain,
    fn: () =>
      r53Mgr.upsertAlbAliasRecord({
        hostedZoneId: zoneId,
        hostedZoneName: zone.Name!,
        domainName: domain,
        albDnsName: alb.DNSName!,
        albCanonicalHostedZoneId: alb.CanonicalHostedZoneId!,
      }),
  });
  showSuccess(`DNS Alias record mapped: ${domain} -> ${alb.DNSName}`);
}
