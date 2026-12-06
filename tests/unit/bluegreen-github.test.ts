import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sodium from 'libsodium-wrappers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AwsClientFactory } from '../../src/aws/clients/client-factory.js';
import { ConfigManager } from '../../src/config/config-manager.js';
import type { AwsSession } from '../../src/core/aws-session.js';
import { renderDashboardClientScript } from '../../src/dashboard/ui-app.js';
import { BlueGreenEc2Orchestrator } from '../../src/deployments/bluegreen-ec2/bluegreen-ec2-orchestrator.js';
import {
  encryptSecretForGitHub,
  GitHubIntegrationClient,
  parseGhAuthStatusJson,
  parseGhAuthStatusText,
  parseGitHubRepoInput,
} from '../../src/integrations/github-client.js';

describe('Blue/Green EC2 + ECR + Shared ALB + GitHub CI/CD', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'aws-mgr-bg-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('parses GitHub URLs with /tree/setup and encrypts secrets with libsodium sealed box', async () => {
    const p1 = parseGitHubRepoInput('https://github.com/acme-corp/acme-crm-api/tree/setup');
    expect(p1).toEqual({ owner: 'acme-corp', repo: 'acme-crm-api', suggestedBranch: 'setup' });

    const p2 = parseGitHubRepoInput('https://github.com/acme-corp/acme-core-api/branches');
    expect(p2.owner).toBe('acme-corp');
    expect(p2.repo).toBe('acme-core-api');

    await sodium.ready;
    const kp = sodium.crypto_box_keypair();
    const pubB64 = sodium.to_base64(kp.publicKey, sodium.base64_variants.ORIGINAL);
    const cipherB64 = await encryptSecretForGitHub(pubB64, 'my-secret-arn');
    const opened = sodium.crypto_box_seal_open(
      sodium.from_base64(cipherB64, sodium.base64_variants.ORIGINAL),
      kp.publicKey,
      kp.privateKey,
    );
    expect(sodium.to_string(opened)).toBe('my-secret-arn');
  });

  it('pushes GitHub secrets, variables, and merges setup into main via REST fallback when PAT provided', async () => {
    await sodium.ready;
    const kp = sodium.crypto_box_keypair();
    const pubB64 = sodium.to_base64(kp.publicKey, sodium.base64_variants.ORIGINAL);

    const calls: Array<{ url: string; method: string }> = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });

      if (url.endsWith('/actions/secrets/public-key')) {
        return new Response(JSON.stringify({ key_id: 'kid-1', key: pubB64 }), { status: 200 });
      }
      if (method === 'PATCH' && url.includes('/actions/variables/')) {
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      }
      if (url.endsWith('/merges')) {
        return new Response(JSON.stringify({ sha: 'deadbeef' }), { status: 201 });
      }
      return new Response('{}', { status: 201 });
    });

    const gh = new GitHubIntegrationClient({ fetchImpl: mockFetch as unknown as typeof fetch });
    const secRes = await gh.upsertRepositorySecrets(
      'acme-corp',
      'acme-crm-api',
      { AWS_ROLE_ARN: 'arn:aws:iam::123456789012:role/deploy', ECR_REPOSITORY: 'acme-crm-api' },
      { token: 'ghp_test_token', preferGhCli: false },
    );
    expect(secRes.method).toBe('rest-api');
    expect(secRes.updated).toEqual(['AWS_ROLE_ARN', 'ECR_REPOSITORY']);

    const varRes = await gh.upsertRepositoryVariables(
      'acme-corp',
      'acme-crm-api',
      { BLUE_PORT: '5001', GREEN_PORT: '5002' },
      { token: 'ghp_test_token', preferGhCli: false },
    );
    expect(varRes.updated).toEqual(['BLUE_PORT', 'GREEN_PORT']);

    const mergeRes = await gh.mergeBranch({
      owner: 'acme-corp',
      repo: 'acme-crm-api',
      token: 'ghp_test_token',
      preferGhCli: false,
      base: 'main',
      head: 'setup',
    });
    expect(mergeRes.merged).toBe(true);
    expect(mergeRes.sha).toBe('deadbeef');
  });

  it('provisions isolated ECR/EC2/SG/Blue+Green TGs per app while sharing shared-app-lb and matching deploy.yml secrets', async () => {
    const cfg = new ConfigManager(tempDir);
    cfg.ensureInitialized();

    const state = {
      accountId: '123456789012',
      arn: 'arn:aws:iam::123456789012:user/admin',
      userId: 'AIDA123',
      region: 'ap-south-1',
      authMethod: 'named-profile' as const,
      credentials: async () => ({ accessKeyId: 'a', secretAccessKey: 'b' }),
    };
    const mockedSession = { requireActive: () => state } as unknown as AwsSession;

    let tgCounter = 0;
    let ec2Counter = 0;
    let sgCounter = 0;
    let ruleCounter = 0;
    const weightedRuleInputs: Array<Record<string, unknown>> = [];

    const mockElbv2 = {
      send: vi.fn(
        async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
          const name = cmd.constructor.name;
          if (name === 'DescribeLoadBalancersCommand') {
            return {
              LoadBalancers: [
                {
                  LoadBalancerArn:
                    'arn:aws:elasticloadbalancing:ap-south-1:123456789012:loadbalancer/app/shared-app-lb/0123456789abcdef',
                  LoadBalancerName: 'shared-app-lb',
                  VpcId: 'vpc-shared-alb',
                  SecurityGroups: ['sg-alb'],
                  DNSName: 'shared-app-lb-123.ap-south-1.elb.amazonaws.com',
                  CanonicalHostedZoneId: 'ZP97RAFLXTNZK',
                },
              ],
            };
          }
          if (name === 'DescribeListenersCommand') {
            return {
              Listeners: [{ ListenerArn: 'arn:listener/https-443', Port: 443, Protocol: 'HTTPS' }],
            };
          }
          if (name === 'DescribeRulesCommand') {
            return {
              Rules: [{ RuleArn: 'arn:rule/default', Priority: 'default', IsDefault: true }],
            };
          }
          if (name === 'DescribeLoadBalancerAttributesCommand') return { Attributes: [] };
          if (name === 'CreateTargetGroupCommand') {
            tgCounter += 1;
            return {
              TargetGroups: [{ TargetGroupArn: `arn:tg/${cmd.input['Name']}-${tgCounter}` }],
            };
          }
          if (name === 'CreateRuleCommand') {
            ruleCounter += 1;
            weightedRuleInputs.push(cmd.input);
            return { Rules: [{ RuleArn: `arn:rule/app-${ruleCounter}` }] };
          }
          return {};
        },
      ),
    };

    const mockEcr = {
      send: vi.fn(
        async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
          if (cmd.constructor.name === 'CreateRepositoryCommand') {
            const rName = cmd.input['repositoryName'] as string;
            return {
              repository: {
                repositoryName: rName,
                repositoryUri: `123456789012.dkr.ecr.ap-south-1.amazonaws.com/${rName}`,
                repositoryArn: `arn:aws:ecr:ap-south-1:123456789012:repository/${rName}`,
              },
            };
          }
          return {};
        },
      ),
    };

    const mockEc2 = {
      send: vi.fn(async (cmd: { constructor: { name: string } }) => {
        const name = cmd.constructor.name;
        if (name === 'CreateSecurityGroupCommand') {
          sgCounter += 1;
          return { GroupId: `sg-app-${sgCounter}` };
        }
        if (name === 'RunInstancesCommand') {
          ec2Counter += 1;
          return { Instances: [{ InstanceId: `i-app-${ec2Counter}` }] };
        }
        if (name === 'DescribeInstancesCommand') {
          return {
            Reservations: [
              { Instances: [{ InstanceId: `i-app-${ec2Counter}`, State: { Name: 'running' } }] },
            ],
          };
        }
        return {};
      }),
    };

    const mockIam = {
      send: vi.fn(
        async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
          const name = cmd.constructor.name;
          if (name === 'GetRoleCommand') {
            const err = new Error('not found');
            err.name = 'NoSuchEntity';
            throw err;
          }
          if (name === 'ListOpenIDConnectProvidersCommand') {
            return {
              OpenIDConnectProviderList: [
                {
                  Arn: 'arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com',
                },
              ],
            };
          }
          if (name === 'CreateRoleCommand') {
            return { Role: { Arn: `arn:aws:iam::123456789012:role/${cmd.input['RoleName']}` } };
          }
          if (name === 'CreateInstanceProfileCommand') {
            return {
              InstanceProfile: {
                Arn: `arn:aws:iam::123456789012:instance-profile/${cmd.input['InstanceProfileName']}`,
              },
            };
          }
          return {};
        },
      ),
    };

    const mockR53 = { send: vi.fn(async () => ({ HostedZones: [] })) };

    const clients = new AwsClientFactory(mockedSession, {
      elbv2: mockElbv2 as never,
      ecr: mockEcr as never,
      ec2: mockEc2 as never,
      iam: mockIam as never,
      route53: mockR53 as never,
    });

    const orchestrator = new BlueGreenEc2Orchestrator(clients, cfg);
    const albArn =
      'arn:aws:elasticloadbalancing:ap-south-1:123456789012:loadbalancer/app/shared-app-lb/0123456789abcdef';

    const crm = await orchestrator.provision({
      templateId: 'acme-crm-api',
      appName: 'acme-crm-api',
      environment: 'production',
      region: 'ap-south-1',
      accountId: '123456789012',
      domainName: 'crm.api.example.com',
      albArn,
      listenerArn: 'arn:listener/https-443',
      listenerRulePriority: 10,
      ec2: {
        osFamily: 'amazon-linux-2023',
        amiId: 'ami-123',
        instanceType: 't3.small',
        subnetId: 'subnet-priv-1',
        associatePublicIp: false,
        rootVolumeSizeGb: 30,
      },
      ecr: { repositoryName: 'acme-crm-api', useExisting: false, imageTagMutability: 'IMMUTABLE' },
      blueGreen: { bluePort: 5001, greenPort: 5002, containerPort: 80, healthCheckPath: '/health' },
      github: {
        repoUrlOrSlug: 'https://github.com/acme-corp/acme-crm-api/tree/setup',
        sourceBranch: 'setup',
        targetBranch: 'main',
        createOidcRole: true,
      },
    });

    const core = await orchestrator.provision({
      templateId: 'acme-core-api',
      appName: 'acme-core-api',
      environment: 'production',
      region: 'ap-south-1',
      accountId: '123456789012',
      domainName: 'api.example.com',
      albArn,
      listenerArn: 'arn:listener/https-443',
      listenerRulePriority: 20,
      ec2: {
        osFamily: 'amazon-linux-2023',
        amiId: 'ami-123',
        instanceType: 't3.small',
        subnetId: 'subnet-priv-2',
        associatePublicIp: false,
        rootVolumeSizeGb: 30,
      },
      ecr: { repositoryName: 'acme-core-api', useExisting: false, imageTagMutability: 'IMMUTABLE' },
      blueGreen: { bluePort: 5001, greenPort: 5002, containerPort: 80, healthCheckPath: '/health' },
      github: {
        repoUrlOrSlug: 'https://github.com/acme-corp/acme-core-api',
        sourceBranch: 'setup',
        targetBranch: 'main',
        createOidcRole: true,
      },
    });

    // Both apps have distinct ECR, EC2, SG, Blue/Green Target Groups, and Listener Rules
    expect(crm.ecrRepositoryName).not.toBe(core.ecrRepositoryName);
    expect(crm.ec2InstanceId).not.toBe(core.ec2InstanceId);
    expect(crm.securityGroupId).not.toBe(core.securityGroupId);
    expect(crm.blueTargetGroupArn).not.toBe(core.blueTargetGroupArn);
    expect(crm.greenTargetGroupArn).not.toBe(core.greenTargetGroupArn);
    expect(crm.listenerRuleArn).not.toBe(core.listenerRuleArn);

    // Weighted ALB rules start with Blue=100, Green=0 so deploy.yml slot detection succeeds immediately
    expect(weightedRuleInputs).toHaveLength(2);
    const firstActions = weightedRuleInputs[0]?.['Actions'] as Array<{
      ForwardConfig: { TargetGroups: Array<{ Weight: number }> };
    }>;
    expect(firstActions[0]?.ForwardConfig.TargetGroups.map((t) => t.Weight)).toEqual([100, 0]);

    // Shared ALB has both apps registered as dependents
    const shared = cfg.listSharedResources();
    const albEntry = shared.find((s) => s.resourceId === albArn);
    expect(albEntry?.dependents).toContain('production/acme-crm-api');
    expect(albEntry?.dependents).toContain('production/acme-core-api');

    // Frontend JS still parses cleanly
    expect(() => new Function(renderDashboardClientScript())).not.toThrow();
    const uiJs = renderDashboardClientScript();
    expect(uiJs).toContain('runBgSingleStepUi');
    expect(uiJs).toContain('runNextBgStepUi');
    expect(uiJs).toContain('validateBgDeploymentUi');
    expect(uiJs).toContain('parseKvLines');
  });

  it('supports one-by-one provisioning steps with dependency guards and live stack validation', async () => {
    const cfg = new ConfigManager(tempDir);
    cfg.ensureInitialized();

    const state = {
      accountId: '123456789012',
      arn: 'arn:aws:iam::123456789012:user/admin',
      userId: 'AIDA123',
      region: 'ap-south-1',
      authMethod: 'named-profile' as const,
      credentials: async () => ({ accessKeyId: 'a', secretAccessKey: 'b' }),
    };
    const mockedSession = { requireActive: () => state } as unknown as AwsSession;

    const mockElbv2 = {
      send: vi.fn(
        async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
          const name = cmd.constructor.name;
          if (name === 'DescribeLoadBalancersCommand') {
            return {
              LoadBalancers: [
                {
                  LoadBalancerArn: 'arn:alb/shared',
                  LoadBalancerName: 'shared-app-lb',
                  VpcId: 'vpc-1',
                  SecurityGroups: ['sg-alb'],
                  DNSName: 'shared-app-lb.elb.amazonaws.com',
                  CanonicalHostedZoneId: 'Z123',
                },
              ],
            };
          }
          if (name === 'DescribeListenersCommand') {
            return {
              Listeners: [{ ListenerArn: 'arn:listener/443', Port: 443, Protocol: 'HTTPS' }],
            };
          }
          if (name === 'DescribeRulesCommand') {
            return {
              Rules: [
                {
                  RuleArn: 'arn:rule/app-1',
                  Priority: '10',
                  Conditions: [
                    { Field: 'host-header', HostHeaderConfig: { Values: ['crm.api.example.com'] } },
                  ],
                },
              ],
            };
          }
          if (name === 'DescribeLoadBalancerAttributesCommand') return { Attributes: [] };
          if (name === 'CreateTargetGroupCommand') {
            return { TargetGroups: [{ TargetGroupArn: `arn:tg/${cmd.input['Name']}` }] };
          }
          if (name === 'CreateRuleCommand') return { Rules: [{ RuleArn: 'arn:rule/app-1' }] };
          if (name === 'DescribeTargetHealthCommand') {
            return {
              TargetHealthDescriptions: [
                { Target: { Id: 'i-step-1', Port: 5001 }, TargetHealth: { State: 'healthy' } },
              ],
            };
          }
          return {};
        },
      ),
    };
    const mockEcr = {
      send: vi.fn(
        async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
          if (cmd.constructor.name === 'CreateRepositoryCommand') {
            return {
              repository: {
                repositoryName: cmd.input['repositoryName'],
                repositoryUri: `123456789012.dkr.ecr.ap-south-1.amazonaws.com/${cmd.input['repositoryName']}`,
              },
            };
          }
          return {};
        },
      ),
    };
    const mockEc2 = {
      send: vi.fn(async (cmd: { constructor: { name: string } }) => {
        const name = cmd.constructor.name;
        if (name === 'CreateSecurityGroupCommand') return { GroupId: 'sg-step-1' };
        if (name === 'RunInstancesCommand') return { Instances: [{ InstanceId: 'i-step-1' }] };
        if (name === 'DescribeInstancesCommand') {
          return {
            Reservations: [
              {
                Instances: [
                  {
                    InstanceId: 'i-step-1',
                    State: { Name: 'running' },
                    PrivateIpAddress: '10.0.1.15',
                  },
                ],
              },
            ],
          };
        }
        return {};
      }),
    };
    const mockIam = {
      send: vi.fn(
        async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
          const name = cmd.constructor.name;
          if (name === 'GetRoleCommand') {
            const err = new Error('not found');
            err.name = 'NoSuchEntity';
            throw err;
          }
          if (name === 'ListOpenIDConnectProvidersCommand') {
            return {
              OpenIDConnectProviderList: [
                {
                  Arn: 'arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com',
                },
              ],
            };
          }
          if (name === 'CreateRoleCommand') {
            return { Role: { Arn: `arn:aws:iam::123456789012:role/${cmd.input['RoleName']}` } };
          }
          if (name === 'CreateInstanceProfileCommand') {
            return {
              InstanceProfile: {
                Arn: `arn:aws:iam::123456789012:instance-profile/${cmd.input['InstanceProfileName']}`,
              },
            };
          }
          return {};
        },
      ),
    };
    const mockSsm = {
      send: vi.fn(async () => ({
        InstanceInformationList: [{ InstanceId: 'i-step-1', PingStatus: 'Online' }],
      })),
    };
    const mockR53 = { send: vi.fn(async () => ({ HostedZones: [] })) };

    const clients = new AwsClientFactory(mockedSession, {
      elbv2: mockElbv2 as never,
      ecr: mockEcr as never,
      ec2: mockEc2 as never,
      iam: mockIam as never,
      ssm: mockSsm as never,
      route53: mockR53 as never,
    });

    const orchestrator = new BlueGreenEc2Orchestrator(clients, cfg);
    const baseCfg = {
      templateId: 'acme-crm-api',
      appName: 'acme-crm-api',
      environment: 'production' as const,
      region: 'ap-south-1',
      accountId: '123456789012',
      domainName: 'crm.api.example.com',
      albArn: 'arn:alb/shared',
      listenerArn: 'arn:listener/443',
      ec2: {
        osFamily: 'amazon-linux-2023' as const,
        amiId: 'ami-123',
        instanceType: 't3.small',
        subnetId: 'subnet-1',
        associatePublicIp: false,
        rootVolumeSizeGb: 30,
      },
      ecr: {
        repositoryName: 'acme-crm-api',
        useExisting: false,
        imageTagMutability: 'IMMUTABLE' as const,
      },
      blueGreen: { bluePort: 5001, greenPort: 5002, containerPort: 80, healthCheckPath: '/health' },
      github: {
        repoUrlOrSlug: 'acme-corp/acme-crm-api',
        sourceBranch: 'setup',
        targetBranch: 'main',
        createOidcRole: true,
      },
    };

    // Out-of-order guard: EC2 step refuses cleanly before Security Group & IAM Role
    await expect(orchestrator.provisionStep('ec2', baseCfg, {})).rejects.toThrow(/Step 1c/);

    const s1 = await orchestrator.provisionStep('inspect-alb', baseCfg, {});
    expect(s1.nextState.vpcId).toBe('vpc-1');

    const s2 = await orchestrator.provisionStep('ecr', baseCfg, s1.nextState);
    expect(s2.nextState.ecrRepositoryName).toBe('acme-crm-api');

    const s3 = await orchestrator.provisionStep('sg-and-iam', baseCfg, s2.nextState);
    expect(s3.nextState.securityGroupId).toBe('sg-step-1');

    const s4 = await orchestrator.provisionStep('ec2', baseCfg, s3.nextState);
    expect(s4.nextState.ec2InstanceId).toBe('i-step-1');

    const s5 = await orchestrator.provisionStep('target-groups', baseCfg, s4.nextState);
    expect(s5.nextState.blueTgArn).toContain('acme-crm-api-blue-tg');
    expect(s5.nextState.greenTgArn).toContain('acme-crm-api-green-tg');

    const s6 = await orchestrator.provisionStep('alb-rule-and-dns', baseCfg, s5.nextState);
    expect(s6.nextState.listenerRuleArn).toBe('arn:rule/app-1');

    const s7 = await orchestrator.provisionStep('oidc-and-manifest', baseCfg, s6.nextState);
    expect(s7.result?.githubSecrets.EC2_INSTANCE_ID).toBe('i-step-1');
    expect(s7.result?.githubSecrets.AWS_ROLE_ARN).toContain(
      'acme-crm-api-production-github-deploy-role',
    );

    // Live stack validation checks EC2/SSM, Target Groups, ALB rule, and HTTP /health
    const validation = await orchestrator.validateDeployment({
      region: 'ap-south-1',
      domainName: 'crm.api.example.com',
      healthCheckPath: '/health',
      albArn: 'arn:alb/shared',
      listenerRuleArn: 'arn:rule/app-1',
      ec2InstanceId: 'i-step-1',
      blueTgArn: s5.nextState.blueTgArn,
      greenTgArn: s5.nextState.greenTgArn,
      fetchImpl: vi.fn(async () => new Response('ok', { status: 200 })) as unknown as typeof fetch,
    });
    expect(validation.ok).toBe(true);
    expect(validation.checks.find((c) => c.id === 'ec2-ssm')?.status).toBe('pass');
    expect(validation.checks.find((c) => c.id === 'alb-rule')?.status).toBe('pass');
    expect(validation.checks.find((c) => c.id === 'http-health')?.status).toBe('pass');
  });

  it('parses multiple gh CLI accounts from both JSON and text output and exposes selector UI', () => {
    const jsonParsed = parseGhAuthStatusJson(
      JSON.stringify({
        hosts: {
          'github.com': [
            { login: 'alice-work', active: true, scopes: 'repo, workflow', state: 'success' },
            { login: 'alice-personal', active: false, scopes: 'repo', state: 'success' },
          ],
        },
      }),
    );
    expect(jsonParsed).toHaveLength(2);
    expect(jsonParsed[0]).toMatchObject({ username: 'alice-work', active: true });
    expect(jsonParsed[1]).toMatchObject({ username: 'alice-personal', active: false });

    const textParsed = parseGhAuthStatusText(`
github.com
  ✓ Logged in to github.com account bob-primary (keyring)
  - Active account: true
  - Token scopes: 'repo', 'workflow'

  ✓ Logged in to github.com account bob-alt (keyring)
  - Active account: false
  - Token scopes: 'repo'
`);
    expect(textParsed).toHaveLength(2);
    expect(textParsed[0]).toMatchObject({
      host: 'github.com',
      username: 'bob-primary',
      active: true,
    });
    expect(textParsed[1]).toMatchObject({
      host: 'github.com',
      username: 'bob-alt',
      active: false,
    });

    const js = renderDashboardClientScript();
    expect(() => new Function(js)).not.toThrow();
    expect(js).toContain('renderGhAccountSelectOptions');
    expect(js).toContain('bg-gh-user');
    expect(js).toContain('rf-gh-user');
  });
});
