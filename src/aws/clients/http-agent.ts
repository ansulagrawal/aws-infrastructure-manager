import https from 'node:https';

/**
 * Shared HTTPS agent for AWS SDK v3 clients.
 * Disabling socket keep-alive prevents Bun's node:https TLSSocket pool from
 * accumulating >10 'end' listeners across parallel/repeated AWS SDK calls
 * (MaxListenersExceededWarning on TLSSocket).
 */
export const sharedAwsHttpsAgent = new https.Agent({
  keepAlive: false,
  maxSockets: 50,
});

export function getAwsRequestHandlerConfig(): { httpsAgent: https.Agent } {
  return {
    httpsAgent: sharedAwsHttpsAgent,
  };
}
