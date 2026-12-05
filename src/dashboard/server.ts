import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { AwsSession } from '../core/aws-session.js';
import { AwsClientFactory } from '../aws/clients/client-factory.js';
import { ConfigManager } from '../config/config-manager.js';
import { collectLiveInfrastructureOverview } from '../aws/discovery/live-overview.js';
import { COMMON_AWS_REGIONS } from '../core/region-manager.js';
import { renderDashboardHtml } from './ui.js';
import { awsRegionSchema } from '../utils/validation.js';

export interface DashboardServerHandle {
  url: string;
  port: number;
  stop: () => Promise<void>;
}

export interface DashboardHandlerDeps {
  session: AwsSession;
  clients: AwsClientFactory;
  configManager: ConfigManager;
}

export interface DashboardRouteResult {
  statusCode: number;
  contentType: string;
  body: string;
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

  return async function handleDashboardRequest(
    method: string,
    rawUrl: string,
    bodyText = '',
  ): Promise<DashboardRouteResult> {
    const url = new URL(rawUrl, 'http://127.0.0.1');

    try {
      if (method === 'GET' && url.pathname === '/') {
        return {
          statusCode: 200,
          contentType: 'text/html; charset=utf-8',
          body: html,
        };
      }

      if (method === 'GET' && url.pathname === '/api/health') {
        const state = deps.session.requireActive();
        return {
          statusCode: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({
            ok: true,
            accountId: state.accountId,
            region: state.region,
          }),
        };
      }

      if (method === 'GET' && url.pathname === '/api/regions') {
        const state = deps.session.requireActive();
        const regions = await deps.session.regionManager
          .listAvailableRegions(state.credentials)
          .catch(() => COMMON_AWS_REGIONS);
        return {
          statusCode: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ regions }),
        };
      }

      if (method === 'POST' && url.pathname === '/api/region') {
        try {
          const parsedBody = bodyText ? (JSON.parse(bodyText) as { region?: string }) : {};
          const parsed = awsRegionSchema.parse(parsedBody?.region ?? '');
          const next = deps.session.setRegion(parsed);
          return {
            statusCode: 200,
            contentType: 'application/json; charset=utf-8',
            body: JSON.stringify({ ok: true, region: next.region }),
          };
        } catch (err) {
          return {
            statusCode: 400,
            contentType: 'application/json; charset=utf-8',
            body: JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : 'Invalid region',
            }),
          };
        }
      }

      if (method === 'GET' && url.pathname === '/api/overview') {
        const state = deps.session.requireActive();
        const overview = await collectLiveInfrastructureOverview({
          sessionState: state,
          clients: deps.clients,
          configManager: deps.configManager,
        });
        return {
          statusCode: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(overview),
        };
      }

      return {
        statusCode: 404,
        contentType: 'text/plain; charset=utf-8',
        body: 'Not Found',
      };
    } catch (err) {
      return {
        statusCode: 500,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({
          ok: false,
          error: err instanceof Error ? err.message : 'Internal dashboard error',
        }),
      };
    }
  };
}

export async function startDashboardServer(
  options: DashboardHandlerDeps & { port?: number },
): Promise<DashboardServerHandle> {
  const route = createDashboardRouteHandler(options);

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const bodyText = req.method === 'POST' ? await readBodyText(req) : '';
    const result = await route(req.method ?? 'GET', req.url ?? '/', bodyText);
    res.writeHead(result.statusCode, { 'Content-Type': result.contentType });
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
