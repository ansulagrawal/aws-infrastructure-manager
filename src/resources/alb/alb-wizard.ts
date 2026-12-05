import * as p from '@clack/prompts';
import ora from 'ora';
import type { AppContext } from '../../cli/app.js';
import { showInfo, showKeyValue, showSuccess, showTable, showWarning } from '../../cli/display.js';
import { promptConfirm, promptSelect, promptText } from '../../cli/prompts.js';
import { assertNetworkCompatibility } from '../../networking/dependency-validator.js';
import {
  buildPresetSecurityGroupRules,
  SecurityGroupManager,
} from '../../networking/security-group-manager.js';
import { SubnetManager } from '../../networking/subnet-manager.js';
import { VpcManager } from '../../networking/vpc-manager.js';
import { AcmManager } from '../acm/acm-manager.js';
import { selectExistingVpc } from '../networking/networking-wizard.js';
import { selectExistingSg } from '../security-groups/sg-wizard.js';
import { TargetGroupManager } from '../target-groups/target-group-manager.js';
import { AlbManager, suggestNextAvailablePriority } from './alb-manager.js';

export async function runAlbWizard(ctx: AppContext): Promise<void> {
  const albMgr = new AlbManager(ctx.clients.elbv2());
  const tgMgr = new TargetGroupManager(ctx.clients.elbv2());

  while (true) {
    const action = await promptSelect({
      message: 'Application Load Balancer & Target Group Management:',
      options: [
        { value: 'list-albs', label: 'Discover & List ALBs' },
        { value: 'inspect-alb', label: 'Inspect ALB, Listeners & Rules' },
        { value: 'create-alb', label: 'Create Application Load Balancer' },
        { value: 'add-listener', label: 'Add HTTP / HTTPS Listener' },
        { value: 'add-rule', label: 'Add Host/Path Listener Rule' },
        { value: 'replace-cert', label: 'Replace SSL Certificate on HTTPS Listener' },
        { value: 'target-groups', label: 'Manage Target Groups & Target Health' },
        { value: 'delete-alb', label: 'Delete ALB (DESTRUCTIVE)' },
        { value: 'back', label: 'Back' },
      ],
    });

    if (action === 'back') return;

    if (action === 'list-albs') {
      const spinner = ora('Discovering ALBs...').start();
      const lbs = await albMgr.listLoadBalancers();
      spinner.stop();
      showTable(
        'Application Load Balancers',
        ['Name', 'Scheme', 'State', 'VPC', 'DNS Name'],
        lbs.map((lb) => [lb.LoadBalancerName, lb.Scheme, lb.State?.Code, lb.VpcId, lb.DNSName]),
      );
      continue;
    }

    if (action === 'inspect-alb') {
      const albArn = await selectExistingAlb(albMgr);
      const info = await albMgr.inspectLoadBalancer(albArn);
      const lb = info.loadBalancer;
      showKeyValue(`ALB: ${lb.LoadBalancerName}`, [
        ['ARN', lb.LoadBalancerArn],
        ['DNS Name', lb.DNSName],
        ['Scheme', lb.Scheme],
        ['State', lb.State?.Code],
        ['VPC', lb.VpcId],
        ['Security Groups', (lb.SecurityGroups ?? []).join(', ')],
        ['Deletion Protection', info.attributes['deletion_protection.enabled']],
      ]);
      for (const l of info.listeners) {
        const rules = info.rulesByListener[l.ListenerArn ?? ''] ?? [];
        showTable(
          `Listener ${l.Protocol}:${l.Port} (${l.ListenerArn})`,
          ['Priority', 'Default', 'Conditions', 'Actions'],
          rules.map((r) => [
            r.Priority,
            r.IsDefault ? 'Yes' : 'No',
            (r.Conditions ?? []).map((c) => `${c.Field}=${c.Values?.join(',')}`).join(' & ') || '*',
            (r.Actions ?? [])
              .map(
                (a) =>
                  `${a.Type}${a.TargetGroupArn ? ` -> ${a.TargetGroupArn.split('/').slice(-2).join('/')}` : ''}`,
              )
              .join(', '),
          ]),
        );
      }
      continue;
    }

    if (action === 'create-alb') {
      await createAlbFlow(ctx, albMgr);
      continue;
    }

    if (action === 'add-listener') {
      await addListenerFlow(ctx, albMgr, tgMgr);
      continue;
    }

    if (action === 'add-rule') {
      await addListenerRuleFlow(ctx, albMgr, tgMgr);
      continue;
    }

    if (action === 'replace-cert') {
      const albArn = await selectExistingAlb(albMgr);
      const info = await albMgr.inspectLoadBalancer(albArn);
      const httpsListeners = info.listeners.filter((l) => l.Protocol === 'HTTPS');
      if (httpsListeners.length === 0) {
        showWarning('No HTTPS listeners found on this ALB.');
        continue;
      }
      const listenerArn = await promptSelect({
        message: 'Select HTTPS listener:',
        options: httpsListeners.map((l) => ({
          value: l.ListenerArn ?? '',
          label: `HTTPS:${l.Port} (${l.ListenerArn})`,
        })),
      });
      const acmMgr = new AcmManager(ctx.clients.acm(), ctx.session.requireActive().region);
      const certs = await acmMgr.listCertificates();
      const certArn =
        certs.length > 0
          ? await promptSelect({
              message: 'Select ISSUED ACM certificate:',
              options: certs.map((c) => ({
                value: c.CertificateArn ?? '',
                label: `${c.DomainName} (${c.Status})`,
                hint: c.CertificateArn,
              })),
            })
          : await promptText({ message: 'Enter ACM Certificate ARN:' });

      const detail = await acmMgr.describeCertificate(certArn);
      acmMgr.validateCertificateForAlb(detail, ctx.session.requireActive().region);

      await ctx.executor.execute({
        operation: 'ReplaceAlbListenerCertificate',
        resourceType: 'listener',
        resourceId: listenerArn,
        fn: () => albMgr.replaceListenerCertificate(listenerArn, certArn),
      });
      showSuccess('HTTPS listener certificate updated.');
      continue;
    }

    if (action === 'target-groups') {
      await runTargetGroupsSubmenu(ctx, tgMgr);
      continue;
    }

    if (action === 'delete-alb') {
      const albArn = await selectExistingAlb(albMgr);
      await ctx.safety.confirmDestructive({
        actionLabel: 'Delete Application Load Balancer',
        resourceType: 'alb',
        resourceId: albArn,
        consequences: [
          'Deletes the ALB and all attached listeners and listener rules.',
          'Any ECS services or Route 53 Alias records pointing to this ALB will break.',
        ],
      });
      await ctx.executor.execute({
        operation: 'DeleteAlb',
        resourceType: 'alb',
        resourceId: albArn,
        fn: () => albMgr.deleteLoadBalancer(albArn),
      });
      showSuccess(`ALB deleted: ${albArn}`);
    }
  }
}

async function selectExistingAlb(albMgr: AlbManager): Promise<string> {
  const lbs = await albMgr.listLoadBalancers();
  if (lbs.length === 0) {
    return promptText({ message: 'Enter ALB ARN:' });
  }
  return promptSelect({
    message: 'Select ALB:',
    options: lbs.map((lb) => ({
      value: lb.LoadBalancerArn ?? '',
      label: `${lb.LoadBalancerName} (${lb.Scheme})`,
      hint: lb.DNSName,
    })),
  });
}

async function createAlbFlow(ctx: AppContext, albMgr: AlbManager): Promise<void> {
  const vpcMgr = new VpcManager(ctx.clients.ec2());
  const subnetMgr = new SubnetManager(ctx.clients.ec2());
  const sgMgr = new SecurityGroupManager(ctx.clients.ec2());

  const name = await promptText({ message: 'ALB Name:', defaultValue: 'app-production-alb' });
  const scheme = await promptSelect<'internet-facing' | 'internal'>({
    message: 'ALB Scheme:',
    options: [
      { value: 'internet-facing', label: 'Internet-facing (requires >=2 public subnets)' },
      { value: 'internal', label: 'Internal (private VPC traffic only)' },
    ],
  });

  const vpcId = await selectExistingVpc(vpcMgr);
  const allSubnets = await subnetMgr.listSubnets(vpcId);
  const matchingSubnets =
    scheme === 'internet-facing' ? allSubnets.filter((s) => s.tier === 'public') : allSubnets;

  assertNetworkCompatibility({
    vpcId,
    albScheme: scheme,
    albSubnets: matchingSubnets,
  });

  const sgChoice = await promptSelect({
    message: 'ALB Security Group:',
    options: [
      { value: 'create', label: 'Create ALB Security Group (HTTP 80 & HTTPS 443)' },
      { value: 'existing', label: 'Select existing Security Group' },
    ],
  });

  let sgId: string;
  if (sgChoice === 'existing') {
    sgId = await selectExistingSg(sgMgr, vpcId);
  } else {
    const preset = buildPresetSecurityGroupRules({ preset: 'alb' });
    sgId = await ctx.executor.execute({
      operation: 'CreateAlbSecurityGroup',
      resourceType: 'security-group',
      resourceId: `${name}-sg`,
      fn: () =>
        sgMgr.createSecurityGroup({
          groupName: `${name}-sg`,
          description: preset.description,
          vpcId,
          ingressRules: preset.ingress,
          egressRules: preset.egress,
        }),
    });
  }

  const deletionProtection = await promptConfirm('Enable ALB deletion protection?', true);

  const alb = await ctx.executor.execute({
    operation: 'CreateAlb',
    resourceType: 'alb',
    resourceId: name,
    fn: () =>
      albMgr.createAlb({
        name,
        scheme,
        subnetIds: matchingSubnets.map((s) => s.subnetId),
        securityGroupIds: [sgId],
        deletionProtection,
      }),
  });

  showSuccess(`ALB created: ${alb.DNSName} (${alb.LoadBalancerArn})`);
}

async function addListenerFlow(
  ctx: AppContext,
  albMgr: AlbManager,
  tgMgr: TargetGroupManager,
): Promise<void> {
  const albArn = await selectExistingAlb(albMgr);
  const protocol = await promptSelect<'HTTP' | 'HTTPS'>({
    message: 'Listener protocol:',
    options: [
      { value: 'HTTPS', label: 'HTTPS :443 (Recommended)' },
      { value: 'HTTP', label: 'HTTP :80 (Forward or Redirect to HTTPS)' },
    ],
  });

  if (protocol === 'HTTP') {
    const action = await promptSelect<'redirect-https' | 'forward' | 'fixed-response'>({
      message: 'HTTP :80 default action:',
      options: [
        { value: 'redirect-https', label: 'Redirect HTTP :80 -> HTTPS :443 (Recommended)' },
        { value: 'forward', label: 'Forward to Target Group' },
        { value: 'fixed-response', label: 'Fixed HTTP 200 Response' },
      ],
    });
    let tgArn: string | undefined;
    if (action === 'forward') {
      const tgs = await tgMgr.listTargetGroups();
      tgArn = await promptSelect({
        message: 'Select Target Group:',
        options: tgs.map((t) => ({
          value: t.TargetGroupArn ?? '',
          label: t.TargetGroupName ?? '',
        })),
      });
    }
    const listener = await ctx.executor.execute({
      operation: 'CreateHttpListener',
      resourceType: 'listener',
      resourceId: albArn,
      fn: () =>
        albMgr.createHttpListener({ loadBalancerArn: albArn, action, targetGroupArn: tgArn }),
    });
    showSuccess(`HTTP listener created: ${listener.ListenerArn}`);
  } else {
    const region = ctx.session.requireActive().region;
    const acmMgr = new AcmManager(ctx.clients.acm(), region);
    const certs = await acmMgr.listCertificates();
    const certArn =
      certs.length > 0
        ? await promptSelect({
            message: 'Select ACM certificate (must be ISSUED in current region):',
            options: certs.map((c) => ({
              value: c.CertificateArn ?? '',
              label: `${c.DomainName} (${c.Status})`,
            })),
          })
        : await promptText({ message: 'Enter ACM Certificate ARN:' });

    const detail = await acmMgr.describeCertificate(certArn);
    acmMgr.validateCertificateForAlb(detail, region);

    const tgs = await tgMgr.listTargetGroups();
    const tgArn =
      tgs.length > 0
        ? await promptSelect({
            message: 'Select default Target Group:',
            options: tgs.map((t) => ({
              value: t.TargetGroupArn ?? '',
              label: t.TargetGroupName ?? '',
            })),
          })
        : await promptText({ message: 'Enter Target Group ARN:' });

    const listener = await ctx.executor.execute({
      operation: 'CreateHttpsListener',
      resourceType: 'listener',
      resourceId: albArn,
      fn: () =>
        albMgr.createHttpsListener({
          loadBalancerArn: albArn,
          certificateArn: certArn,
          targetGroupArn: tgArn,
        }),
    });
    showSuccess(`HTTPS listener created: ${listener.ListenerArn}`);
  }
}

async function addListenerRuleFlow(
  ctx: AppContext,
  albMgr: AlbManager,
  tgMgr: TargetGroupManager,
): Promise<void> {
  const albArn = await selectExistingAlb(albMgr);
  const info = await albMgr.inspectLoadBalancer(albArn);
  if (info.listeners.length === 0) {
    showWarning('This ALB has no listeners yet.');
    return;
  }
  const listenerArn = await promptSelect({
    message: 'Select listener to add rule:',
    options: info.listeners.map((l) => ({
      value: l.ListenerArn ?? '',
      label: `${l.Protocol}:${l.Port}`,
    })),
  });
  const existingRules = info.rulesByListener[listenerArn] ?? [];
  const suggested = suggestNextAvailablePriority(existingRules);

  const priority = Number(
    await promptText({
      message: 'Rule priority (1-50000):',
      defaultValue: String(suggested),
    }),
  );
  const hostHeader = await promptText({
    message: 'Host header condition (e.g. api.example.com, leave blank to skip):',
    defaultValue: '',
  });
  const pathPattern = await promptText({
    message: 'Path pattern condition (e.g. /api/*, leave blank to skip):',
    defaultValue: '',
  });
  const tgs = await tgMgr.listTargetGroups();
  const tgArn = await promptSelect({
    message: 'Forward to Target Group:',
    options: tgs.map((t) => ({ value: t.TargetGroupArn ?? '', label: t.TargetGroupName ?? '' })),
  });

  p.note(
    `Listener: ${listenerArn}\nPriority: ${priority}\nHost: ${hostHeader || '*'}\nPath: ${pathPattern || '*'}\nTarget Group: ${tgArn}`,
    'Proposed Listener Rule',
  );
  const ok = await promptConfirm('Create this listener rule?', true);
  if (!ok) return;

  const rule = await ctx.executor.execute({
    operation: 'CreateAlbListenerRule',
    resourceType: 'listener-rule',
    resourceId: `${listenerArn}:${priority}`,
    fn: () =>
      albMgr.addListenerRule({
        listenerArn,
        priority,
        hostHeaders: hostHeader ? [hostHeader] : undefined,
        pathPatterns: pathPattern ? [pathPattern] : undefined,
        targetGroupArn: tgArn,
      }),
  });
  showSuccess(`Listener rule created: ${rule.RuleArn}`);
}

async function runTargetGroupsSubmenu(ctx: AppContext, tgMgr: TargetGroupManager): Promise<void> {
  const vpcMgr = new VpcManager(ctx.clients.ec2());
  const op = await promptSelect({
    message: 'Target Group Operations:',
    options: [
      { value: 'list', label: 'List Target Groups' },
      { value: 'create', label: 'Create Target Group' },
      { value: 'health', label: 'Inspect Target Health' },
      { value: 'delete', label: 'Delete Target Group' },
      { value: 'back', label: 'Back' },
    ],
  });

  if (op === 'back') return;

  if (op === 'list') {
    const tgs = await tgMgr.listTargetGroups();
    showTable(
      'Target Groups',
      ['Name', 'Type', 'Protocol:Port', 'Health Path', 'VPC'],
      tgs.map((t) => [
        t.TargetGroupName,
        t.TargetType,
        `${t.Protocol}:${t.Port}`,
        t.HealthCheckPath,
        t.VpcId,
      ]),
    );
  } else if (op === 'create') {
    const vpcId = await selectExistingVpc(vpcMgr);
    const name = await promptText({ message: 'Target Group name:', defaultValue: 'app-tg' });
    const targetType = await promptSelect<'ip' | 'instance'>({
      message: 'Target type:',
      options: [
        { value: 'ip', label: 'IP (Required for ECS Fargate)' },
        { value: 'instance', label: 'Instance (EC2 instances)' },
      ],
    });
    const port = Number(await promptText({ message: 'Target port:', defaultValue: '3000' }));
    const healthCheckPath = await promptText({
      message: 'Health check path:',
      defaultValue: '/health',
    });
    const tg = await ctx.executor.execute({
      operation: 'CreateTargetGroup',
      resourceType: 'target-group',
      resourceId: name,
      fn: () =>
        tgMgr.createTargetGroup({
          name,
          vpcId,
          port,
          protocol: 'HTTP',
          targetType,
          healthCheckPath,
        }),
    });
    showSuccess(`Created Target Group: ${tg.TargetGroupArn}`);
  } else if (op === 'health') {
    const tgs = await tgMgr.listTargetGroups();
    if (tgs.length === 0) {
      showInfo('No target groups found.');
      return;
    }
    const tgArn = await promptSelect({
      message: 'Select Target Group:',
      options: tgs.map((t) => ({ value: t.TargetGroupArn ?? '', label: t.TargetGroupName ?? '' })),
    });
    const health = await tgMgr.inspectTargetHealth(tgArn);
    showTable(
      'Target Health',
      ['Target ID', 'Port', 'State', 'Reason', 'Description'],
      health.map((h) => [
        h.Target?.Id,
        h.Target?.Port,
        h.TargetHealth?.State,
        h.TargetHealth?.Reason ?? '-',
        h.TargetHealth?.Description ?? '-',
      ]),
    );
  } else if (op === 'delete') {
    const tgs = await tgMgr.listTargetGroups();
    if (tgs.length === 0) return;
    const tgArn = await promptSelect({
      message: 'Select Target Group to delete:',
      options: tgs.map((t) => ({ value: t.TargetGroupArn ?? '', label: t.TargetGroupName ?? '' })),
    });
    await ctx.safety.confirmDestructive({
      actionLabel: 'Delete Target Group',
      resourceType: 'target-group',
      resourceId: tgArn,
      consequences: ['Deletes the target group. Fails if still referenced by a listener rule.'],
    });
    await ctx.executor.execute({
      operation: 'DeleteTargetGroup',
      resourceType: 'target-group',
      resourceId: tgArn,
      fn: () => tgMgr.deleteTargetGroup(tgArn),
    });
    showSuccess('Target group deleted.');
  }
}
