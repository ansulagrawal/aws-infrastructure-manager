import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AwsClientFactory } from '../aws/clients/client-factory.js';
import { collectLiveInfrastructureOverview } from '../aws/discovery/live-overview.js';
import { BlueprintManager } from '../config/blueprint-manager.js';
import type { ConfigManager } from '../config/config-manager.js';
import { resolveOrgDefaults } from '../config/org-defaults.js';
import type { AwsSession } from '../core/aws-session.js';
import { AppLogger, type ServerLogLevel } from '../core/logger.js';
import { COMMON_AWS_REGIONS } from '../core/region-manager.js';
import { classifyAwsError } from '../utils/errors.js';
import { awsRegionSchema } from '../utils/validation.js';
import {
  type ApiContext,
  type ApiResponse,
  getOptionalSessionState,
  jsonResponse,
} from './api-helpers.js';
import { handleBlueGreenAndGitHubRoutes } from './bluegreen-github-routes.js';
import { handleOrchestrationApiRoute } from './orchestration-routes.js';
import { handleServiceApiRoute } from './service-routes.js';
import { renderDashboardHtml } from './ui.js';
import { renderDashboardClientScript } from './ui-app.js';
import { renderDashboardStyles } from './ui-styles.js';

export interface DashboardServerHandle {
  url: string;
  port: number;
  stop: () => Promise<void>;
}

export interface DashboardHandlerDeps {
  session: AwsSession;
  clients: AwsClientFactory;
  configManager: ConfigManager;
  blueprintManager?: BlueprintManager;
  logger?: AppLogger;
}

async function readBodyText(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createDashboardRouteHandler(deps: DashboardHandlerDeps) {
  const html = renderDashboardHtml();
  const css = renderDashboardStyles();
  const appJs = renderDashboardClientScript();

  const logger = deps.logger ?? new AppLogger(deps.configManager);
  const ctx: ApiContext = {
    session: deps.session,
    clients: deps.clients,
    configManager: deps.configManager,
    blueprintManager: deps.blueprintManager ?? new BlueprintManager(deps.configManager),
    logger,
  };

  return async function handleDashboardRequest(
    method: string,
    rawUrl: string,
    bodyText = '',
    headers?: Record<string, string | string[] | undefined>,
  ): Promise<ApiResponse> {
    const url = new URL(rawUrl, 'http://127.0.0.1');

    // Localhost CSRF protection for mutating requests
    const originHeader = Array.isArray(headers?.['origin'])
      ? headers?.['origin'][0]
      : headers?.['origin'];
    if (
      ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method) &&
      originHeader &&
      !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(originHeader)
    ) {
      return jsonResponse(403, {
        ok: false,
        code: 'SAFETY_VIOLATION',
        error: `Cross-origin request blocked from origin '${originHeader}'.`,
      });
    }

    try {
      // Static Frontend Assets & Page-Level SPA Routing
      const spaRoutes = new Set([
        '/',
        '/overview',
        '/server-logs',
        '/bluegreen-github',
        '/react-frontend',
        '/deploy',
        '/discovery',
        '/reconcile',
        '/delete',
        '/s3-iam',
        '/networking',
        '/ec2',
        '/rds',
        '/containers',
        '/alb-dns',
        '/serverless',
        '/history-settings',
      ]);
      const normalizedPath =
        url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
      if (method === 'GET' && spaRoutes.has(normalizedPath)) {
        return { statusCode: 200, contentType: 'text/html; charset=utf-8', body: html };
      }
      if (method === 'GET' && url.pathname === '/assets/styles.css') {
        return { statusCode: 200, contentType: 'text/css; charset=utf-8', body: css };
      }
      if (method === 'GET' && url.pathname === '/assets/app.js') {
        return {
          statusCode: 200,
          contentType: 'application/javascript; charset=utf-8',
          body: appJs,
        };
      }

      // Core Session, Overview, Server Logs & Live Jobs
      if (method === 'GET' && url.pathname === '/api/server-logs') {
        const sinceSeq = Number(url.searchParams.get('sinceSeq') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 200);
        const levelParam = (url.searchParams.get('level') || 'all') as ServerLogLevel | 'all';
        const search = url.searchParams.get('search') || undefined;
        return jsonResponse(
          200,
          ctx.logger.getRecentLogs({ sinceSeq, limit, level: levelParam, search }),
        );
      }

      if (method === 'DELETE' && url.pathname === '/api/server-logs') {
        ctx.logger.clearBuffer();
        ctx.logger.info('Cleared in-memory server log view');
        return jsonResponse(200, { ok: true });
      }

      if (method === 'GET' && url.pathname === '/api/jobs') {
        const limit = Number(url.searchParams.get('limit') ?? 25);
        return jsonResponse(200, { jobs: ctx.logger.jobs.listJobs(limit) });
      }

      const jobMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)$/);
      if (jobMatch && method === 'GET') {
        const jobId = decodeURIComponent(jobMatch[1]!);
        const job = ctx.logger.jobs.getJob(jobId);
        if (!job) return jsonResponse(404, { ok: false, error: `Job ${jobId} not found.` });
        return jsonResponse(200, { job });
      }

      if (method === 'GET' && url.pathname === '/api/health') {
        const state = getOptionalSessionState(ctx.session);
        if (!state) {
          return jsonResponse(200, {
            ok: true,
            authenticated: false,
            accountId: null,
            region: ctx.session.regionManager.getRegion(),
          });
        }
        return jsonResponse(200, { ok: true, accountId: state.accountId, region: state.region });
      }

      if (method === 'GET' && url.pathname === '/api/regions') {
        const state = getOptionalSessionState(ctx.session);
        const regions = state
          ? await ctx.session.regionManager
              .listAvailableRegions(state.credentials)
              .catch(() => COMMON_AWS_REGIONS)
          : COMMON_AWS_REGIONS;
        return jsonResponse(200, { regions });
      }

      if (method === 'POST' && url.pathname === '/api/region') {
        try {
          const parsedBody = bodyText ? (JSON.parse(bodyText) as { region?: string }) : {};
          const parsed = awsRegionSchema.parse(parsedBody?.region ?? '');
          const state = getOptionalSessionState(ctx.session);
          const nextRegion = state
            ? ctx.session.setRegion(parsed).region
            : ctx.session.regionManager.setRegion(parsed);
          return jsonResponse(200, { ok: true, region: nextRegion });
        } catch (err) {
          return jsonResponse(400, {
            ok: false,
            error: err instanceof Error ? err.message : 'Invalid region',
          });
        }
      }

      if (method === 'GET' && url.pathname === '/api/overview') {
        const state = getOptionalSessionState(ctx.session);
        if (!state) {
          const discoveredProfiles = await ctx.session.credentialsManager
            .discoverProfiles()
            .catch(() => []);
          const organization = resolveOrgDefaults(ctx.configManager.loadSettings().organization);
          return jsonResponse(200, {
            authenticated: false,
            organization,
            session: {
              accountId: 'NOT_CONNECTED',
              region: ctx.session.regionManager.getRegion(),
              arn: 'Authenticate via Profile or Temporary Credentials',
            },
            discoveredProfiles,
            summary: {
              runningEc2Count: 0,
              totalEc2Count: 0,
              ecsServicesCount: 0,
              ecsClustersCount: 0,
              ecsRunningTasksCount: 0,
              lambdaFunctionsCount: 0,
              rdsInstancesCount: 0,
              albCount: 0,
              cloudFrontDistributionsCount: 0,
              sqsQueuesCount: 0,
              snsTopicsCount: 0,
              s3BucketsCount: 0,
              vpcsCount: 0,
              managedStacksCount: 0,
              localDeploymentsCount: ctx.configManager.listDeployments().length,
            },
            ecsServices: [],
            ec2Instances: [],
            rdsDatabases: [],
            loadBalancers: [],
          });
        }
        const overview = await collectLiveInfrastructureOverview({
          sessionState: state,
          clients: ctx.clients,
          configManager: ctx.configManager,
        });
        const organization = resolveOrgDefaults(ctx.configManager.loadSettings().organization);
        return jsonResponse(200, { authenticated: true, organization, ...overview });
      }

      // Full Service CRUD & Lifecycle Routes
      const svcRes = await handleServiceApiRoute(ctx, method, url, bodyText);
      if (svcRes) return svcRes;

      // Blueprints, CloudFormation Orchestration, Discovery, Reconcile & Safe Deletion
      const orchRes = await handleOrchestrationApiRoute(ctx, method, url, bodyText);
      if (orchRes) return orchRes;

      // DotNet Blue/Green EC2 + ECR + Shared ALB + GitHub Secrets/Merge Template Engine
      const bgRes = await handleBlueGreenAndGitHubRoutes(ctx, method, url, bodyText);
      if (bgRes) return bgRes;

      return { statusCode: 404, contentType: 'text/plain; charset=utf-8', body: 'Not Found' };
    } catch (err) {
      const classified = classifyAwsError(err);
      ctx.logger.error(`HTTP ${method} ${url.pathname} failed: ${classified.message}`, {
        method,
        path: url.pathname,
        code: classified.code,
      });
      const status =
        classified.code === 'VALIDATION_ERROR' || classified.code === 'DEPENDENCY_ERROR'
          ? 400
          : classified.code === 'SAFETY_VIOLATION' || classified.code === 'AWS_PERMISSION_ERROR'
            ? 403
            : classified.code === 'AWS_NOT_FOUND'
              ? 404
              : classified.code === 'AWS_CONFLICT'
                ? 409
                : 500;
      return jsonResponse(status, {
        ok: false,
        code: classified.code,
        error: classified.message,
        remediation: classified.remediation,
      });
    }
  };
}

export async function startDashboardServer(
  options: DashboardHandlerDeps & { port?: number },
): Promise<DashboardServerHandle> {
  const logger = options.logger ?? new AppLogger(options.configManager);
  const depsWithLogger: DashboardHandlerDeps = { ...options, logger };
  const route = createDashboardRouteHandler(depsWithLogger);

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

    // Real-time Server-Sent Events stream for server logs and step-tracked jobs
    if ((req.method ?? 'GET') === 'GET' && reqUrl.pathname === '/api/logs/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
        Connection: 'keep-alive',
        'X-Content-Type-Options': 'nosniff',
      });

      const sendEvent = (eventName: string, payload: unknown) => {
        res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
      };

      const initialLogs = logger.getRecentLogs({ limit: 150 });
      const initialJobs = logger.jobs.listJobs(15);
      sendEvent('snapshot', { ...initialLogs, jobs: initialJobs });

      const unsubLogs = logger.subscribe((entry) => sendEvent('log', entry));
      const unsubJobs = logger.jobs.subscribe((job) => sendEvent('job', job));
      const keepAlive = setInterval(() => {
        res.write(': keepalive\n\n');
      }, 15000);

      req.on('close', () => {
        clearInterval(keepAlive);
        unsubLogs();
        unsubJobs();
      });
      return;
    }

    const bodyText = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method ?? '')
      ? await readBodyText(req)
      : '';
    const result = await route(req.method ?? 'GET', req.url ?? '/', bodyText, req.headers);
    const securityHeaders: Record<string, string> = {
      'Content-Type': result.contentType,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    };
    if ((req.url ?? '').startsWith('/api/')) {
      securityHeaders['Cache-Control'] = 'no-store';
    }
    res.writeHead(result.statusCode, securityHeaders);
    res.end(result.body);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 4310, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : (options.port ?? 4310);

  return {
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    stop: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
