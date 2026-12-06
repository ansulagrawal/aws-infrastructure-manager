import http from 'node:http';
import https from 'node:https';
import type tls from 'node:tls';

const DEFAULT_MAX_SOCKETS = 50;

function configureNonLeakyHttpsAgent(agent: https.Agent): void {
  agent.setMaxListeners(DEFAULT_MAX_SOCKETS);
  const origCreateConnection = agent.createConnection;
  if (typeof origCreateConnection !== 'function') return;

  agent.createConnection = function (
    options: Parameters<typeof https.Agent.prototype.createConnection>[0],
    callback?: (err: Error | null, socket: tls.TLSSocket) => void,
  ) {
    const wrappedCb =
      typeof callback === 'function'
        ? (err: Error | null, socket: tls.TLSSocket) => {
            if (socket && typeof socket.setMaxListeners === 'function') {
              socket.setMaxListeners(DEFAULT_MAX_SOCKETS);
            }
            callback(err, socket);
          }
        : undefined;
    const sock = origCreateConnection.call(this, options, wrappedCb as never) as
      | tls.TLSSocket
      | undefined;
    if (sock && typeof sock.setMaxListeners === 'function') {
      sock.setMaxListeners(DEFAULT_MAX_SOCKETS);
    }
    return sock as never;
  };
}

// Ensure even transitive libraries / nested SDK helpers using globalAgent never hit Bun's leaky keepAlive TLSSocket pool
Object.assign(http.globalAgent, { keepAlive: false });
Object.assign(https.globalAgent, { keepAlive: false });
http.globalAgent.setMaxListeners(DEFAULT_MAX_SOCKETS);
configureNonLeakyHttpsAgent(https.globalAgent);

export const sharedAwsHttpAgent = new http.Agent({
  keepAlive: false,
  maxSockets: DEFAULT_MAX_SOCKETS,
});
sharedAwsHttpAgent.setMaxListeners(DEFAULT_MAX_SOCKETS);

/**
 * Shared HTTPS agent for AWS SDK v3 clients.
 * Disabling socket keep-alive prevents Bun's node:https TLSSocket pool from
 * accumulating >10 'end' listeners across parallel/repeated AWS SDK calls
 * (MaxListenersExceededWarning on TLSSocket).
 */
export const sharedAwsHttpsAgent = new https.Agent({
  keepAlive: false,
  maxSockets: DEFAULT_MAX_SOCKETS,
  maxCachedSessions: 0,
});
configureNonLeakyHttpsAgent(sharedAwsHttpsAgent);

export function destroySharedHttpAgents(): void {
  sharedAwsHttpAgent.destroy();
  sharedAwsHttpsAgent.destroy();
}

export function getAwsRequestHandlerConfig(): {
  httpAgent: http.Agent;
  httpsAgent: https.Agent;
} {
  return {
    httpAgent: sharedAwsHttpAgent,
    httpsAgent: sharedAwsHttpsAgent,
  };
}
