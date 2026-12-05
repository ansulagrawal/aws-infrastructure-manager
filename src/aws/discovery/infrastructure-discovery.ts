import type { ManagedResourceRef } from '../../config/schemas/index.js';
import { SecurityGroupManager } from '../../networking/security-group-manager.js';
import { VpcManager } from '../../networking/vpc-manager.js';
import { IamDiscovery } from '../../permissions/iam-discovery.js';
import { AcmManager } from '../../resources/acm/acm-manager.js';
import { AlbManager } from '../../resources/alb/alb-manager.js';
import { Ec2Manager } from '../../resources/ec2/ec2-manager.js';
import { EcrManager } from '../../resources/ecr/ecr-manager.js';
import { EcsManager } from '../../resources/ecs/ecs-manager.js';
import { RdsManager } from '../../resources/rds/rds-manager.js';
import { Route53Manager } from '../../resources/route53/route53-manager.js';
import { S3Manager } from '../../resources/s3/s3-manager.js';
import { TargetGroupManager } from '../../resources/target-groups/target-group-manager.js';
import type { AwsClientFactory } from '../clients/client-factory.js';

export interface DiscoveredResource {
  id: string;
  arn?: string;
  name?: string;
  type: ManagedResourceRef['type'];
  region: string;
  details: string;
  tags?: Record<string, string>;
}

export class InfrastructureDiscovery {
  constructor(
    private readonly clients: AwsClientFactory,
    private readonly region: string,
  ) {}

  public async discoverAll(filters?: {
    resourceTypes?: Array<ManagedResourceRef['type']>;
    nameContains?: string;
  }): Promise<DiscoveredResource[]> {
    const wanted = filters?.resourceTypes ? new Set(filters.resourceTypes) : null;
    const include = (t: ManagedResourceRef['type']) => !wanted || wanted.has(t);
    const results: DiscoveredResource[] = [];

    const tasks: Array<Promise<void>> = [];

    if (include('vpc')) {
      tasks.push(
        new VpcManager(this.clients.ec2(this.region)).listVpcs().then((vpcs) => {
          for (const v of vpcs) {
            results.push({
              id: v.vpcId,
              name: v.name,
              type: 'vpc',
              region: this.region,
              details: `${v.cidrBlock}${v.isDefault ? ' (default)' : ''}`,
              tags: v.tags,
            });
          }
        }),
      );
    }

    if (include('security-group')) {
      tasks.push(
        new SecurityGroupManager(this.clients.ec2(this.region)).listSecurityGroups().then((sgs) => {
          for (const sg of sgs) {
            results.push({
              id: sg.GroupId ?? '',
              name: sg.GroupName,
              type: 'security-group',
              region: this.region,
              details: `VPC ${sg.VpcId} | ${sg.IpPermissions?.length ?? 0} ingress`,
            });
          }
        }),
      );
    }

    if (include('s3')) {
      tasks.push(
        new S3Manager((r) => this.clients.s3(r)).listBuckets(this.region).then((buckets) => {
          for (const b of buckets) {
            results.push({
              id: b.name,
              arn: `arn:aws:s3:::${b.name}`,
              name: b.name,
              type: 's3',
              region: b.region ?? this.region,
              details: `Created ${b.creationDate?.toISOString().slice(0, 10) ?? '-'}`,
            });
          }
        }),
      );
    }

    if (include('ec2')) {
      tasks.push(
        new Ec2Manager(this.clients.ec2(this.region)).listInstances().then((insts) => {
          for (const i of insts) {
            const name = i.Tags?.find((t) => t.Key === 'Name')?.Value;
            results.push({
              id: i.InstanceId ?? '',
              name,
              type: 'ec2',
              region: this.region,
              details: `${i.InstanceType} | ${i.State?.Name} | ${i.PrivateIpAddress ?? ''}`,
            });
          }
        }),
      );
    }

    if (include('rds')) {
      tasks.push(
        new RdsManager(this.clients.rds(this.region)).listInstances().then((dbs) => {
          for (const d of dbs) {
            results.push({
              id: d.DBInstanceIdentifier ?? '',
              arn: d.DBInstanceArn,
              name: d.DBInstanceIdentifier,
              type: 'rds',
              region: this.region,
              details: `${d.Engine} ${d.EngineVersion} | ${d.DBInstanceClass} | ${d.DBInstanceStatus}`,
            });
          }
        }),
      );
    }

    if (include('ecr')) {
      tasks.push(
        new EcrManager(this.clients.ecr(this.region)).listRepositories().then((repos) => {
          for (const r of repos) {
            results.push({
              id: r.repositoryName ?? '',
              arn: r.repositoryArn,
              name: r.repositoryName,
              type: 'ecr',
              region: this.region,
              details: r.repositoryUri ?? '',
            });
          }
        }),
      );
    }

    if (include('ecs-cluster')) {
      tasks.push(
        new EcsManager(this.clients.ecs(this.region)).listClusters().then((clusters) => {
          for (const c of clusters) {
            results.push({
              id: c.clusterName ?? '',
              arn: c.clusterArn,
              name: c.clusterName,
              type: 'ecs-cluster',
              region: this.region,
              details: `services=${c.activeServicesCount}, runningTasks=${c.runningTasksCount}`,
            });
          }
        }),
      );
    }

    if (include('alb')) {
      tasks.push(
        new AlbManager(this.clients.elbv2(this.region)).listLoadBalancers().then((lbs) => {
          for (const lb of lbs) {
            results.push({
              id: lb.LoadBalancerArn ?? '',
              arn: lb.LoadBalancerArn,
              name: lb.LoadBalancerName,
              type: 'alb',
              region: this.region,
              details: `${lb.Scheme} | ${lb.DNSName}`,
            });
          }
        }),
      );
    }

    if (include('target-group')) {
      tasks.push(
        new TargetGroupManager(this.clients.elbv2(this.region)).listTargetGroups().then((tgs) => {
          for (const tg of tgs) {
            results.push({
              id: tg.TargetGroupArn ?? '',
              arn: tg.TargetGroupArn,
              name: tg.TargetGroupName,
              type: 'target-group',
              region: this.region,
              details: `${tg.TargetType} | ${tg.Protocol}:${tg.Port}`,
            });
          }
        }),
      );
    }

    if (include('acm-certificate')) {
      tasks.push(
        new AcmManager(this.clients.acm(this.region), this.region)
          .listCertificates()
          .then((certs) => {
            for (const c of certs) {
              results.push({
                id: c.CertificateArn ?? '',
                arn: c.CertificateArn,
                name: c.DomainName,
                type: 'acm-certificate',
                region: this.region,
                details: `${c.Status} | ${c.Type}`,
              });
            }
          }),
      );
    }

    if (include('route53-zone')) {
      tasks.push(
        new Route53Manager(this.clients.route53()).listHostedZones().then((zones) => {
          for (const z of zones) {
            results.push({
              id: z.Id ?? '',
              name: z.Name,
              type: 'route53-zone',
              region: 'global',
              details: `${z.ResourceRecordSetCount ?? 0} records`,
            });
          }
        }),
      );
    }

    if (include('iam-role')) {
      tasks.push(
        new IamDiscovery(this.clients.iam()).listRoles().then((roles) => {
          for (const r of roles) {
            results.push({
              id: r.RoleName ?? '',
              arn: r.Arn,
              name: r.RoleName,
              type: 'iam-role',
              region: 'global',
              details: r.Description ?? 'IAM Role',
            });
          }
        }),
      );
    }

    await Promise.allSettled(tasks);

    if (filters?.nameContains) {
      const q = filters.nameContains.toLowerCase();
      return results.filter(
        (r) =>
          (r.name ?? '').toLowerCase().includes(q) ||
          r.id.toLowerCase().includes(q) ||
          r.details.toLowerCase().includes(q),
      );
    }

    return results;
  }

  public async discoverApplicationRelationships(): Promise<
    Array<{
      applicationHint: string;
      ecsCluster?: string;
      ecsService?: string;
      targetGroup?: string;
      alb?: string;
      dnsDomains: string[];
      vpcId?: string;
    }>
  > {
    const ecsMgr = new EcsManager(this.clients.ecs(this.region));
    const albMgr = new AlbManager(this.clients.elbv2(this.region));
    const tgMgr = new TargetGroupManager(this.clients.elbv2(this.region));
    const r53Mgr = new Route53Manager(this.clients.route53());

    const [clusters, lbs, tgs, zones] = await Promise.all([
      ecsMgr.listClusters().catch(() => []),
      albMgr.listLoadBalancers().catch(() => []),
      tgMgr.listTargetGroups().catch(() => []),
      r53Mgr.listHostedZones().catch(() => []),
    ]);

    const dnsByAlbDns = new Map<string, string[]>();
    for (const z of zones) {
      if (!z.Id) continue;
      const recs = await r53Mgr.listRecords(z.Id).catch(() => []);
      for (const r of recs) {
        const target = r.AliasTarget?.DNSName?.toLowerCase().replace(/\.$/, '');
        if (target && r.Name) {
          const list = dnsByAlbDns.get(target) ?? [];
          list.push(r.Name.replace(/\.$/, ''));
          dnsByAlbDns.set(target, list);
        }
      }
    }

    const tgByArn = new Map(tgs.map((t) => [t.TargetGroupArn ?? '', t]));
    const albByArn = new Map(lbs.map((l) => [l.LoadBalancerArn ?? '', l]));

    const relationships: Array<{
      applicationHint: string;
      ecsCluster?: string;
      ecsService?: string;
      targetGroup?: string;
      alb?: string;
      dnsDomains: string[];
      vpcId?: string;
    }> = [];

    for (const cluster of clusters) {
      if (!cluster.clusterName) continue;
      const svcs = await ecsMgr.listServices(cluster.clusterName).catch(() => []);
      for (const svc of svcs) {
        const tgArn = svc.loadBalancers?.[0]?.targetGroupArn;
        const tg = tgArn ? tgByArn.get(tgArn) : undefined;
        const albArn = tg?.LoadBalancerArns?.[0];
        const alb = albArn ? albByArn.get(albArn) : undefined;
        const albDnsKey = alb?.DNSName?.toLowerCase().replace(/\.$/, '');

        relationships.push({
          applicationHint: svc.serviceName ?? cluster.clusterName,
          ecsCluster: cluster.clusterName,
          ecsService: svc.serviceName,
          targetGroup: tg?.TargetGroupName,
          alb: alb?.LoadBalancerName,
          dnsDomains: albDnsKey ? (dnsByAlbDns.get(albDnsKey) ?? []) : [],
          vpcId: tg?.VpcId ?? alb?.VpcId,
        });
      }
    }

    return relationships;
  }
}
