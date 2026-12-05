import ora from 'ora';
import type { AppContext } from '../../cli/app.js';
import { showInfo, showKeyValue, showSuccess, showWarning } from '../../cli/display.js';
import { promptConfirm, promptSelect, promptText } from '../../cli/prompts.js';
import {
  buildPresetSecurityGroupRules,
  SecurityGroupManager,
} from '../../networking/security-group-manager.js';
import { SubnetManager } from '../../networking/subnet-manager.js';
import { VpcManager } from '../../networking/vpc-manager.js';
import { APPROVED_EC2_MANAGED_POLICIES } from '../../permissions/permission-presets.js';
import { AcmManager } from '../../resources/acm/acm-manager.js';
import { AlbManager, suggestNextAvailablePriority } from '../../resources/alb/alb-manager.js';
import { Ec2Manager, type OsFamily } from '../../resources/ec2/ec2-manager.js';
import { IamManager } from '../../resources/iam/iam-manager.js';
import { selectExistingVpc } from '../../resources/networking/networking-wizard.js';
import {
  isZoneAuthoritativeForDomain,
  Route53Manager,
} from '../../resources/route53/route53-manager.js';
import { TargetGroupManager } from '../../resources/target-groups/target-group-manager.js';
import { domainNameSchema, resourceNameSchema } from '../../utils/validation.js';
import { createDeploymentManifest } from '../stack-planner.js';

export async function runEc2ApplicationWizard(ctx: AppContext): Promise<void> {
  const active = ctx.session.requireActive();
  const region = active.region;

  const ec2Mgr = new Ec2Manager(ctx.clients.ec2());
  const vpcMgr = new VpcManager(ctx.clients.ec2());
  const subnetMgr = new SubnetManager(ctx.clients.ec2());
  const sgMgr = new SecurityGroupManager(ctx.clients.ec2());
  const albMgr = new AlbManager(ctx.clients.elbv2());
  const tgMgr = new TargetGroupManager(ctx.clients.elbv2());
  const acmMgr = new AcmManager(ctx.clients.acm(), region);
  const r53Mgr = new Route53Manager(ctx.clients.route53());
  const iamMgr = new IamManager(ctx.clients.iam());

  const appName = await promptText({
    message: 'EC2 Application name:',
    defaultValue: 'web-app',
    validate: (v) => {
      const r = resourceNameSchema.safeParse(v.trim());
      return r.success ? undefined : r.error.issues[0]?.message;
    },
  });
  const environment = await promptSelect<'development' | 'staging' | 'production'>({
    message: 'Environment:',
    options: [
      { value: 'production', label: 'production' },
      { value: 'staging', label: 'staging' },
      { value: 'development', label: 'development' },
    ],
  });

  const osFamily = await promptSelect<OsFamily>({
    message: 'Operating System:',
    options: [
      { value: 'amazon-linux-2023', label: 'Amazon Linux 2023' },
      { value: 'ubuntu', label: 'Ubuntu LTS' },
    ],
  });
  const amis = await ec2Mgr.discoverAmis(osFamily, 'x86_64');
  const amiId =
    amis.length > 0
      ? await promptSelect({
          message: 'Select AMI:',
          options: amis.map((a) => ({ value: a.imageId, label: `${a.imageId} — ${a.name}` })),
        })
      : await promptText({ message: 'Enter AMI ID:' });

  const instanceType = await promptText({
    message: 'EC2 Instance Type:',
    defaultValue: 't3.micro',
  });
  const instanceCount = Number(
    await promptText({ message: 'Number of EC2 instances:', defaultValue: '2' }),
  );
  const appPort = Number(
    await promptText({ message: 'Application listen port:', defaultValue: '80' }),
  );
  const healthCheckPath = await promptText({ message: 'Health check path:', defaultValue: '/' });

  // VPC & Subnets
  const vpcId = await selectExistingVpc(vpcMgr);
  const subnets = await subnetMgr.listSubnets(vpcId);
  const publicSubnets = subnets.filter((s) => s.tier === 'public');
  const privateSubnets = subnets.filter((s) => s.tier === 'private');
  const targetSubnets = privateSubnets.length >= 2 ? privateSubnets : subnets;
  const albSubnets = publicSubnets.length >= 2 ? publicSubnets : subnets;

  const userData = await promptText({
    message: 'Startup user-data script (SSM preferred over public SSH):',
    defaultValue: '#!/bin/bash\nset -euo pipefail\n',
  });

  // ALB (reuse or create)
  const existingAlbs = (await albMgr.listLoadBalancers()).filter((lb) => lb.VpcId === vpcId);
  const reuseAlb =
    existingAlbs.length > 0 &&
    (await promptConfirm('Reuse an existing ALB in this VPC (host/path routing)?', false));

  let albArn: string;
  let albDnsName: string;
  let albCanonicalZone: string;
  let albSgId: string;

  if (reuseAlb) {
    const chosen = await promptSelect({
      message: 'Select existing ALB:',
      options: existingAlbs.map((lb) => ({
        value: lb.LoadBalancerArn ?? '',
        label: `${lb.LoadBalancerName} (${lb.DNSName})`,
      })),
    });
    const lb = existingAlbs.find((l) => l.LoadBalancerArn === chosen)!;
    albArn = lb.LoadBalancerArn!;
    albDnsName = lb.DNSName!;
    albCanonicalZone = lb.CanonicalHostedZoneId!;
    albSgId = lb.SecurityGroups?.[0] ?? '';
  } else {
    const albRules = buildPresetSecurityGroupRules({ preset: 'alb' });
    albSgId = await ctx.executor.execute({
      operation: 'CreateAlbSecurityGroup',
      resourceType: 'security-group',
      resourceId: `${appName}-alb-sg`,
      fn: () =>
        sgMgr.createSecurityGroup({
          groupName: `${appName}-${environment}-alb-sg`,
          description: albRules.description,
          vpcId,
          ingressRules: albRules.ingress,
          egressRules: albRules.egress,
        }),
    });

    const alb = await ctx.executor.execute({
      operation: 'CreateApplicationLoadBalancer',
      resourceType: 'alb',
      resourceId: `${appName}-alb`,
      fn: () =>
        albMgr.createAlb({
          name: `${appName}-${environment}-alb`.slice(0, 32),
          scheme: 'internet-facing',
          subnetIds: albSubnets.slice(0, 2).map((s) => s.subnetId),
          securityGroupIds: [albSgId],
          deletionProtection: environment === 'production',
        }),
    });
    albArn = alb.LoadBalancerArn!;
    albDnsName = alb.DNSName!;
    albCanonicalZone = alb.CanonicalHostedZoneId!;
  }

  // App Security Group (from ALB SG only)
  const appRules = buildPresetSecurityGroupRules({
    preset: 'ec2-app',
    appPort,
    sourceSecurityGroupId: albSgId || undefined,
  });
  const appSgId = await ctx.executor.execute({
    operation: 'CreateEc2AppSecurityGroup',
    resourceType: 'security-group',
    resourceId: `${appName}-ec2-sg`,
    fn: () =>
      sgMgr.createSecurityGroup({
        groupName: `${appName}-${environment}-ec2-sg`,
        description: appRules.description,
        vpcId,
        ingressRules: appRules.ingress,
        egressRules: appRules.egress,
      }),
  });

  // IAM SSM role
  const iamRoleName = `${appName}-${environment}-ec2-role`;
  const iamCreated = await ctx.executor.execute({
    operation: 'CreateEc2SsmRole',
    resourceType: 'iam-role',
    resourceId: iamRoleName,
    fn: () =>
      iamMgr.createServiceRole({
        roleName: iamRoleName,
        servicePrincipal: 'ec2.amazonaws.com',
        managedPolicyArns: [APPROVED_EC2_MANAGED_POLICIES[0]!.arn],
        createInstanceProfile: true,
      }),
  });

  // Target Group (instance)
  const tg = await ctx.executor.execute({
    operation: 'CreateEc2TargetGroup',
    resourceType: 'target-group',
    resourceId: `${appName}-tg`,
    fn: () =>
      tgMgr.createTargetGroup({
        name: `${appName}-${environment}-tg`.slice(0, 32),
        vpcId,
        port: appPort,
        protocol: 'HTTP',
        targetType: 'instance',
        healthCheckPath,
      }),
  });

  // Launch EC2 instances across AZs
  const launchedIds: string[] = [];
  for (let i = 0; i < instanceCount; i++) {
    const sub = targetSubnets[i % targetSubnets.length]!;
    const insts = await ctx.executor.execute({
      operation: 'LaunchAppEc2Instance',
      resourceType: 'ec2',
      resourceId: `${appName}-${i + 1}`,
      fn: () =>
        ec2Mgr.launchInstances({
          name: `${appName}-${environment}-${i + 1}`,
          environment,
          amiId,
          instanceType,
          minCount: 1,
          maxCount: 1,
          subnetId: sub.subnetId,
          availabilityZone: sub.availabilityZone,
          associatePublicIpAddress: sub.tier === 'public',
          securityGroupIds: [appSgId],
          iamInstanceProfileArnOrName: iamCreated.instanceProfileArn ?? iamRoleName,
          rootVolume: {
            deviceName: '/dev/xvda',
            sizeGb: 20,
            volumeType: 'gp3',
            encrypted: true,
            deleteOnTermination: true,
          },
          detailedMonitoring: environment === 'production',
          userData,
        }),
    });
    for (const inst of insts) {
      if (inst.InstanceId) launchedIds.push(inst.InstanceId);
    }
  }

  // Register EC2 targets
  await ctx.executor.execute({
    operation: 'RegisterEc2Targets',
    resourceType: 'target-group',
    resourceId: tg.TargetGroupArn!,
    fn: () =>
      tgMgr.registerTargets(
        tg.TargetGroupArn!,
        launchedIds.map((id) => ({ id, port: appPort })),
      ),
  });

  // Domain & SSL
  const mapDomain = await promptConfirm('Map a domain name & HTTPS listener to this ALB?', false);
  let domainUrl: string | undefined;
  if (mapDomain) {
    const hostname = await promptText({
      message: 'Domain / Subdomain (e.g. app.example.com):',
      validate: (v) => {
        const r = domainNameSchema.safeParse(v.trim());
        return r.success ? undefined : r.error.issues[0]?.message;
      },
    });
    const certs = (await acmMgr.listCertificates()).filter((c) => c.Status === 'ISSUED');
    const certArn =
      certs.length > 0
        ? await promptSelect({
            message: 'Select ISSUED ACM Certificate:',
            options: certs.map((c) => ({
              value: c.CertificateArn ?? '',
              label: c.DomainName ?? '',
            })),
          })
        : undefined;

    if (reuseAlb) {
      const albInfo = await albMgr.inspectLoadBalancer(albArn);
      const targetListener =
        albInfo.listeners.find((l) => l.Protocol === 'HTTPS') ?? albInfo.listeners[0];
      if (targetListener?.ListenerArn) {
        const existingRules = albInfo.rulesByListener[targetListener.ListenerArn] ?? [];
        const priority = suggestNextAvailablePriority(existingRules);
        await albMgr.addListenerRule({
          listenerArn: targetListener.ListenerArn,
          priority,
          hostHeaders: [hostname],
          targetGroupArn: tg.TargetGroupArn!,
        });
      }
    } else {
      if (certArn) {
        await albMgr.createHttpListener({ loadBalancerArn: albArn, action: 'redirect-https' });
        await albMgr.createHttpsListener({
          loadBalancerArn: albArn,
          certificateArn: certArn,
          targetGroupArn: tg.TargetGroupArn!,
        });
      } else {
        await albMgr.createHttpListener({
          loadBalancerArn: albArn,
          action: 'forward',
          targetGroupArn: tg.TargetGroupArn!,
        });
      }
    }

    const zones = await r53Mgr.listHostedZones();
    const zone = zones.find((z) => z.Name && isZoneAuthoritativeForDomain(z.Name, hostname));
    if (zone?.Id && zone.Name) {
      await r53Mgr.upsertAlbAliasRecord({
        hostedZoneId: zone.Id,
        hostedZoneName: zone.Name,
        domainName: hostname,
        albDnsName,
        albCanonicalHostedZoneId: albCanonicalZone,
      });
      domainUrl = `${certArn ? 'https' : 'http'}://${hostname}`;
    } else {
      showWarning(`External DNS detected: point ${hostname} CNAME -> ${albDnsName}`);
    }
  } else if (!reuseAlb) {
    await albMgr.createHttpListener({
      loadBalancerArn: albArn,
      action: 'forward',
      targetGroupArn: tg.TargetGroupArn!,
    });
  }

  // Save deployment manifest
  const spinner = ora('Checking target health...').start();
  const health = await tgMgr.inspectTargetHealth(tg.TargetGroupArn!);
  spinner.stop();

  const manifest = createDeploymentManifest({
    blueprint: {
      application: { name: appName, environment, region },
      network: { useExistingVpc: true, vpcId, preset: 'simple' },
      compute: {
        type: 'ec2',
        useExistingCluster: false,
        cpu: 0,
        memory: 0,
        desiredCount: instanceCount,
        containerPort: appPort,
        healthCheckPath,
        environmentVariables: {},
        secretReferences: {},
        ec2: { instanceType, amiId, osFamily, rootVolumeSizeGb: 20, useSsmSessionManager: true },
      },
      security: { publicAccess: false, useSecretsManager: true },
      deployment: { automaticRollback: false, orchestration: 'hybrid' },
    },
    accountId: active.accountId,
    orchestrationMode: 'direct-sdk',
    resources: [
      ...launchedIds.map((id) => ({
        id,
        type: 'ec2' as const,
        ownership: 'application-managed' as const,
        shared: false,
        region,
      })),
      {
        id: tg.TargetGroupArn!,
        type: 'target-group',
        ownership: 'application-managed',
        shared: false,
        region,
      },
      {
        id: albArn,
        type: 'alb',
        ownership: reuseAlb ? 'reused-external' : 'application-managed',
        shared: reuseAlb,
        region,
      },
    ],
    endpoints: { albDnsName, domainUrl },
    status: 'deployed',
  });
  ctx.configManager.saveDeployment(manifest);

  showKeyValue('EC2 Application Deployment Summary', [
    ['Instances', launchedIds.join(', ')],
    ['ALB DNS', albDnsName],
    ['Domain URL', domainUrl ?? '-'],
    ['Target Health', health.map((h) => `${h.Target?.Id}:${h.TargetHealth?.State}`).join(', ')],
  ]);
  showSuccess(`EC2 application "${appName}" deployed.`);
}
