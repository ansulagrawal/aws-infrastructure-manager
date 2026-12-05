import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import {
  ApiContext,
  ApiResponse,
  jsonResponse,
  parseJsonBody,
  runLoggedApiOperation,
} from './api-helpers.js';
import {
  BUILTIN_BLUEGREEN_PRESETS,
  BlueGreenEc2Orchestrator,
  BlueGreenEc2TemplateConfig,
} from '../deployments/bluegreen-ec2/bluegreen-ec2-orchestrator.js';
import {
  GitHubIntegrationClient,
  parseGitHubRepoInput,
} from '../integrations/github-client.js';
import { AlbManager, suggestNextAvailablePriority } from '../resources/alb/alb-manager.js';
import { TargetGroupManager } from '../resources/target-groups/target-group-manager.js';
import { VpcManager } from '../networking/vpc-manager.js';
import { SubnetManager } from '../networking/subnet-manager.js';
import { SecurityGroupManager } from '../networking/security-group-manager.js';
import { Ec2Manager } from '../resources/ec2/ec2-manager.js';
import { EcrManager } from '../resources/ecr/ecr-manager.js';
import { IamDiscovery } from '../permissions/iam-discovery.js';
import { Route53Manager } from '../resources/route53/route53-manager.js';
import { S3Manager } from '../resources/s3/s3-manager.js';
import { CloudFrontManager } from '../resources/cloudfront/cloudfront-manager.js';
import { AcmManager } from '../resources/acm/acm-manager.js';
import {
  BUILTIN_REACT_FRONTEND_PRESETS,
  ReactFrontendOrchestrator,
  ReactFrontendTemplateConfig,
} from '../deployments/react-frontend/react-s3-cloudfront-orchestrator.js';
import { redactSensitiveData } from '../utils/validation.js';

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
    const albMgr = new AlbManager(ctx.clients.elbv2());
    const tgMgr = new TargetGroupManager(ctx.clients.elbv2());
    const vpcMgr = new VpcManager(ctx.clients.ec2());
    const subnetMgr = new SubnetManager(ctx.clients.ec2());
    const sgMgr = new SecurityGroupManager(ctx.clients.ec2());
    const ec2Mgr = new Ec2Manager(ctx.clients.ec2());
    const ecrMgr = new EcrManager(ctx.clients.ecr());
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
            };
          }),
        };
      }),
    );

    return jsonResponse(200, {
      session: { accountId: active.accountId, region: active.region, arn: active.arn },
      ghCliStatus,
      presets: BUILTIN_BLUEGREEN_PRESETS,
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
    const body = parseJsonBody<{ templateName: string; template: Record<string, unknown> }>(bodyText);
    const safeName = body.templateName.replace(/[^a-zA-Z0-9-_]/g, '-');
    const outPath = join(ctx.configManager.getPaths().blueprints, 'applications', `${safeName}.bluegreen.yaml`);
    writeFileSync(outPath, YAML.stringify(redactSensitiveData(body.template)), { encoding: 'utf8', mode: 0o600 });
    return jsonResponse(201, { ok: true, path: outPath });
  }

  // 3. Provision isolated Blue/Green AWS infrastructure (EC2 + ECR + SG + Blue/Green TGs + ALB rule + OIDC Role)
  if (method === 'POST' && path === '/api/bluegreen/provision') {
    const body = parseJsonBody<BlueGreenEc2TemplateConfig>(bodyText);
    const orchestrator = new BlueGreenEc2Orchestrator(ctx.clients, ctx.configManager);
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
      fn: () => orchestrator.provision({ ...body, accountId: active.accountId }),
    });
    return jsonResponse(201, { ok: true, result });
  }

  // 4. GitHub CLI status
  if (method === 'GET' && path === '/api/github/status') {
    return jsonResponse(200, await ghClient.detectGhCliStatus());
  }

  // 5. GitHub Branches (selectable source & target branches)
  if (method === 'POST' && path === '/api/github/branches') {
    const body = parseJsonBody<{ repoUrlOrSlug: string; token?: string; preferGhCli?: boolean }>(bodyText);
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
      repoUrlOrSlug: string;
      token?: string;
      preferGhCli?: boolean;
      secrets: Record<string, string>;
      variables: Record<string, string>;
      mergeBranch?: { base: string; head: string; commitMessage?: string };
    }>(bodyText);

    const parsed = parseGitHubRepoInput(body.repoUrlOrSlug);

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
        const secretsRes = await ghClient.upsertRepositorySecrets(
          parsed.owner,
          parsed.repo,
          body.secrets ?? {},
          { token: body.token, preferGhCli: body.preferGhCli ?? true },
        );
        const varsRes = await ghClient.upsertRepositoryVariables(
          parsed.owner,
          parsed.repo,
          body.variables ?? {},
          { token: body.token, preferGhCli: body.preferGhCli ?? true },
        );
        let mergeRes = null;
        if (body.mergeBranch) {
          mergeRes = await ghClient.mergeBranch({
            owner: parsed.owner,
            repo: parsed.repo,
            token: body.token,
            preferGhCli: body.preferGhCli ?? true,
            base: body.mergeBranch.base,
            head: body.mergeBranch.head,
            commitMessage: body.mergeBranch.commitMessage,
          });
        }
        return { secretsRes, varsRes, mergeRes };
      },
    });

    return jsonResponse(200, { ok: true, ...result });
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

    return jsonResponse(200, {
      session: { accountId: active.accountId, region: active.region, arn: active.arn },
      ghCliStatus,
      presets: BUILTIN_REACT_FRONTEND_PRESETS,
      savedTemplates: loadSavedTemplates(ctx.configManager.rootDir, '.frontend.yaml'),
      regions: [
        'ap-south-1',
        'us-east-1',
        'us-west-2',
        'eu-west-1',
        'eu-central-1',
        'ap-southeast-1',
      ],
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
    const body = parseJsonBody<{ templateName: string; template: Record<string, unknown> }>(bodyText);
    const safeName = body.templateName.replace(/[^a-zA-Z0-9-_]/g, '-');
    const outPath = join(ctx.configManager.getPaths().blueprints, 'applications', `${safeName}.frontend.yaml`);
    writeFileSync(outPath, YAML.stringify(redactSensitiveData(body.template)), { encoding: 'utf8', mode: 0o600 });
    return jsonResponse(201, { ok: true, path: outPath });
  }

  // 10. Provision React Frontend S3 (private + OAC) + CloudFront + Optional Domain/ACM + OIDC Role
  if (method === 'POST' && path === '/api/react-frontend/provision') {
    const body = parseJsonBody<ReactFrontendTemplateConfig>(bodyText);
    const orchestrator = new ReactFrontendOrchestrator(ctx.clients, ctx.configManager);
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
      fn: () => orchestrator.provision({ ...body, accountId: active.accountId }),
    });
    return jsonResponse(201, { ok: true, result });
  }

  return null;
}
