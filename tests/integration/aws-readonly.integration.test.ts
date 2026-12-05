import { describe, expect, it } from 'vitest';
import { AwsClientFactory } from '../../src/aws/clients/client-factory.js';
import { InfrastructureDiscovery } from '../../src/aws/discovery/infrastructure-discovery.js';
import { AwsSession } from '../../src/core/aws-session.js';

/**
 * Optional read-only integration test.
 * Never performs mutations or destructive operations.
 * Run explicitly via: RUN_INTEGRATION_TESTS=1 bun run test:integration
 */
describe.skipIf(!process.env['RUN_INTEGRATION_TESTS'])('Read-only AWS Integration', () => {
  it('verifies STS identity and performs read-only discovery', async () => {
    const session = new AwsSession();
    const res = session.credentialsManager.createDefaultProvider(
      process.env['AWS_REGION'] ?? 'us-east-1',
    );
    const active = await session.activate(res);
    expect(active.accountId).toMatch(/^\d{12}$/);

    const clients = new AwsClientFactory(session);
    const discovery = new InfrastructureDiscovery(clients, active.region);
    const found = await discovery.discoverAll({ resourceTypes: ['vpc', 's3'] });
    expect(Array.isArray(found)).toBe(true);
  });
});
