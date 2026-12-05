import * as p from '@clack/prompts';
import ora from 'ora';
import type { AppContext } from '../../cli/app.js';
import { showInfo, showSuccess, showTable, showWarning } from '../../cli/display.js';
import { promptConfirm, promptSelect, promptText } from '../../cli/prompts.js';
import {
  buildPresetSecurityGroupRules,
  isOverlyBroadRule,
  SecurityGroupManager,
  type SecurityGroupPreset,
  type SecurityGroupRuleSpec,
} from '../../networking/security-group-manager.js';
import { VpcManager } from '../../networking/vpc-manager.js';
import { selectExistingVpc } from '../networking/networking-wizard.js';

export async function detectCurrentPublicIpCidr(): Promise<string | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const res = await fetch('https://checkip.amazonaws.com/', { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const ip = (await res.text()).trim();
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) {
      return `${ip}/32`;
    }
    return null;
  } catch {
    return null;
  }
}

export async function runSecurityGroupWizard(ctx: AppContext): Promise<void> {
  const sgMgr = new SecurityGroupManager(ctx.clients.ec2());
  const vpcMgr = new VpcManager(ctx.clients.ec2());

  while (true) {
    const action = await promptSelect({
      message: 'Security Group Management:',
      options: [
        { value: 'list', label: 'Discover Security Groups' },
        { value: 'inspect', label: 'Inspect Inbound & Outbound Rules' },
        {
          value: 'create-preset',
          label: 'Create Security Group from Preset (ALB / ECS / EC2 / RDS)',
        },
        { value: 'add-rule', label: 'Add Inbound Rule' },
        { value: 'remove-rule', label: 'Remove Inbound Rule' },
        { value: 'delete', label: 'Delete Security Group' },
        { value: 'back', label: 'Back' },
      ],
    });

    if (action === 'back') return;

    if (action === 'list') {
      const spinner = ora('Listing Security Groups...').start();
      const sgs = await sgMgr.listSecurityGroups();
      spinner.stop();
      showTable(
        'Security Groups',
        ['Group ID', 'Name', 'VPC ID', 'Description'],
        sgs.map((g) => [g.GroupId, g.GroupName, g.VpcId, g.Description]),
      );
      continue;
    }

    if (action === 'inspect') {
      const sgId = await selectExistingSg(sgMgr);
      const sg = await sgMgr.getSecurityGroup(sgId);
      if (!sg) {
        showWarning(`Security group ${sgId} not found.`);
        continue;
      }
      showTable(
        `Inbound Rules (${sg.GroupId} - ${sg.GroupName})`,
        ['Protocol', 'Ports', 'Sources'],
        (sg.IpPermissions ?? []).map((perm) => [
          perm.IpProtocol === '-1' ? 'ALL' : perm.IpProtocol,
          perm.FromPort !== undefined ? `${perm.FromPort}-${perm.ToPort}` : 'ALL',
          [
            ...(perm.IpRanges?.map((r) => r.CidrIp) ?? []),
            ...(perm.Ipv6Ranges?.map((r) => r.CidrIpv6) ?? []),
            ...(perm.UserIdGroupPairs?.map((u) => u.GroupId) ?? []),
          ].join(', '),
        ]),
      );
      showTable(
        `Outbound Rules (${sg.GroupId} - ${sg.GroupName})`,
        ['Protocol', 'Ports', 'Destinations'],
        (sg.IpPermissionsEgress ?? []).map((perm) => [
          perm.IpProtocol === '-1' ? 'ALL' : perm.IpProtocol,
          perm.FromPort !== undefined ? `${perm.FromPort}-${perm.ToPort}` : 'ALL',
          [
            ...(perm.IpRanges?.map((r) => r.CidrIp) ?? []),
            ...(perm.Ipv6Ranges?.map((r) => r.CidrIpv6) ?? []),
            ...(perm.UserIdGroupPairs?.map((u) => u.GroupId) ?? []),
          ].join(', '),
        ]),
      );
      continue;
    }

    if (action === 'create-preset') {
      const vpcId = await selectExistingVpc(vpcMgr);
      const preset = await promptSelect<SecurityGroupPreset>({
        message: 'Security Group preset:',
        options: [
          { value: 'alb', label: 'ALB Security Group (HTTP 80 / HTTPS 443)' },
          { value: 'ecs-app', label: 'ECS Application Security Group (App port from ALB SG only)' },
          {
            value: 'ec2-app',
            label: 'EC2 Application Security Group (App port from ALB SG, SSM preferred)',
          },
          { value: 'rds', label: 'RDS Security Group (DB port from App SG only)' },
        ],
      });
      const groupName = await promptText({ message: 'Security Group name:' });

      let sourceSgId: string | undefined;
      let appPort: number | undefined;
      let dbPort: number | undefined;
      if (preset !== 'alb') {
        const useSourceSg = await promptConfirm(
          'Restrict inbound traffic to a source Security Group?',
          true,
        );
        if (useSourceSg) {
          sourceSgId = await selectExistingSg(sgMgr, vpcId);
        }
      }
      if (preset === 'ecs-app' || preset === 'ec2-app') {
        appPort = Number(await promptText({ message: 'Application port:', defaultValue: '3000' }));
      }
      if (preset === 'rds') {
        dbPort = Number(
          await promptText({
            message: 'Database port (5432 Postgres / 3306 MySQL):',
            defaultValue: '5432',
          }),
        );
      }

      const rules = buildPresetSecurityGroupRules({
        preset,
        appPort,
        dbPort,
        sourceSecurityGroupId: sourceSgId,
      });

      p.note(JSON.stringify(rules, null, 2), `Security Group Preview (${preset})`);
      const ok = await promptConfirm(`Create Security Group "${groupName}" in ${vpcId}?`, true);
      if (!ok) continue;

      const sgId = await ctx.executor.execute({
        operation: 'CreateSecurityGroup',
        resourceType: 'security-group',
        resourceId: groupName,
        fn: () =>
          sgMgr.createSecurityGroup({
            groupName,
            description: rules.description,
            vpcId,
            ingressRules: rules.ingress,
            egressRules: rules.egress,
          }),
      });
      showSuccess(`Created Security Group ${sgId}`);
      continue;
    }

    if (action === 'add-rule') {
      const sgId = await selectExistingSg(sgMgr);
      const protocol = await promptSelect<'tcp' | 'udp' | 'icmp' | '-1'>({
        message: 'Protocol:',
        options: [
          { value: 'tcp', label: 'TCP' },
          { value: 'udp', label: 'UDP' },
          { value: 'icmp', label: 'ICMP' },
          { value: '-1', label: 'All traffic (-1)' },
        ],
      });
      const port =
        protocol === '-1' || protocol === 'icmp'
          ? -1
          : Number(await promptText({ message: 'Port (e.g. 443, 5432):', defaultValue: '443' }));
      const sourceType = await promptSelect<'cidr' | 'sg'>({
        message: 'Source type:',
        options: [
          { value: 'sg', label: 'Another Security Group (recommended)' },
          { value: 'cidr', label: 'CIDR IP range' },
        ],
      });

      const rule: SecurityGroupRuleSpec = {
        protocol,
        fromPort: port,
        toPort: port,
      };
      if (sourceType === 'sg') {
        rule.sourceSecurityGroupId = await selectExistingSg(sgMgr);
      } else {
        const detectedIp = port === 22 || port === 3389 ? await detectCurrentPublicIpCidr() : null;
        const cidr = await promptText({
          message: 'CIDR block (e.g. 203.0.113.10/32):',
          defaultValue: detectedIp ?? undefined,
        });
        rule.cidrBlocks = [cidr];
      }

      const risk = isOverlyBroadRule(rule);
      let allowRisky = false;
      if (risk.risky) {
        showWarning(`SECURITY WARNING: ${risk.reason}`);
        allowRisky = await promptConfirm(
          'Are you sure you want to add this unrestricted public rule?',
          false,
        );
        if (!allowRisky) {
          showInfo('Rule addition aborted.');
          continue;
        }
      }

      await ctx.executor.execute({
        operation: 'AddSecurityGroupIngress',
        resourceType: 'security-group',
        resourceId: sgId,
        fn: () => sgMgr.addIngressRules(sgId, [rule], allowRisky),
      });
      showSuccess(`Added rule to ${sgId}`);
      continue;
    }

    if (action === 'remove-rule') {
      const sgId = await selectExistingSg(sgMgr);
      const sg = await sgMgr.getSecurityGroup(sgId);
      const perms = sg?.IpPermissions ?? [];
      if (perms.length === 0) {
        showInfo('No inbound rules to remove.');
        continue;
      }
      const idxStr = await promptSelect({
        message: 'Select inbound rule to remove:',
        options: perms.map((perm, idx) => ({
          value: String(idx),
          label: `${perm.IpProtocol} ${perm.FromPort ?? 'ALL'}-${perm.ToPort ?? 'ALL'} from ${[
            ...(perm.IpRanges?.map((r) => r.CidrIp) ?? []),
            ...(perm.UserIdGroupPairs?.map((u) => u.GroupId) ?? []),
          ].join(', ')}`,
        })),
      });
      const chosen = perms[Number(idxStr)]!;
      const ok = await promptConfirm('Remove this Security Group rule?', false);
      if (!ok) continue;

      await ctx.executor.execute({
        operation: 'RemoveSecurityGroupIngress',
        resourceType: 'security-group',
        resourceId: sgId,
        fn: () =>
          sgMgr.removeIngressRules(sgId, [
            {
              protocol: (chosen.IpProtocol as 'tcp' | 'udp' | 'icmp' | '-1') ?? 'tcp',
              fromPort: chosen.FromPort,
              toPort: chosen.ToPort,
              cidrBlocks: chosen.IpRanges?.map((r) => r.CidrIp).filter((c): c is string =>
                Boolean(c),
              ),
              sourceSecurityGroupId: chosen.UserIdGroupPairs?.[0]?.GroupId,
            },
          ]),
      });
      showSuccess(`Removed rule from ${sgId}`);
      continue;
    }

    if (action === 'delete') {
      const sgId = await selectExistingSg(sgMgr);
      await ctx.safety.confirmDestructive({
        actionLabel: 'Delete Security Group',
        resourceType: 'security-group',
        resourceId: sgId,
        consequences: [
          `Permanently deletes Security Group ${sgId}.`,
          'Fails safely if attached to active ENIs, EC2, RDS, ECS, or ALB resources.',
        ],
      });
      await ctx.executor.execute({
        operation: 'DeleteSecurityGroup',
        resourceType: 'security-group',
        resourceId: sgId,
        fn: () => sgMgr.deleteSecurityGroup(sgId),
      });
      showSuccess(`Deleted Security Group ${sgId}`);
    }
  }
}

export async function selectExistingSg(
  sgMgr: SecurityGroupManager,
  vpcId?: string,
): Promise<string> {
  const sgs = await sgMgr.listSecurityGroups(vpcId);
  if (sgs.length === 0) {
    return promptText({ message: 'Enter Security Group ID (sg-...):' });
  }
  return promptSelect({
    message: 'Select Security Group:',
    options: sgs.map((g) => ({
      value: g.GroupId ?? '',
      label: `${g.GroupId} (${g.GroupName})`,
      hint: g.VpcId,
    })),
  });
}
