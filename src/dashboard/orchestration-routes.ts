import { randomUUID } from 'node:crypto';
import YAML from 'yaml';
import { InfrastructureDiscovery } from '../aws/discovery/infrastructure-discovery.js';
import { CostEstimator } from '../aws/providers/cost-estimator.js';
import { resolveOrgDefaults } from '../config/org-defaults.js';
import {
  type ApplicationBlueprint,
  applicationBlueprintSchema,
  type ManagedResourceRef,
} from '../config/schemas/index.js';
import { ChangePlanner } from '../core/change-planner.js';
import { DeletionSafetyEngine } from '../core/deletion-engine.js';
import {
  buildBlueprintDependencyGraph,
  createDeploymentManifest,
} from '../deployments/stack-planner.js';
import { SubnetManager } from '../networking/subnet-manager.js';
import { ChangeSetManager } from '../orchestration/change-set-manager.js';
import { StackManager } from '../orchestration/stack-manager.js';
import { generateApplicationStackTemplate } from '../orchestration/templates/application-stack-template.js';
import { AlbManager } from '../resources/alb/alb-manager.js';
import { Ec2Manager } from '../resources/ec2/ec2-manager.js';
import { RdsManager } from '../resources/rds/rds-manager.js';
import { S3Manager } from '../resources/s3/s3-manager.js';
import { parseWithSchema } from '../utils/validation.js';
import {
  type ApiContext,
  type ApiResponse,
  assertDestructiveApiConfirmation,
  getOptionalSessionState,
  jsonResponse,
  parseJsonBody,
  runLoggedApiOperation,
} from './api-helpers.js';

export async function handleOrchestrationApiRoute(
  ctx: ApiContext,
  method: string,
  url: URL,
  bodyText: string,
): Promise<ApiResponse | null> {
  const path = url.pathname;
  const sessionState = getOptionalSessionState(ctx.session);

  // ---------------- Session Profiles & Settings (Available before & after login) ----------------
  if (method === 'GET' && path === '/api/profiles') {
    const profiles = await ctx.session.credentialsManager.discoverProfiles();
    return jsonResponse(200, {
      authenticated: Boolean(sessionState),
      currentProfile: sessionState?.profileName ?? null,
      currentAccountId: sessionState?.accountId ?? null,
      currentRegion: sessionState?.region ?? ctx.session.regionManager.getRegion(),
      authMethod: sessionState?.authMethod ?? null,
      profiles,
    });
  }

  if (method === 'POST' && path === '/api/session/profile') {
    const body = parseJsonBody<{
      profileName?: string;
      useDefaultChain?: boolean;
      region?: string;
      allowAccountSwitch?: boolean;
    }>(bodyText);
    const fallbackRegion =
      body.region ?? sessionState?.region ?? ctx.session.regionManager.getRegion();
    const resolution =
      body.useDefaultChain || !body.profileName
        ? ctx.session.credentialsManager.createDefaultProvider(fallbackRegion)
        : await ctx.session.credentialsManager.createProfileProvider(
            body.profileName,
            fallbackRegion,
          );
    const nextState = await ctx.session.activate(resolution, {
      region: body.region ?? resolution.inferredRegion ?? fallbackRegion,
      allowAccountSwitch: !sessionState || Boolean(body.allowAccountSwitch),
    });
    ctx.logger.info(`Authenticated AWS session (${nextState.accountId} in ${nextState.region})`, {
      profileName: nextState.profileName,
      authMethod: nextState.authMethod,
    });
    return jsonResponse(200, {
      ok: true,
      session: {
        accountId: nextState.accountId,
        arn: nextState.arn,
        region: nextState.region,
        profileName: nextState.profileName,
        authMethod: nextState.authMethod,
      },
    });
  }

  if (method === 'POST' && path === '/api/session/credentials') {
    const body = parseJsonBody<{
      accessKeyId: string;
      secretAccessKey: string;
      sessionToken?: string;
      region?: string;
      allowAccountSwitch?: boolean;
    }>(bodyText);
    const fallbackRegion =
      body.region ?? sessionState?.region ?? ctx.session.regionManager.getRegion();
    const resolution = ctx.session.credentialsManager.setInMemoryTemporaryCredentials({
      accessKeyId: body.accessKeyId,
      secretAccessKey: body.secretAccessKey,
      sessionToken: body.sessionToken,
    });
    const nextState = await ctx.session.activate(resolution, {
      region: fallbackRegion,
      allowAccountSwitch: !sessionState || Boolean(body.allowAccountSwitch),
    });
    ctx.logger.info(
      `Authenticated AWS temporary session (${nextState.accountId} in ${nextState.region})`,
    );
    return jsonResponse(200, {
      ok: true,
      session: {
        accountId: nextState.accountId,
        arn: nextState.arn,
        region: nextState.region,
        authMethod: nextState.authMethod,
      },
    });
  }

  if (method === 'GET' && path === '/api/settings') {
    const settings = ctx.configManager.loadSettings();
    return jsonResponse(200, {
      settings,
      organization: resolveOrgDefaults(settings.organization),
      defaults: ctx.configManager.loadDefaults(),
      configDir: ctx.configManager.rootDir,
    });
  }

  if (method === 'POST' && path === '/api/settings') {
    const body = parseJsonBody<Record<string, unknown>>(bodyText);
    const current = ctx.configManager.loadSettings();
    const updated = {
      ...current,
      ...body,
      blueGreenDefaults: {
        ...current.blueGreenDefaults,
        ...((body['blueGreenDefaults'] as Record<string, unknown>) ?? {}),
      },
      reactFrontendDefaults: {
        ...current.reactFrontendDefaults,
        ...((body['reactFrontendDefaults'] as Record<string, unknown>) ?? {}),
      },
      organization: body['organization']
        ? {
            ...(current.organization ?? {}),
            ...(body['organization'] as Record<string, unknown>),
          }
        : current.organization,
    };
    ctx.configManager.saveSettings(updated);
    const saved = ctx.configManager.loadSettings();
    ctx.logger.setLevel(saved.logLevel);
    ctx.logger.setConsoleLogging(saved.consoleLogging);
    ctx.logger.info('Runtime settings updated', {
      logLevel: saved.logLevel,
      consoleLogging: saved.consoleLogging,
      defaultRegion: saved.defaultRegion,
      defaultEnvironment: saved.defaultEnvironment,
    });
    return jsonResponse(200, { ok: true, settings: saved });
  }

  if (method === 'POST' && path === '/api/settings/defaults') {
    const body = parseJsonBody<Record<string, unknown>>(bodyText);
    const current = ctx.configManager.loadDefaults();
    const updated = { ...current, ...body };
    ctx.configManager.saveDefaults(updated);
    ctx.logger.info('Infrastructure defaults updated');
    return jsonResponse(200, { ok: true, defaults: ctx.configManager.loadDefaults() });
  }

  // All resource orchestration & AWS inspection routes below require an active session
  const active = ctx.session.requireActive();

  // ---------------- Blueprints & Complete Stack Orchestration ----------------
  if (method === 'GET' && path === '/api/blueprints') {
    const names = ctx.blueprintManager.listBlueprints('applications');
    return jsonResponse(200, { blueprints: names });
  }

  if (method === 'POST' && path === '/api/blueprints') {
    const body = parseJsonBody<{ name?: string; blueprint?: unknown; yamlText?: string }>(bodyText);
    const rawObj = body.yamlText ? YAML.parse(body.yamlText) : body.blueprint;
    const validated = parseWithSchema(applicationBlueprintSchema, rawObj, 'application blueprint');
    const name = body.name || validated.application.name;
    const savedPath = ctx.blueprintManager.saveApplicationBlueprint(name, validated);
    return jsonResponse(201, { ok: true, name, path: savedPath, blueprint: validated });
  }

  if (method === 'POST' && path === '/api/blueprints/validate') {
    const body = parseJsonBody<{
      blueprint?: unknown;
      yamlText?: string;
      existing?: Record<string, unknown>;
    }>(bodyText);
    const rawObj = body.yamlText ? YAML.parse(body.yamlText) : body.blueprint;
    const validated = parseWithSchema(applicationBlueprintSchema, rawObj, 'application blueprint');
    const existing = (body.existing ?? {}) as Parameters<typeof buildBlueprintDependencyGraph>[1];
    const graph = buildBlueprintDependencyGraph(validated, existing);
    const cfn = generateApplicationStackTemplate({
      blueprint: validated,
      existing,
      availabilityZones: [`${validated.application.region}a`, `${validated.application.region}b`],
    });
    const estimator = new CostEstimator(ctx.clients.pricing());
    const costReport = await estimator.estimateBlueprintDeployment(validated);
    return jsonResponse(200, {
      ok: true,
      blueprint: validated,
      dependencyPlanText: graph.renderAsciiPlan(),
      dependencyNodes: graph.getCreationOrder(),
      costReport,
      templatePreview: cfn.template,
    });
  }

  const bpMatch = path.match(/^\/api\/blueprints\/([^/]+)$/);
  if (bpMatch && method === 'GET') {
    const name = decodeURIComponent(bpMatch[1]!);
    const bp = ctx.blueprintManager.loadApplicationBlueprint(name);
    return jsonResponse(200, { name, blueprint: bp, yaml: YAML.stringify(bp) });
  }

  const bpActionMatch = path.match(/^\/api\/blueprints\/([^/]+)\/(preview-changeset|deploy)$/);
  if (bpActionMatch && method === 'POST') {
    const name = decodeURIComponent(bpActionMatch[1]!);
    const action = bpActionMatch[2]!;
    const body = parseJsonBody<{
      blueprint?: ApplicationBlueprint;
      existing?: Parameters<typeof buildBlueprintDependencyGraph>[1];
      changeSetName?: string;
    }>(bodyText);

    const bp = body.blueprint
      ? parseWithSchema(applicationBlueprintSchema, body.blueprint, name)
      : ctx.blueprintManager.loadApplicationBlueprint(name);

    const existing = body.existing ?? {
      vpcId: bp.network.vpcId,
      publicSubnetIds: bp.network.publicSubnetIds,
      privateAppSubnetIds: bp.network.privateAppSubnetIds,
      privateDbSubnetIds: bp.network.privateDbSubnetIds,
      ecsClusterName: bp.compute.clusterName,
      albArn: bp.network.alb?.existingAlbArn,
    };

    const azs = await new SubnetManager(ctx.clients.ec2(bp.application.region))
      .listAvailabilityZones()
      .catch(() => [`${bp.application.region}a`, `${bp.application.region}b`]);

    const cfn = generateApplicationStackTemplate({
      blueprint: bp,
      existing,
      availabilityZones: azs,
    });
    const stackName = `aws-infra-${bp.application.name}-${bp.application.environment}`.replace(
      /[^a-zA-Z0-9-]/g,
      '-',
    );
    const stackMgr = new StackManager(ctx.clients.cloudFormation(bp.application.region));
    const csMgr = new ChangeSetManager(ctx.clients.cloudFormation(bp.application.region));

    if (action === 'preview-changeset') {
      const existingStack = await stackMgr.describeStack(stackName);
      const csType = existingStack ? 'UPDATE' : 'CREATE';
      const csName = `web-cs-${Date.now()}`;
      const preview = await csMgr.createAndDescribeChangeSet({
        stackName,
        changeSetName: csName,
        changeSetType: csType,
        templateBody: cfn.templateBody,
        parameters: cfn.parameters,
        tags: { Application: bp.application.name, Environment: bp.application.environment },
      });
      return jsonResponse(200, { ok: true, stackName, changeSetType: csType, preview });
    }

    if (action === 'deploy') {
      const tracker = ctx.logger.jobs.createTracker({
        jobId: url.searchParams.get('jobId') || undefined,
        title: `CloudFormation Deploy: ${stackName}`,
        category: 'cloudformation',
        stepNames: [
          'Check Existing CloudFormation Stack',
          'Create / Validate Change Set',
          'Execute Change Set & Save Manifest',
        ],
      });

      const existingStack = await tracker.runStep(
        'Check Existing CloudFormation Stack',
        () => stackMgr.describeStack(stackName),
        (s) => (s ? `UPDATE ${stackName}` : `CREATE ${stackName}`),
      );
      const csType = existingStack ? 'UPDATE' : 'CREATE';
      const csName = body.changeSetName ?? `web-deploy-${Date.now()}`;

      await tracker.runStep(
        'Create / Validate Change Set',
        async () => {
          if (!body.changeSetName) {
            await csMgr.createAndDescribeChangeSet({
              stackName,
              changeSetName: csName,
              changeSetType: csType,
              templateBody: cfn.templateBody,
              parameters: cfn.parameters,
            });
          }
          return csName;
        },
        (id) => `ChangeSet=${id} (${csType})`,
      );

      await tracker.runStep(
        'Execute Change Set & Save Manifest',
        async () => {
          await runLoggedApiOperation({
            ctx,
            operation: csType === 'CREATE' ? 'DeployApplicationStack' : 'UpdateApplicationStack',
            resourceType: 'cloudformation-stack',
            resourceId: stackName,
            changesSummary: { blueprint: bp.application, stackName },
            fn: () => csMgr.executeChangeSet(stackName, csName),
          });
          ctx.blueprintManager.saveApplicationBlueprint(name, bp);
          const manifest = createDeploymentManifest({
            blueprint: bp,
            accountId: active.accountId,
            stackName,
            orchestrationMode: 'cloudformation',
            resources: [],
            endpoints: {},
            status: 'deploying',
          });
          ctx.configManager.saveDeployment(manifest);
          return manifest.deploymentId;
        },
        (id) => `Manifest=${id}`,
      );

      const job = tracker.completeJob(`Started ${csType} on ${stackName}`);
      return jsonResponse(202, {
        ok: true,
        stackName,
        changeSetName: csName,
        status: 'executing',
        jobId: job.jobId,
        job,
      });
    }
  }

  // ---------------- Discovery & Import ----------------
  if (method === 'GET' && path === '/api/discovery') {
    const typesParam = url.searchParams.get('types');
    const q = url.searchParams.get('q') || undefined;
    const types = typesParam
      ? (typesParam.split(',').filter(Boolean) as Array<ManagedResourceRef['type']>)
      : undefined;
    const discovery = new InfrastructureDiscovery(ctx.clients, active.region);
    const resources = await discovery.discoverAll({ resourceTypes: types, nameContains: q });
    return jsonResponse(200, { resources });
  }

  if (method === 'GET' && path === '/api/discovery/relationships') {
    const discovery = new InfrastructureDiscovery(ctx.clients, active.region);
    const relationships = await discovery.discoverApplicationRelationships();
    return jsonResponse(200, { relationships });
  }

  if (method === 'POST' && path === '/api/deployments/import') {
    const body = parseJsonBody<{
      applicationName: string;
      environment: 'development' | 'staging' | 'production' | 'sandbox';
      resources: Array<{
        id: string;
        arn?: string;
        name?: string;
        type: ManagedResourceRef['type'];
      }>;
    }>(bodyText);
    const now = new Date().toISOString();
    const manifestPath = ctx.configManager.saveDeployment({
      version: '1.0',
      deploymentId: randomUUID(),
      applicationName: body.applicationName,
      environment: body.environment,
      accountId: active.accountId,
      region: active.region,
      orchestrationMode: 'direct-sdk',
      status: 'deployed',
      createdAt: now,
      updatedAt: now,
      resources: body.resources.map((r) => ({
        ...r,
        ownership: 'reused-external',
        shared: false,
        region: active.region,
      })),
      endpoints: {},
      tags: { Imported: 'true', ManagedBy: 'aws-infrastructure-manager' },
    });
    return jsonResponse(201, { ok: true, path: manifestPath });
  }

  // ---------------- Deployments, Change Plan, Reconcile, Stacks, Safe Deletion ----------------
  if (method === 'GET' && path === '/api/deployments') {
    return jsonResponse(200, { deployments: ctx.configManager.listDeployments() });
  }

  if (method === 'POST' && path === '/api/change-plan') {
    const body = parseJsonBody<{ current: unknown; desired: unknown }>(bodyText);
    const planner = new ChangePlanner();
    const changes = planner.planDiff(body.current, body.desired);
    return jsonResponse(200, { changes, summary: planner.summarizePlan(changes) });
  }

  if (method === 'POST' && path === '/api/deployments/reconcile') {
    const body = parseJsonBody<{ environment: string; applicationName: string }>(bodyText);
    const manifest = ctx.configManager.loadDeployment(body.environment, body.applicationName);
    if (!manifest) return jsonResponse(404, { ok: false, error: 'Deployment manifest not found.' });

    const ec2Mgr = new Ec2Manager(ctx.clients.ec2(manifest.region));
    const rdsMgr = new RdsManager(ctx.clients.rds(manifest.region));
    const s3Mgr = new S3Manager((r) => ctx.clients.s3(r));
    const albMgr = new AlbManager(ctx.clients.elbv2(manifest.region));
    const stackMgr = new StackManager(ctx.clients.cloudFormation(manifest.region));

    const results: Array<{ type: string; id: string; ownership: string; liveStatus: string }> = [];
    if (manifest.stackName) {
      const st = await stackMgr.describeStack(manifest.stackName).catch(() => null);
      results.push({
        type: 'cloudformation-stack',
        id: manifest.stackName,
        ownership: 'cloudformation-managed',
        liveStatus: st ? (st.StackStatus ?? 'EXISTS') : 'MISSING',
      });
    }
    for (const res of manifest.resources) {
      let liveStatus = 'TRACKED';
      try {
        if (res.type === 'ec2')
          liveStatus = (await ec2Mgr.inspectInstance(res.id)).instance.State?.Name ?? 'unknown';
        else if (res.type === 'rds')
          liveStatus = (await rdsMgr.getInstance(res.id))?.DBInstanceStatus ?? 'MISSING';
        else if (res.type === 's3')
          liveStatus = `exists (${(await s3Mgr.inspectBucket(res.id)).region})`;
        else if (res.type === 'alb')
          liveStatus =
            (await albMgr.inspectLoadBalancer(res.id)).loadBalancer.State?.Code ?? 'active';
      } catch {
        liveStatus = 'MISSING / INACCESSIBLE';
      }
      results.push({ type: res.type, id: res.id, ownership: res.ownership, liveStatus });
    }
    return jsonResponse(200, { manifest, reconciliation: results });
  }

  if (method === 'POST' && path === '/api/deployments/delete-plan') {
    const body = parseJsonBody<{ environment: string; applicationName: string }>(bodyText);
    const manifest = ctx.configManager.loadDeployment(body.environment, body.applicationName);
    if (!manifest) return jsonResponse(404, { ok: false, error: 'Deployment manifest not found.' });

    const safety = new DeletionSafetyEngine(ctx.configManager);
    const analysis = safety.analyzeManifestDeletion(manifest);
    const stackMgr = new StackManager(ctx.clients.cloudFormation(manifest.region));
    const stackResources = manifest.stackName
      ? await stackMgr.listStackResources(manifest.stackName).catch(() => [])
      : [];

    return jsonResponse(200, { manifest, analysis, stackResources });
  }

  if (method === 'DELETE' && path === '/api/deployments') {
    const body = parseJsonBody<{
      environment: string;
      applicationName: string;
      mode: 'delete-stack' | 'untrack-only';
      retainLogicalIds?: string[];
      confirmAccountId?: string;
      confirmText?: string;
    }>(bodyText);

    const manifest = ctx.configManager.loadDeployment(body.environment, body.applicationName);
    if (!manifest) return jsonResponse(404, { ok: false, error: 'Deployment manifest not found.' });

    const expectedConfirm = manifest.stackName ?? manifest.applicationName;
    await assertDestructiveApiConfirmation({
      ctx,
      body,
      expectedText: expectedConfirm,
      actionLabel: body.mode === 'untrack-only' ? 'Untrack Deployment' : 'Delete Application Stack',
    });

    const safety = new DeletionSafetyEngine(ctx.configManager);
    const analysis = safety.analyzeManifestDeletion(manifest);

    if (body.mode === 'delete-stack' && manifest.stackName) {
      const stackMgr = new StackManager(ctx.clients.cloudFormation(manifest.region));
      await runLoggedApiOperation({
        ctx,
        operation: 'DeleteApplicationStack',
        resourceType: 'cloudformation-stack',
        resourceId: manifest.stackName,
        changesSummary: { retainLogicalIds: body.retainLogicalIds },
        fn: () => stackMgr.deleteStack(manifest.stackName!, body.retainLogicalIds),
      });
    }

    ctx.configManager.saveDeployment({
      ...manifest,
      status: 'deleted',
      updatedAt: new Date().toISOString(),
    });
    for (const s of analysis.sharedResourcesToRetain) {
      ctx.configManager.removeSharedDependent(
        s.resource.id,
        manifest.accountId,
        manifest.region,
        `${manifest.environment}/${manifest.applicationName}`,
      );
    }
    return jsonResponse(200, { ok: true });
  }

  if (method === 'GET' && path === '/api/stacks') {
    const stackMgr = new StackManager(ctx.clients.cloudFormation());
    return jsonResponse(200, { stacks: await stackMgr.listManagedStacks() });
  }
  const stackDetailMatch = path.match(/^\/api\/stacks\/([^/]+)$/);
  if (stackDetailMatch && method === 'GET') {
    const stackName = decodeURIComponent(stackDetailMatch[1]!);
    const stackMgr = new StackManager(ctx.clients.cloudFormation());
    const [stack, resources, events] = await Promise.all([
      stackMgr.describeStack(stackName),
      stackMgr.listStackResources(stackName),
      stackMgr.getRecentStackEvents(stackName, 30),
    ]);
    return jsonResponse(200, { stack, resources, events });
  }
  const stackDriftMatch = path.match(/^\/api\/stacks\/([^/]+)\/drift$/);
  if (stackDriftMatch && method === 'POST') {
    const stackName = decodeURIComponent(stackDriftMatch[1]!);
    const stackMgr = new StackManager(ctx.clients.cloudFormation());
    return jsonResponse(200, await stackMgr.detectDrift(stackName));
  }

  // ---------------- Shared Resources & Operation History ----------------
  if (method === 'GET' && path === '/api/shared-resources') {
    return jsonResponse(200, { sharedResources: ctx.configManager.listSharedResources() });
  }

  if (method === 'GET' && path === '/api/history') {
    const resourceType = url.searchParams.get('resourceType') || undefined;
    const datePrefix = url.searchParams.get('datePrefix') || undefined;
    const limit = Number(url.searchParams.get('limit') ?? 50);
    return jsonResponse(200, {
      records: ctx.configManager.listOperationHistory({ resourceType, datePrefix, limit }),
    });
  }

  return null;
}
