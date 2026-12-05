import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { AwsSession } from '../core/aws-session.js';
import { AwsClientFactory } from '../aws/clients/client-factory.js';
import { ConfigManager } from '../config/config-manager.js';
import { BlueprintManager } from '../config/blueprint-manager.js';
import { AppLogger } from '../core/logger.js';
import { collectLiveInfrastructureOverview } from '../aws/discovery/live-overview.js';
import { COMMON_AWS_REGIONS } from '../core/region-manager.js';
import { renderDashboardHtml } from './ui.js';
import { renderDashboardStyles } from './ui-styles.js';
import { renderDashboardClientScript } from './ui-app.js';
import { awsRegionSchema } from '../utils/validation.js';
import { ApiContext, ApiResponse, jsonResponse } from './api-helpers.js';
import { handleServiceApiRoute } from './service-routes.js';
import { handleOrchestrationApiRoute } from './orchestration-routes.js';
import { handleBlueGreenAndGitHubRoutes } from './bluegreen-github-routes.js';
import { classifyAwsError } from '../utils/errors.js';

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

  const ctx: ApiContext = {
    session: deps.session,
    clients: deps.clients,
    configManager: deps.configManager,
    blueprintManager: deps.blueprintManager ?? new BlueprintManager(deps.configManager),
    logger: deps.logger ?? new AppLogger(deps.configManager, 'info'),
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
      // Static Frontend Assets
      if (method === 'GET' && url.pathname === '/') {
        return { statusCode: 200, contentType: 'text/html; charset=utf-8', body: html };
      }
      if (method === 'GET' && url.pathname === '/assets/styles.css') {
        return { statusCode: 200, contentType: 'text/css; charset=utf-8', body: css };
      }
      if (method === 'GET' && url.pathname === '/assets/app.js') {
        return { statusCode: 200, contentType: 'application/javascript; charset=utf-8', body: appJs };
      }

      // Core Session & Overview
      if (method === 'GET' && url.pathname === '/api/health') {
        const state = ctx.session.requireActive();
        return jsonResponse(200, { ok: true, accountId: state.accountId, region: state.region });
      }

      if (method === 'GET' && url.pathname === '/api/regions') {
        const state = ctx.session.requireActive();
        const regions = await ctx.session.regionManager
          .listAvailableRegions(state.credentials)
          .catch(() => COMMON_AWS_REGIONS);
        return jsonResponse(200, { regions });
      }

      if (method === 'POST' && url.pathname === '/api/region') {
        try {
          const parsedBody = bodyText ? (JSON.parse(bodyText) as { region?: string }) : {};
          const parsed = awsRegionSchema.parse(parsedBody?.region ?? '');
          const next = ctx.session.setRegion(parsed);
          return jsonResponse(200, { ok: true, region: next.region });
        } catch (err) {
          return jsonResponse(400, {
            ok: false,
            error: err instanceof Error ? err.message : 'Invalid region',
          });
        }
      }

      if (method === 'GET' && url.pathname === '/api/overview') {
        const state = ctx.session.requireActive();
        const overview = await collectLiveInfrastructureOverview({
          sessionState: state,
          clients: ctx.clients,
          configManager: ctx.configManager,
        });
        return jsonResponse(200, overview);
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
  const route = createDashboardRouteHandler(options);

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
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
