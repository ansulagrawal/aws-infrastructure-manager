import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { resolveOrgDefaults } from '../config/org-defaults.js';
import { COMMON_AWS_REGIONS } from '../core/region-manager.js';
import {
  BLUEGREEN_ONE_BY_ONE_STEPS,
  BLUEGREEN_PROVISION_STEPS,
  BlueGreenEc2Orchestrator,
  type BlueGreenEc2TemplateConfig,
  type BlueGreenStepKey,
  type BlueGreenStepState,
  getBuiltinBlueGreenPresets,
} from '../deployments/bluegreen-ec2/bluegreen-ec2-orchestrator.js';
import {
  getBuiltinReactFrontendPresets,
  REACT_FRONTEND_ONE_BY_ONE_STEPS,
  REACT_FRONTEND_PROVISION_STEPS,
  ReactFrontendOrchestrator,
  type ReactFrontendStepKey,
  type ReactFrontendStepState,
  type ReactFrontendTemplateConfig,
} from '../deployments/react-frontend/react-s3-cloudfront-orchestrator.js';
import { GitHubIntegrationClient, parseGitHubRepoInput } from '../integrations/github-client.js';
import { SecurityGroupManager } from '../networking/security-group-manager.js';
import { SubnetManager } from '../networking/subnet-manager.js';
import { VpcManager } from '../networking/vpc-manager.js';
import { IamDiscovery } from '../permissions/iam-discovery.js';
import { AcmManager } from '../resources/acm/acm-manager.js';
import { AlbManager, suggestNextAvailablePriority } from '../resources/alb/alb-manager.js';
import { CloudFrontManager } from '../resources/cloudfront/cloudfront-manager.js';
import { Ec2Manager } from '../resources/ec2/ec2-manager.js';
import { EcrManager } from '../resources/ecr/ecr-manager.js';
import { Route53Manager } from '../resources/route53/route53-manager.js';
import { S3Manager } from '../resources/s3/s3-manager.js';
import { TargetGroupManager } from '../resources/target-groups/target-group-manager.js';
import { redactSensitiveData } from '../utils/validation.js';
import {
  type ApiContext,
  type ApiResponse,
  jsonResponse,
  parseJsonBody,
  runLoggedApiOperation,
} from './api-helpers.js';

function loadSavedTemplates(configRootDir: string, suffix: string): Array<Record<string, unknown>> {
  const dirs = [
    join(process.cwd(), 'blueprints'),
    join(configRootDir, 'blueprints', 'applications'),
  ];
  const out: Array<Record<string, unknown>> = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(suffix)) continue;
      try {
        const parsed = YAML.parse(readFileSync(join(dir, file), 'utf8')) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object') {
          out.push(parsed);
        }
      } catch {
        // Ignore malformed template
      }
    }
  }
  return out;
}

export async function handleBlueGreenAndGitHubRoutes(
  ctx: ApiContext,
  method: string,
  url: URL,
  bodyText: string,
): Promise<ApiResponse | null> {
  const path = url.pathname;
  const active = ctx.session.requireActive();
  const ghClient = new GitHubIntegrationClient();

  // 1. Bootstrap all selectable AWS & GitHub values for the Blue/Green EC2+ECR Template UI
  if (method === 'GET' && path === '/api/bluegreen/bootstrap') {
    const targetRegion = url.searchParams.get('region') || active.region;
    const albMgr = new AlbManager(ctx.clients.elbv2(targetRegion));
    const tgMgr = new TargetGroupManager(ctx.clients.elbv2(targetRegion));
    const vpcMgr = new VpcManager(ctx.clients.ec2(targetRegion));
    const subnetMgr = new SubnetManager(ctx.clients.ec2(targetRegion));
    const sgMgr = new SecurityGroupManager(ctx.clients.ec2(targetRegion));
    const ec2Mgr = new Ec2Manager(ctx.clients.ec2(targetRegion));
    const ecrMgr = new EcrManager(ctx.clients.ecr(targetRegion));
    const iamDisc = new IamDiscovery(ctx.clients.iam());
    const r53Mgr = new Route53Manager(ctx.clients.route53());

    const [
      ghCliStatus,
      albsRaw,
      tgsRaw,
      vpcs,
      subnets,
      securityGroups,
      amisAl23,
      amisUbuntu,
      ec2Instances,
      keyPairs,
      ecrRepositories,
      instanceProfiles,
      iamRoles,
      route53Zones,
    ] = await Promise.all([
      ghClient.detectGhCliStatus().catch(() => ({ installed: false, authenticated: false })),
      albMgr.listLoadBalancers().catch(() => []),
      tgMgr.listTargetGroups().catch(() => []),
      vpcMgr.listVpcs().catch(() => []),
      subnetMgr.listSubnets().catch(() => []),
      sgMgr.listSecurityGroups().catch(() => []),
      ec2Mgr.discoverAmis('amazon-linux-2023', 'x86_64').catch(() => []),
      ec2Mgr.discoverAmis('ubuntu', 'x86_64').catch(() => []),
      ec2Mgr.listInstances().catch(() => []),
      ec2Mgr.listKeyPairs().catch(() => []),
      ecrMgr.listRepositories().catch(() => []),
      iamDisc.listInstanceProfiles().catch(() => []),
      iamDisc.listRoles().catch(() => []),
      r53Mgr.listHostedZones().catch(() => []),
    ]);

    const albsWithListeners = await Promise.all(
      albsRaw.map(async (lb) => {
        const arn = lb.LoadBalancerArn ?? '';
        const info = arn ? await albMgr.inspectLoadBalancer(arn).catch(() => null) : null;
        return {
          arn,
          name: lb.LoadBalancerName ?? '',
          dnsName: lb.DNSName ?? '',
          vpcId: lb.VpcId ?? '',
          scheme: lb.Scheme ?? '',
          securityGroups: lb.SecurityGroups ?? [],
          listeners: (info?.listeners ?? []).map((l) => {
            const lArn = l.ListenerArn ?? '';
            const rules = info?.rulesByListener[lArn] ?? [];
            return {
              arn: lArn,
              port: l.Port ?? 0,
              protocol: l.Protocol ?? '',
              suggestedNextPriority: suggestNextAvailablePriority(rules, 10),
              existingHosts: rules
                .flatMap((r) => r.Conditions ?? [])
                .filter((c) => c.Field === 'host-header')
                .flatMap((c) => c.Values ?? []),
              rules: rules
                .filter((r) => !r.IsDefault && r.RuleArn)
                .map((r) => ({
                  arn: r.RuleArn ?? '',
                  priority: Number(r.Priority ?? 0),
                  hosts: (r.Conditions ?? [])
                    .filter((c) => c.Field === 'host-header')
                    .flatMap((c) => c.Values ?? []),
                })),
            };
          }),
        };
      }),
    );

    const regions = url.searchParams.get('region') || active.region;
    const organization = resolveOrgDefaults(ctx.configManager.loadSettings().organization);
    return jsonResponse(200, {
      session: { accountId: active.accountId, region: regions, arn: active.arn },
      organization,
      ghCliStatus,
      regions: COMMON_AWS_REGIONS.map((r) => r.code),
      oneByOneSteps: BLUEGREEN_ONE_BY_ONE_STEPS,
      presets: getBuiltinBlueGreenPresets(organization),
      savedTemplates: loadSavedTemplates(ctx.configManager.rootDir, '.bluegreen.yaml'),
      albs: albsWithListeners,
      targetGroups: tgsRaw.map((t) => ({
        arn: t.TargetGroupArn ?? '',
        name: t.TargetGroupName ?? '',
        port: t.Port ?? 0,
        vpcId: t.VpcId ?? '',
        targetType: t.TargetType ?? '',
      })),
      vpcs,
      subnets,
      securityGroups: securityGroups.map((g) => ({
        groupId: g.GroupId ?? '',
        groupName: g.GroupName ?? '',
        vpcId: g.VpcId ?? '',
      })),
      amis: {
        'amazon-linux-2023': amisAl23,
        ubuntu: amisUbuntu,
      },
      ec2Instances: ec2Instances.map((i) => ({
        instanceId: i.InstanceId ?? '',
        name: i.Tags?.find((t) => t.Key === 'Name')?.Value ?? '-',
        instanceType: i.InstanceType ?? '',
        state: i.State?.Name ?? '',
        vpcId: i.VpcId ?? '',
      })),
      keyPairs,
      ecrRepositories: ecrRepositories.map((r) => ({
        name: r.repositoryName ?? '',
        uri: r.repositoryUri ?? '',
      })),
      instanceProfiles: instanceProfiles.map((p) => ({
        name: p.InstanceProfileName ?? '',
        arn: p.Arn ?? '',
      })),
      iamRoles: iamRoles.map((r) => ({
        name: r.RoleName ?? '',
        arn: r.Arn ?? '',
      })),
      route53Zones: route53Zones.map((z) => ({
        id: z.Id ?? '',
        name: z.Name ?? '',
      })),
    });
  }

  // 2. Save custom Blue/Green YAML template
  if (method === 'POST' && path === '/api/bluegreen/templates') {
    const body = parseJsonBody<{ templateName: string; template: Record<string, unknown> }>(
      bodyText,
    );
    const safeName = body.templateName.replace(/[^a-zA-Z0-9-_]/g, '-');
    const outPath = join(
      ctx.configManager.getPaths().blueprints,
      'applications',
      `${safeName}.bluegreen.yaml`,
    );
    writeFileSync(outPath, YAML.stringify(redactSensitiveData(body.template)), {
      encoding: 'utf8',
      mode: 0o600,
    });
    return jsonResponse(201, { ok: true, path: outPath });
  }

  // 3. Provision isolated Blue/Green AWS infrastructure (EC2 + ECR + SG + Blue/Green TGs + ALB rule + OIDC Role)
  if (method === 'POST' && path === '/api/bluegreen/provision') {
    const body = parseJsonBody<BlueGreenEc2TemplateConfig & { jobId?: string }>(bodyText);
    const tracker = ctx.logger.jobs.createTracker({
      jobId: body.jobId ?? url.searchParams.get('jobId') ?? undefined,
      title: `Blue/Green EC2 Provision: ${body.appName}`,
      category: 'bluegreen-ec2',
      stepNames: BLUEGREEN_PROVISION_STEPS,
    });
    const orchestrator = new BlueGreenEc2Orchestrator(ctx.clients, ctx.configManager);
    try {
      const result = await runLoggedApiOperation({
        ctx,
        operation: 'ProvisionBlueGreenEc2Stack',
        resourceType: 'ec2',
        resourceId: body.appName,
        changesSummary: {
          appName: body.appName,
          domainName: body.domainName,
          albArn: body.albArn,
          ecrRepo: body.ecr?.repositoryName,
          bluePort: body.blueGreen?.bluePort,
          greenPort: body.blueGreen?.greenPort,
        },
        fn: () => orchestrator.provision({ ...body, accountId: active.accountId }, tracker),
      });
      return jsonResponse(201, {
        ok: true,
        jobId: tracker.jobId,
        job: tracker.getSnapshot(),
        result,
      });
    } catch (error) {
      tracker.failJob(error);
      throw error;
    }
  }

  // 3a. Execute a single one-by-one provisioning step (inspect-alb | ecr | sg-and-iam | ec2 | target-groups | alb-rule-and-dns | oidc-and-manifest)
  if (method === 'POST' && path === '/api/bluegreen/provision-step') {
    const body = parseJsonBody<{
      jobId?: string;
      stepKey: BlueGreenStepKey;
      config: BlueGreenEc2TemplateConfig;
      state?: BlueGreenStepState;
    }>(bodyText);

    const stepMeta = BLUEGREEN_ONE_BY_ONE_STEPS.find((s) => s.key === body.stepKey);
    const tracker = ctx.logger.jobs.createTracker({
      jobId: body.jobId ?? url.searchParams.get('jobId') ?? undefined,
      title: `Blue/Green Step [${stepMeta?.label ?? body.stepKey}]: ${body.config.appName}`,
      category: 'bluegreen-ec2',
      stepNames: [stepMeta?.label ?? body.stepKey],
    });
    const orchestrator = new BlueGreenEc2Orchestrator(ctx.clients, ctx.configManager);
    try {
      const stepOut = await runLoggedApiOperation({
        ctx,
        operation: `ProvisionBlueGreenStep_${body.stepKey}`,
        resourceType: 'ec2',
        resourceId: body.config.appName,
        changesSummary: {
          stepKey: body.stepKey,
          appName: body.config.appName,
          domainName: body.config.domainName,
        },
        fn: () =>
          orchestrator.provisionStep(
            body.stepKey,
            { ...body.config, accountId: active.accountId },
            body.state ?? {},
            tracker,
          ),
      });
      return jsonResponse(200, {
        ok: true,
        jobId: tracker.jobId,
        job: tracker.getSnapshot(),
        ...stepOut,
      });
    } catch (error) {
      tracker.failJob(error);
      throw error;
    }
  }

  // 3c. Validate live Blue/Green EC2, SSM, Target Groups, ALB Rule & Domain Health
  if (method === 'POST' && path === '/api/bluegreen/validate') {
    const body = parseJsonBody<{
      jobId?: string;
      region?: string;
      domainName?: string;
      healthCheckPath?: string;
      albArn?: string;
      listenerArn?: string;
      listenerRuleArn?: string;
      ec2InstanceId?: string;
      blueTgArn?: string;
      greenTgArn?: string;
      repoUrlOrSlug?: string;
      token?: string;
      preferGhCli?: boolean;
    }>(bodyText);

    const tracker = ctx.logger.jobs.createTracker({
      jobId: body.jobId ?? url.searchParams.get('jobId') ?? undefined,
      title: `Validate Blue/Green Deployment: ${body.domainName || body.ec2InstanceId || 'stack'}`,
      category: 'bluegreen-ec2',
      stepNames: [
        'Validate EC2 Instance & SSM Agent Online Status',
        'Validate Blue & Green Target Group Health',
        'Validate Shared ALB Host-Header Listener Rule',
        'Probe Live Domain Health Endpoint',
      ],
    });
    const orchestrator = new BlueGreenEc2Orchestrator(ctx.clients, ctx.configManager);
    try {
      const report = await orchestrator.validateDeployment(
        {
          region: body.region ?? active.region,
          domainName: body.domainName,
          healthCheckPath: body.healthCheckPath,
          albArn: body.albArn,
          listenerArn: body.listenerArn,
          listenerRuleArn: body.listenerRuleArn,
          ec2InstanceId: body.ec2InstanceId,
          blueTgArn: body.blueTgArn,
          greenTgArn: body.greenTgArn,
        },
        tracker,
      );

      if (body.repoUrlOrSlug) {
        try {
          const parsed = parseGitHubRepoInput(body.repoUrlOrSlug);
          const branches = await ghClient.listBranches(
            parsed.owner,
            parsed.repo,
            body.token,
            body.preferGhCli ?? true,
          );
          report.checks.push({
            id: 'github-repo',
            label: 'GitHub Repository Reachable',
            status: branches.length > 0 ? 'pass' : 'warn',
            detail: `${parsed.owner}/${parsed.repo}: ${branches.length} branch(es) accessible (${branches.join(', ')})`,
          });
        } catch (err) {
          report.checks.push({
            id: 'github-repo',
            label: 'GitHub Repository Reachable',
            status: 'warn',
            detail: `GitHub repo check skipped/failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }

      return jsonResponse(200, {
        ok: true,
        jobId: tracker.jobId,
        job: tracker.getSnapshot(),
        report,
      });
    } catch (error) {
      tracker.failJob(error);
      throw error;
    }
  }

  // 3b. Update existing Blue/Green Target Groups, Host Rule, Weights, Health Check & DNS anytime
  if (method === 'POST' && path === '/api/bluegreen/reconfigure') {
    const body = parseJsonBody<{
      jobId?: string;
      appName: string;
      domainName: string;
      region?: string;
      albArn?: string;
      route53HostedZoneId?: string;
      ec2InstanceId?: string;
      blueTargetGroupArn: string;
      greenTargetGroupArn: string;
      listenerRuleArn: string;
      bluePort?: number;
      greenPort?: number;
      blueWeight?: number;
      greenWeight?: number;
      healthCheckPath: string;
    }>(bodyText);

    const tracker = ctx.logger.jobs.createTracker({
      jobId: body.jobId ?? url.searchParams.get('jobId') ?? undefined,
      title: `Reconfigure Blue/Green Routing: ${body.appName}`,
      category: 'bluegreen-ec2',
      stepNames: [
        'Update Blue & Green Target Group Health Checks',
        'Modify Shared ALB Host-Header & Blue/Green Weights',
        'Update Optional Route 53 Alias DNS Record',
      ],
    });
    const orchestrator = new BlueGreenEc2Orchestrator(ctx.clients, ctx.configManager);
    try {
      const result = await runLoggedApiOperation({
        ctx,
        operation: 'ReconfigureBlueGreenEc2Stack',
        resourceType: 'listener-rule',
        resourceId: body.listenerRuleArn,
        changesSummary: {
          appName: body.appName,
          domainName: body.domainName,
          healthCheckPath: body.healthCheckPath,
          blueWeight: body.blueWeight ?? 100,
          greenWeight: body.greenWeight ?? 0,
        },
        fn: () =>
          orchestrator.reconfigure(
            {
              ...body,
              region: body.region ?? active.region,
              accountId: active.accountId,
            },
            tracker,
          ),
      });
      return jsonResponse(200, {
        ok: true,
        jobId: tracker.jobId,
        job: tracker.getSnapshot(),
        result,
      });
    } catch (error) {
      tracker.failJob(error);
      throw error;
    }
  }

  // 4. GitHub CLI status
  if (method === 'GET' && path === '/api/github/status') {
    return jsonResponse(200, await ghClient.detectGhCliStatus());
  }

  // 5. GitHub Branches (selectable source & target branches)
  if (method === 'POST' && path === '/api/github/branches') {
    const body = parseJsonBody<{ repoUrlOrSlug: string; token?: string; preferGhCli?: boolean }>(
      bodyText,
    );
    const parsed = parseGitHubRepoInput(body.repoUrlOrSlug);
    const branches = await ghClient.listBranches(
      parsed.owner,
      parsed.repo,
      body.token,
      body.preferGhCli ?? true,
    );
    return jsonResponse(200, {
      owner: parsed.owner,
      repo: parsed.repo,
      suggestedBranch: parsed.suggestedBranch,
      branches,
    });
  }

  // 6. Push GitHub Secrets & Variables (via gh CLI when available, or REST API) and optional branch merge
  if (method === 'POST' && path === '/api/github/configure') {
    const body = parseJsonBody<{
      jobId?: string;
      repoUrlOrSlug: string;
      token?: string;
      preferGhCli?: boolean;
      secrets: Record<string, string>;
      variables: Record<string, string>;
      mergeBranch?: { base: string; head: string; commitMessage?: string };
    }>(bodyText);

    const parsed = parseGitHubRepoInput(body.repoUrlOrSlug);
    const stepNames = [
      `Upsert GitHub Secrets (${Object.keys(body.secrets ?? {}).length})`,
      `Upsert GitHub Variables (${Object.keys(body.variables ?? {}).length})`,
      ...(body.mergeBranch
        ? [`Merge Branch ${body.mergeBranch.head} -> ${body.mergeBranch.base}`]
        : []),
    ];
    const tracker = ctx.logger.jobs.createTracker({
      jobId: body.jobId ?? url.searchParams.get('jobId') ?? undefined,
      title: `GitHub CI/CD Configure: ${parsed.owner}/${parsed.repo}`,
      category: 'github',
      stepNames,
    });

    try {
      const result = await runLoggedApiOperation({
        ctx,
        operation: 'ConfigureGitHubDeploySecrets',
        resourceType: 'github-repo',
        resourceId: `${parsed.owner}/${parsed.repo}`,
        changesSummary: {
          secretKeys: Object.keys(body.secrets ?? {}),
          variableKeys: Object.keys(body.variables ?? {}),
          merge: body.mergeBranch ?? null,
        },
        fn: async () => {
          const secretsRes = await tracker.runStep(
            stepNames[0]!,
            () =>
              ghClient.upsertRepositorySecrets(parsed.owner, parsed.repo, body.secrets ?? {}, {
                token: body.token,
                preferGhCli: body.preferGhCli ?? true,
              }),
            (r) => `${r.updated.length} secret(s) via ${r.method}`,
          );
          const varsRes = await tracker.runStep(
            stepNames[1]!,
            () =>
              ghClient.upsertRepositoryVariables(parsed.owner, parsed.repo, body.variables ?? {}, {
                token: body.token,
                preferGhCli: body.preferGhCli ?? true,
              }),
            (r) => `${r.updated.length} variable(s) via ${r.method}`,
          );
          let mergeRes = null;
          if (body.mergeBranch) {
            mergeRes = await tracker.runStep(
              stepNames[2]!,
              () =>
                ghClient.mergeBranch({
                  owner: parsed.owner,
                  repo: parsed.repo,
                  token: body.token,
                  preferGhCli: body.preferGhCli ?? true,
                  base: body.mergeBranch!.base,
                  head: body.mergeBranch!.head,
                  commitMessage: body.mergeBranch!.commitMessage,
                }),
              (m) => m.message,
            );
          }
          tracker.completeJob(`Configured ${parsed.owner}/${parsed.repo}`);
          return { secretsRes, varsRes, mergeRes };
        },
      });

      return jsonResponse(200, {
        ok: true,
        jobId: tracker.jobId,
        job: tracker.getSnapshot(),
        ...result,
      });
    } catch (error) {
      tracker.failJob(error);
      throw error;
    }
  }

  // 7. Merge GitHub Branch (e.g. setup -> main)
  if (method === 'POST' && path === '/api/github/merge') {
    const body = parseJsonBody<{
      repoUrlOrSlug: string;
      token?: string;
      preferGhCli?: boolean;
      base: string;
      head: string;
      commitMessage?: string;
    }>(bodyText);
    const parsed = parseGitHubRepoInput(body.repoUrlOrSlug);
    const mergeRes = await runLoggedApiOperation({
      ctx,
      operation: 'MergeGitHubBranch',
      resourceType: 'github-repo',
      resourceId: `${parsed.owner}/${parsed.repo}`,
      changesSummary: { base: body.base, head: body.head },
      fn: () =>
        ghClient.mergeBranch({
          owner: parsed.owner,
          repo: parsed.repo,
          token: body.token,
          preferGhCli: body.preferGhCli ?? true,
          base: body.base,
          head: body.head,
          commitMessage: body.commitMessage,
        }),
    });
    return jsonResponse(200, { ok: true, ...mergeRes });
  }

  // 8. Bootstrap React Frontend S3 + CloudFront + Optional Domain/ACM + GitHub UI
  if (method === 'GET' && path === '/api/react-frontend/bootstrap') {
    const targetRegion = url.searchParams.get('region') || active.region;
    const s3Mgr = new S3Manager((r) => ctx.clients.s3(r));
    const cfMgr = new CloudFrontManager(ctx.clients.cloudFront());
    const acmUsEast1Mgr = new AcmManager(ctx.clients.acm('us-east-1'), 'us-east-1');
    const r53Mgr = new Route53Manager(ctx.clients.route53());
    const iamDisc = new IamDiscovery(ctx.clients.iam());

    const [ghCliStatus, s3Buckets, distributions, usEast1Certs, route53Zones, iamRoles] =
      await Promise.all([
        ghClient.detectGhCliStatus().catch(() => ({ installed: false, authenticated: false })),
        s3Mgr.listBuckets().catch(() => []),
        cfMgr.listDistributions().catch(() => []),
        acmUsEast1Mgr.listCertificates().catch(() => []),
        r53Mgr.listHostedZones().catch(() => []),
        iamDisc.listRoles().catch(() => []),
      ]);

    const organization = resolveOrgDefaults(ctx.configManager.loadSettings().organization);
    return jsonResponse(200, {
      session: { accountId: active.accountId, region: targetRegion, arn: active.arn },
      organization,
      ghCliStatus,
      presets: getBuiltinReactFrontendPresets(organization),
      savedTemplates: loadSavedTemplates(ctx.configManager.rootDir, '.frontend.yaml'),
      regions: COMMON_AWS_REGIONS.map((r) => r.code),
      oneByOneSteps: REACT_FRONTEND_ONE_BY_ONE_STEPS,
      s3Buckets: s3Buckets.map((b) => ({
        name: b.name,
        region: b.region ?? active.region,
      })),
      cloudFrontDistributions: distributions.map((d) => ({
        id: d.Id ?? '',
        domainName: d.DomainName ?? '',
        status: d.Status ?? '',
        aliases: d.Aliases?.Items ?? [],
      })),
      usEast1Certificates: usEast1Certs.map((c) => ({
        arn: c.CertificateArn ?? '',
        domainName: c.DomainName ?? '',
        status: c.Status ?? '',
      })),
      route53Zones: route53Zones.map((z) => ({
        id: z.Id ?? '',
        name: z.Name ?? '',
      })),
      iamRoles: iamRoles.map((r) => ({
        name: r.RoleName ?? '',
        arn: r.Arn ?? '',
      })),
    });
  }

  // 9. Save React Frontend YAML template (never persists API keys or GitHub tokens)
  if (method === 'POST' && path === '/api/react-frontend/templates') {
    const body = parseJsonBody<{ templateName: string; template: Record<string, unknown> }>(
      bodyText,
    );
    const safeName = body.templateName.replace(/[^a-zA-Z0-9-_]/g, '-');
    const outPath = join(
      ctx.configManager.getPaths().blueprints,
      'applications',
      `${safeName}.frontend.yaml`,
    );
    writeFileSync(outPath, YAML.stringify(redactSensitiveData(body.template)), {
      encoding: 'utf8',
      mode: 0o600,
    });
    ctx.logger.info(`Saved reusable React frontend template: ${safeName}.frontend.yaml`);
    return jsonResponse(201, { ok: true, path: outPath });
  }

  // 10. Provision React Frontend S3 (private + OAC) + CloudFront + Optional Domain/ACM + OIDC Role
  if (method === 'POST' && path === '/api/react-frontend/provision') {
    const body = parseJsonBody<ReactFrontendTemplateConfig & { jobId?: string }>(bodyText);
    const tracker = ctx.logger.jobs.createTracker({
      jobId: body.jobId ?? url.searchParams.get('jobId') ?? undefined,
      title: `React Frontend Provision: ${body.appName}`,
      category: 'react-frontend',
      stepNames: REACT_FRONTEND_PROVISION_STEPS,
    });
    const orchestrator = new ReactFrontendOrchestrator(ctx.clients, ctx.configManager);
    try {
      const result = await runLoggedApiOperation({
        ctx,
        operation: 'ProvisionReactFrontendStack',
        resourceType: 's3',
        resourceId: body.s3?.bucketName ?? body.appName,
        changesSummary: {
          appName: body.appName,
          region: body.region,
          s3BucketName: body.s3?.bucketName,
          existingDistributionId: body.cloudFront?.existingDistributionId ?? null,
          domainEnabled: body.domain?.enabled ?? false,
          hostname: body.domain?.hostname ?? null,
          certificateMode: body.domain?.certificateMode ?? 'none',
        },
        fn: () => orchestrator.provision({ ...body, accountId: active.accountId }, tracker),
      });
      return jsonResponse(201, {
        ok: true,
        jobId: tracker.jobId,
        job: tracker.getSnapshot(),
        result,
      });
    } catch (error) {
      tracker.failJob(error);
      throw error;
    }
  }

  // 10a. Execute a single one-by-one React Frontend step (s3 | acm-cert | cloudfront | s3-policy | route53-dns | oidc-and-manifest)
  if (method === 'POST' && path === '/api/react-frontend/provision-step') {
    const body = parseJsonBody<{
      jobId?: string;
      stepKey: ReactFrontendStepKey;
      config: ReactFrontendTemplateConfig;
      state?: ReactFrontendStepState;
    }>(bodyText);

    const stepMeta = REACT_FRONTEND_ONE_BY_ONE_STEPS.find((s) => s.key === body.stepKey);
    const tracker = ctx.logger.jobs.createTracker({
      jobId: body.jobId ?? url.searchParams.get('jobId') ?? undefined,
      title: `React Step [${stepMeta?.label ?? body.stepKey}]: ${body.config.appName}`,
      category: 'react-frontend',
      stepNames: [stepMeta?.label ?? body.stepKey],
    });
    const orchestrator = new ReactFrontendOrchestrator(ctx.clients, ctx.configManager);
    try {
      const stepOut = await runLoggedApiOperation({
        ctx,
        operation: `ProvisionReactFrontendStep_${body.stepKey}`,
        resourceType: 's3',
        resourceId: body.config.s3?.bucketName ?? body.config.appName,
        changesSummary: {
          stepKey: body.stepKey,
          appName: body.config.appName,
          region: body.config.region,
          s3BucketName: body.config.s3?.bucketName,
        },
        fn: () =>
          orchestrator.provisionStep(
            body.stepKey,
            { ...body.config, accountId: active.accountId },
            body.state ?? {},
            tracker,
          ),
      });
      return jsonResponse(200, {
        ok: true,
        jobId: tracker.jobId,
        job: tracker.getSnapshot(),
        ...stepOut,
      });
    } catch (error) {
      tracker.failJob(error);
      throw error;
    }
  }

  // 10b. Validate live React Frontend S3 OAC Policy, CloudFront, ACM, GitHub & HTTPS
  if (method === 'POST' && path === '/api/react-frontend/validate') {
    const body = parseJsonBody<{
      jobId?: string;
      region?: string;
      bucketName?: string;
      distributionId?: string;
      domainName?: string;
      acmCertificateArn?: string;
      repoUrlOrSlug?: string;
      token?: string;
      preferGhCli?: boolean;
    }>(bodyText);

    const tracker = ctx.logger.jobs.createTracker({
      jobId: body.jobId ?? url.searchParams.get('jobId') ?? undefined,
      title: `Validate React Frontend: ${body.domainName || body.bucketName || 'app'}`,
      category: 'react-frontend',
      stepNames: [
        'Validate Private S3 Bucket & OAC Policy',
        'Validate CloudFront Distribution & OAC',
        ...(body.acmCertificateArn ? ['Validate us-east-1 ACM Certificate'] : []),
        'Probe Frontend URL Availability',
      ],
    });
    const orchestrator = new ReactFrontendOrchestrator(ctx.clients, ctx.configManager);
    try {
      const report = await orchestrator.validateDeployment(
        {
          region: body.region ?? active.region,
          bucketName: body.bucketName,
          distributionId: body.distributionId,
          domainName: body.domainName,
          acmCertificateArn: body.acmCertificateArn,
        },
        tracker,
      );
      if (body.repoUrlOrSlug) {
        try {
          const parsed = parseGitHubRepoInput(body.repoUrlOrSlug);
          const branches = await ghClient.listBranches(
            parsed.owner,
            parsed.repo,
            body.token,
            body.preferGhCli ?? true,
          );
          report.checks.push({
            id: 'github-repo',
            label: 'GitHub Repository Reachable',
            status: branches.length > 0 ? 'pass' : 'warn',
            detail: `${parsed.owner}/${parsed.repo}: ${branches.length} branch(es) accessible (${branches.join(', ')})`,
          });
        } catch (err) {
          report.checks.push({
            id: 'github-repo',
            label: 'GitHub Repository Reachable',
            status: 'warn',
            detail: `GitHub repo check skipped/failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
      return jsonResponse(200, {
        ok: true,
        jobId: tracker.jobId,
        job: tracker.getSnapshot(),
        report,
      });
    } catch (error) {
      tracker.failJob(error);
      throw error;
    }
  }

  // 11. Reconfigure existing CloudFront distribution domain, us-east-1 ACM certificate, SPA fallback & Route 53 anytime
  if (method === 'POST' && path === '/api/react-frontend/update-distribution') {
    const body = parseJsonBody<{
      jobId?: string;
      appName?: string;
      region?: string;
      distributionId: string;
      s3BucketName?: string;
      spaRoutingFallback: boolean;
      domain: ReactFrontendTemplateConfig['domain'];
    }>(bodyText);

    const tracker = ctx.logger.jobs.createTracker({
      jobId: body.jobId ?? url.searchParams.get('jobId') ?? undefined,
      title: `Update CloudFront Distribution: ${body.distributionId}`,
      category: 'react-frontend',
      stepNames: [
        'Resolve / Validate or Request us-east-1 ACM Certificate',
        'Update CloudFront Distribution Domain, Certificate & SPA Config',
        'Update Bucket OAC Policy & Custom Domain DNS',
      ],
    });
    const orchestrator = new ReactFrontendOrchestrator(ctx.clients, ctx.configManager);
    try {
      const result = await runLoggedApiOperation({
        ctx,
        operation: 'UpdateReactFrontendDistribution',
        resourceType: 'cloudfront',
        resourceId: body.distributionId,
        changesSummary: {
          distributionId: body.distributionId,
          domainEnabled: body.domain?.enabled ?? false,
          hostname: body.domain?.hostname ?? null,
          certificateMode: body.domain?.certificateMode ?? 'none',
          spaRoutingFallback: body.spaRoutingFallback,
        },
        fn: () =>
          orchestrator.updateDistributionDomainAndCert(
            {
              ...body,
              region: body.region ?? active.region,
              accountId: active.accountId,
            },
            tracker,
          ),
      });
      return jsonResponse(200, {
        ok: true,
        jobId: tracker.jobId,
        job: tracker.getSnapshot(),
        result,
      });
    } catch (error) {
      tracker.failJob(error);
      throw error;
    }
  }

  return null;
}
