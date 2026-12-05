import {
  type Action,
  CreateListenerCommand,
  CreateLoadBalancerCommand,
  CreateRuleCommand,
  DeleteListenerCommand,
  DeleteLoadBalancerCommand,
  DeleteRuleCommand,
  DescribeListenersCommand,
  DescribeLoadBalancerAttributesCommand,
  DescribeLoadBalancersCommand,
  DescribeRulesCommand,
  type ElasticLoadBalancingV2Client,
  type Listener,
  type LoadBalancer,
  ModifyListenerCommand,
  ModifyLoadBalancerAttributesCommand,
  ModifyRuleCommand,
  type Rule,
  type RuleCondition,
  SetSecurityGroupsCommand,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { pollWithBackoff } from '../../core/execution-engine.js';
import { classifyAwsError, ValidationError } from '../../utils/errors.js';
import { toAwsTags } from '../../utils/format.js';

export interface CreateAlbOptions {
  name: string;
  scheme: 'internet-facing' | 'internal';
  subnetIds: string[];
  securityGroupIds: string[];
  ipAddressType?: 'ipv4' | 'dualstack';
  deletionProtection?: boolean;
  accessLogging?: { enabled: boolean; s3Bucket?: string; s3Prefix?: string };
  tags?: Record<string, string>;
}

export interface CreateListenerRuleOptions {
  listenerArn: string;
  priority: number;
  hostHeaders?: string[];
  pathPatterns?: string[];
  targetGroupArn?: string;
  redirectToHttps?: boolean;
  fixedResponse?: { statusCode: string; contentType?: string; messageBody?: string };
}

export function findPriorityConflict(
  existingRules: Rule[],
  desiredPriority: number,
): Rule | undefined {
  return existingRules.find((r) => !r.IsDefault && Number(r.Priority) === desiredPriority);
}

export function suggestNextAvailablePriority(existingRules: Rule[], startAt = 10): number {
  const used = new Set(
    existingRules.filter((r) => !r.IsDefault && r.Priority).map((r) => Number(r.Priority)),
  );
  let candidate = startAt;
  while (used.has(candidate) && candidate < 50000) {
    candidate += 10;
  }
  return candidate;
}

export class AlbManager {
  constructor(private readonly elbv2: ElasticLoadBalancingV2Client) {}

  public async listLoadBalancers(): Promise<LoadBalancer[]> {
    try {
      const res = await this.elbv2.send(new DescribeLoadBalancersCommand({}));
      return (res.LoadBalancers ?? []).filter((lb) => lb.Type === 'application');
    } catch (error) {
      throw classifyAwsError(error, 'List Application Load Balancers');
    }
  }

  public async inspectLoadBalancer(albArn: string): Promise<{
    loadBalancer: LoadBalancer;
    listeners: Listener[];
    rulesByListener: Record<string, Rule[]>;
    attributes: Record<string, string>;
  }> {
    try {
      const [lbRes, listRes, attrRes] = await Promise.all([
        this.elbv2.send(new DescribeLoadBalancersCommand({ LoadBalancerArns: [albArn] })),
        this.elbv2.send(new DescribeListenersCommand({ LoadBalancerArn: albArn })),
        this.elbv2.send(new DescribeLoadBalancerAttributesCommand({ LoadBalancerArn: albArn })),
      ]);

      const loadBalancer = lbRes.LoadBalancers?.[0];
      if (!loadBalancer) throw new Error(`Load balancer ${albArn} not found.`);

      const listeners = listRes.Listeners ?? [];
      const rulesByListener: Record<string, Rule[]> = {};
      for (const listener of listeners) {
        if (listener.ListenerArn) {
          const rules = await this.elbv2.send(
            new DescribeRulesCommand({ ListenerArn: listener.ListenerArn }),
          );
          rulesByListener[listener.ListenerArn] = rules.Rules ?? [];
        }
      }

      const attributes: Record<string, string> = {};
      for (const attr of attrRes.Attributes ?? []) {
        if (attr.Key) attributes[attr.Key] = attr.Value ?? '';
      }

      return { loadBalancer, listeners, rulesByListener, attributes };
    } catch (error) {
      throw classifyAwsError(error, `Inspect ALB ${albArn}`);
    }
  }

  public async createAlb(options: CreateAlbOptions): Promise<LoadBalancer> {
    if (options.subnetIds.length < 2) {
      throw new ValidationError('ALB requires subnets in at least 2 Availability Zones.');
    }

    try {
      const res = await this.elbv2.send(
        new CreateLoadBalancerCommand({
          Name: options.name,
          Type: 'application',
          Scheme: options.scheme,
          Subnets: options.subnetIds,
          SecurityGroups: options.securityGroupIds,
          IpAddressType: options.ipAddressType ?? 'ipv4',
          Tags: toAwsTags({
            Name: options.name,
            ManagedBy: 'aws-infrastructure-manager',
            ...options.tags,
          }),
        }),
      );

      const lb = res.LoadBalancers?.[0];
      const arn = lb?.LoadBalancerArn;
      if (!arn) throw new Error('CreateLoadBalancer did not return LoadBalancerArn.');

      const attrs: Array<{ Key: string; Value: string }> = [];
      if (options.deletionProtection !== undefined) {
        attrs.push({
          Key: 'deletion_protection.enabled',
          Value: options.deletionProtection ? 'true' : 'false',
        });
      }
      if (options.accessLogging?.enabled && options.accessLogging.s3Bucket) {
        attrs.push({ Key: 'access_logs.s3.enabled', Value: 'true' });
        attrs.push({ Key: 'access_logs.s3.bucket', Value: options.accessLogging.s3Bucket });
        if (options.accessLogging.s3Prefix) {
          attrs.push({ Key: 'access_logs.s3.prefix', Value: options.accessLogging.s3Prefix });
        }
      }
      if (attrs.length > 0) {
        await this.elbv2.send(
          new ModifyLoadBalancerAttributesCommand({ LoadBalancerArn: arn, Attributes: attrs }),
        );
      }

      return await pollWithBackoff({
        label: `ALB ${options.name} active`,
        initialDelayMs: 5000,
        timeoutMs: 600000,
        check: async () => {
          const desc = await this.elbv2.send(
            new DescribeLoadBalancersCommand({ LoadBalancerArns: [arn] }),
          );
          const current = desc.LoadBalancers?.[0];
          const state = current?.State?.Code;
          if (state === 'failed') {
            return {
              done: false,
              failed: true,
              reason: current?.State?.Reason ?? 'ALB provisioning failed',
            };
          }
          return {
            done: state === 'active',
            statusText: `ALB state: ${state}`,
            value: current ?? lb,
          };
        },
      });
    } catch (error) {
      throw classifyAwsError(error, `Create ALB ${options.name}`);
    }
  }

  public async createHttpListener(options: {
    loadBalancerArn: string;
    port?: number;
    action: 'forward' | 'redirect-https' | 'fixed-response';
    targetGroupArn?: string;
    fixedResponseBody?: string;
  }): Promise<Listener> {
    let defaultActions: Action[];
    if (options.action === 'redirect-https') {
      defaultActions = [
        {
          Type: 'redirect',
          RedirectConfig: {
            Protocol: 'HTTPS',
            Port: '443',
            StatusCode: 'HTTP_301',
          },
        },
      ];
    } else if (options.action === 'fixed-response') {
      defaultActions = [
        {
          Type: 'fixed-response',
          FixedResponseConfig: {
            StatusCode: '200',
            ContentType: 'text/plain',
            MessageBody: options.fixedResponseBody ?? 'OK',
          },
        },
      ];
    } else {
      if (!options.targetGroupArn) {
        throw new ValidationError('targetGroupArn is required for forward listener action.');
      }
      defaultActions = [{ Type: 'forward', TargetGroupArn: options.targetGroupArn }];
    }

    try {
      const res = await this.elbv2.send(
        new CreateListenerCommand({
          LoadBalancerArn: options.loadBalancerArn,
          Port: options.port ?? 80,
          Protocol: 'HTTP',
          DefaultActions: defaultActions,
        }),
      );
      const listener = res.Listeners?.[0];
      if (!listener) throw new Error('CreateListener returned empty listener.');
      return listener;
    } catch (error) {
      throw classifyAwsError(error, 'Create HTTP listener');
    }
  }

  public async createHttpsListener(options: {
    loadBalancerArn: string;
    port?: number;
    certificateArn: string;
    targetGroupArn: string;
    sslPolicy?: string;
  }): Promise<Listener> {
    try {
      const res = await this.elbv2.send(
        new CreateListenerCommand({
          LoadBalancerArn: options.loadBalancerArn,
          Port: options.port ?? 443,
          Protocol: 'HTTPS',
          SslPolicy: options.sslPolicy ?? 'ELBSecurityPolicy-TLS13-1-2-2021-06',
          Certificates: [{ CertificateArn: options.certificateArn }],
          DefaultActions: [{ Type: 'forward', TargetGroupArn: options.targetGroupArn }],
        }),
      );
      const listener = res.Listeners?.[0];
      if (!listener) throw new Error('CreateListener returned empty HTTPS listener.');
      return listener;
    } catch (error) {
      throw classifyAwsError(error, 'Create HTTPS listener');
    }
  }

  public async replaceListenerCertificate(
    listenerArn: string,
    newCertificateArn: string,
  ): Promise<void> {
    try {
      await this.elbv2.send(
        new ModifyListenerCommand({
          ListenerArn: listenerArn,
          Certificates: [{ CertificateArn: newCertificateArn }],
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Replace certificate on listener ${listenerArn}`);
    }
  }

  public async addListenerRule(options: CreateListenerRuleOptions): Promise<Rule> {
    try {
      const existing = await this.elbv2.send(
        new DescribeRulesCommand({ ListenerArn: options.listenerArn }),
      );
      const conflict = findPriorityConflict(existing.Rules ?? [], options.priority);
      if (conflict) {
        const suggested = suggestNextAvailablePriority(existing.Rules ?? []);
        throw new ValidationError(
          `Listener rule priority ${options.priority} conflicts with existing rule ${conflict.RuleArn}. Suggested next priority: ${suggested}.`,
        );
      }

      const conditions: RuleCondition[] = [];
      if (options.hostHeaders && options.hostHeaders.length > 0) {
        conditions.push({ Field: 'host-header', Values: options.hostHeaders });
      }
      if (options.pathPatterns && options.pathPatterns.length > 0) {
        conditions.push({ Field: 'path-pattern', Values: options.pathPatterns });
      }
      if (conditions.length === 0) {
        throw new ValidationError(
          'At least one host-header or path-pattern condition is required for a listener rule.',
        );
      }

      let actions: Action[];
      if (options.redirectToHttps) {
        actions = [
          {
            Type: 'redirect',
            RedirectConfig: { Protocol: 'HTTPS', Port: '443', StatusCode: 'HTTP_301' },
          },
        ];
      } else if (options.fixedResponse) {
        actions = [
          {
            Type: 'fixed-response',
            FixedResponseConfig: {
              StatusCode: options.fixedResponse.statusCode,
              ContentType: options.fixedResponse.contentType ?? 'text/plain',
              MessageBody: options.fixedResponse.messageBody ?? 'OK',
            },
          },
        ];
      } else if (options.targetGroupArn) {
        actions = [{ Type: 'forward', TargetGroupArn: options.targetGroupArn }];
      } else {
        throw new ValidationError(
          'A targetGroupArn, redirect, or fixedResponse action is required.',
        );
      }

      const res = await this.elbv2.send(
        new CreateRuleCommand({
          ListenerArn: options.listenerArn,
          Priority: options.priority,
          Conditions: conditions,
          Actions: actions,
        }),
      );
      const rule = res.Rules?.[0];
      if (!rule) throw new Error('CreateRule returned empty rule.');
      return rule;
    } catch (error) {
      throw classifyAwsError(error, 'Create ALB listener rule');
    }
  }

  public async addWeightedForwardListenerRule(options: {
    listenerArn: string;
    priority: number;
    hostHeaders?: string[];
    pathPatterns?: string[];
    blueTargetGroupArn: string;
    greenTargetGroupArn: string;
    blueWeight?: number;
    greenWeight?: number;
  }): Promise<Rule> {
    try {
      const existing = await this.elbv2.send(
        new DescribeRulesCommand({ ListenerArn: options.listenerArn }),
      );
      const conflict = findPriorityConflict(existing.Rules ?? [], options.priority);
      if (conflict) {
        const suggested = suggestNextAvailablePriority(existing.Rules ?? []);
        throw new ValidationError(
          `Listener rule priority ${options.priority} conflicts with existing rule ${conflict.RuleArn}. Suggested next priority: ${suggested}.`,
        );
      }

      const conditions: RuleCondition[] = [];
      if (options.hostHeaders && options.hostHeaders.length > 0) {
        conditions.push({ Field: 'host-header', Values: options.hostHeaders });
      }
      if (options.pathPatterns && options.pathPatterns.length > 0) {
        conditions.push({ Field: 'path-pattern', Values: options.pathPatterns });
      }
      if (conditions.length === 0) {
        throw new ValidationError(
          'At least one host-header or path-pattern condition is required.',
        );
      }

      const res = await this.elbv2.send(
        new CreateRuleCommand({
          ListenerArn: options.listenerArn,
          Priority: options.priority,
          Conditions: conditions,
          Actions: [
            {
              Type: 'forward',
              ForwardConfig: {
                TargetGroups: [
                  { TargetGroupArn: options.blueTargetGroupArn, Weight: options.blueWeight ?? 100 },
                  { TargetGroupArn: options.greenTargetGroupArn, Weight: options.greenWeight ?? 0 },
                ],
              },
            },
          ],
        }),
      );
      const rule = res.Rules?.[0];
      if (!rule) throw new Error('CreateRule returned empty rule.');
      return rule;
    } catch (error) {
      throw classifyAwsError(error, 'Create weighted Blue/Green ALB listener rule');
    }
  }

  public async modifyWeightedForwardListenerRule(options: {
    ruleArn: string;
    hostHeaders?: string[];
    pathPatterns?: string[];
    blueTargetGroupArn: string;
    greenTargetGroupArn: string;
    blueWeight?: number;
    greenWeight?: number;
  }): Promise<Rule> {
    try {
      const conditions: RuleCondition[] = [];
      if (options.hostHeaders && options.hostHeaders.length > 0) {
        conditions.push({ Field: 'host-header', Values: options.hostHeaders });
      }
      if (options.pathPatterns && options.pathPatterns.length > 0) {
        conditions.push({ Field: 'path-pattern', Values: options.pathPatterns });
      }
      if (conditions.length === 0) {
        throw new ValidationError(
          'At least one host-header or path-pattern condition is required.',
        );
      }

      const res = await this.elbv2.send(
        new ModifyRuleCommand({
          RuleArn: options.ruleArn,
          Conditions: conditions,
          Actions: [
            {
              Type: 'forward',
              ForwardConfig: {
                TargetGroups: [
                  { TargetGroupArn: options.blueTargetGroupArn, Weight: options.blueWeight ?? 100 },
                  { TargetGroupArn: options.greenTargetGroupArn, Weight: options.greenWeight ?? 0 },
                ],
              },
            },
          ],
        }),
      );
      const rule = res.Rules?.[0];
      if (!rule) throw new Error('ModifyRule returned empty rule.');
      return rule;
    } catch (error) {
      throw classifyAwsError(error, `Modify ALB listener rule ${options.ruleArn}`);
    }
  }

  public async deleteListenerRule(ruleArn: string): Promise<void> {
    try {
      await this.elbv2.send(new DeleteRuleCommand({ RuleArn: ruleArn }));
    } catch (error) {
      throw classifyAwsError(error, `Delete rule ${ruleArn}`);
    }
  }

  public async updateSecurityGroups(
    loadBalancerArn: string,
    securityGroupIds: string[],
  ): Promise<void> {
    try {
      await this.elbv2.send(
        new SetSecurityGroupsCommand({
          LoadBalancerArn: loadBalancerArn,
          SecurityGroups: securityGroupIds,
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Update security groups on ALB ${loadBalancerArn}`);
    }
  }

  public async deleteListener(listenerArn: string): Promise<void> {
    try {
      await this.elbv2.send(new DeleteListenerCommand({ ListenerArn: listenerArn }));
    } catch (error) {
      throw classifyAwsError(error, `Delete listener ${listenerArn}`);
    }
  }

  public async deleteLoadBalancer(loadBalancerArn: string): Promise<void> {
    try {
      await this.elbv2.send(new DeleteLoadBalancerCommand({ LoadBalancerArn: loadBalancerArn }));
    } catch (error) {
      throw classifyAwsError(error, `Delete ALB ${loadBalancerArn}`);
    }
  }
}
