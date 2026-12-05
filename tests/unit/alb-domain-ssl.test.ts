import { describe, expect, it, vi } from 'vitest';
import { AcmManager } from '../../src/resources/acm/acm-manager.js';
import {
  AlbManager,
  findPriorityConflict,
  suggestNextAvailablePriority,
} from '../../src/resources/alb/alb-manager.js';
import {
  isZoneAuthoritativeForDomain,
  Route53Manager,
} from '../../src/resources/route53/route53-manager.js';
import { TargetGroupManager } from '../../src/resources/target-groups/target-group-manager.js';

describe('Phase 6 ALB, Target Groups, ACM & Route 53', () => {
  it('detects ALB listener rule priority conflicts and suggests next free priority', async () => {
    const existingRules = [
      { RuleArn: 'arn:rule-10', Priority: '10', IsDefault: false },
      { RuleArn: 'arn:rule-20', Priority: '20', IsDefault: false },
      { RuleArn: 'arn:default', Priority: 'default', IsDefault: true },
    ];

    expect(findPriorityConflict(existingRules, 10)?.RuleArn).toBe('arn:rule-10');
    expect(suggestNextAvailablePriority(existingRules, 10)).toBe(30);

    const mockElbv2 = {
      send: vi.fn(async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'DescribeRulesCommand') {
          return { Rules: existingRules };
        }
        return {};
      }),
    };
    const albMgr = new AlbManager(mockElbv2 as never);
    await expect(
      albMgr.addListenerRule({
        listenerArn: 'arn:listener',
        priority: 10,
        hostHeaders: ['api.example.com'],
        targetGroupArn: 'arn:tg',
      }),
    ).rejects.toThrow(/conflicts with existing rule/);
  });

  it('validates Target Group types for Fargate vs EC2', () => {
    const tgMgr = new TargetGroupManager({} as never);
    expect(() => tgMgr.validateTargetTypeForWorkload('instance', 'ecs-fargate')).toThrow(
      /targetType='ip'/,
    );
    expect(() => tgMgr.validateTargetTypeForWorkload('ip', 'ecs-fargate')).not.toThrow();
  });

  it('validates ACM certificate region match and ISSUED status before ALB attachment', () => {
    const acmMgr = new AcmManager({} as never, 'ap-south-1');
    expect(() =>
      acmMgr.validateCertificateForAlb(
        {
          CertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/abc',
          Status: 'ISSUED',
        },
        'ap-south-1',
      ),
    ).toThrow(/must match ALB region/);

    expect(() =>
      acmMgr.validateCertificateForAlb(
        {
          CertificateArn: 'arn:aws:acm:ap-south-1:123456789012:certificate/abc',
          Status: 'PENDING_VALIDATION',
        },
        'ap-south-1',
      ),
    ).toThrow(/must be ISSUED/);
  });

  it('validates Route 53 hosted zone authority and builds ALB Alias records', async () => {
    expect(isZoneAuthoritativeForDomain('example.com.', 'api.example.com')).toBe(true);
    expect(isZoneAuthoritativeForDomain('other.com.', 'api.example.com')).toBe(false);

    const mockR53 = { send: vi.fn(async () => ({})) };
    const r53Mgr = new Route53Manager(mockR53 as never);

    await expect(
      r53Mgr.upsertAlbAliasRecord({
        hostedZoneId: '/hostedzone/Z1',
        hostedZoneName: 'other.com.',
        domainName: 'api.example.com',
        albDnsName: 'app-alb-123.ap-south-1.elb.amazonaws.com',
        albCanonicalHostedZoneId: 'ZP97RAFLXTNZK',
      }),
    ).rejects.toThrow(/NOT authoritative/);

    await r53Mgr.upsertAlbAliasRecord({
      hostedZoneId: '/hostedzone/Z1',
      hostedZoneName: 'example.com.',
      domainName: 'api.example.com',
      albDnsName: 'app-alb-123.ap-south-1.elb.amazonaws.com',
      albCanonicalHostedZoneId: 'ZP97RAFLXTNZK',
    });
    expect(mockR53.send).toHaveBeenCalledTimes(1);
  });
});
