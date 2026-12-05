import {
  ChangeResourceRecordSetsCommand,
  CreateHostedZoneCommand,
  type HostedZone,
  ListHostedZonesCommand,
  ListResourceRecordSetsCommand,
  type ResourceRecordSet,
  type Route53Client,
} from '@aws-sdk/client-route-53';
import { classifyAwsError, ValidationError } from '../../utils/errors.js';

export function normalizeDnsName(name: string): string {
  return name.trim().toLowerCase().replace(/\.+$/, '') + '.';
}

export function isZoneAuthoritativeForDomain(zoneName: string, domainName: string): boolean {
  const normZone = normalizeDnsName(zoneName).replace(/\.$/, '');
  const normDomain = normalizeDnsName(domainName).replace(/\.$/, '');
  return normDomain === normZone || normDomain.endsWith(`.${normZone}`);
}

export class Route53Manager {
  constructor(private readonly route53: Route53Client) {}

  public async listHostedZones(): Promise<HostedZone[]> {
    try {
      const res = await this.route53.send(new ListHostedZonesCommand({}));
      return res.HostedZones ?? [];
    } catch (error) {
      throw classifyAwsError(error, 'List Route 53 hosted zones');
    }
  }

  public async createHostedZone(domainName: string, comment?: string): Promise<HostedZone> {
    try {
      const res = await this.route53.send(
        new CreateHostedZoneCommand({
          Name: domainName,
          CallerReference: `aws-infra-mgr-${Date.now()}`,
          HostedZoneConfig: comment ? { Comment: comment } : undefined,
        }),
      );
      if (!res.HostedZone) throw new Error('CreateHostedZone did not return HostedZone.');
      return res.HostedZone;
    } catch (error) {
      throw classifyAwsError(error, `Create hosted zone ${domainName}`);
    }
  }

  public async listRecords(hostedZoneId: string): Promise<ResourceRecordSet[]> {
    try {
      const res = await this.route53.send(
        new ListResourceRecordSetsCommand({ HostedZoneId: hostedZoneId }),
      );
      return res.ResourceRecordSets ?? [];
    } catch (error) {
      throw classifyAwsError(error, `List DNS records in zone ${hostedZoneId}`);
    }
  }

  public async findExistingRecord(
    hostedZoneId: string,
    recordName: string,
    recordType: string,
  ): Promise<ResourceRecordSet | null> {
    const records = await this.listRecords(hostedZoneId);
    const normalized = normalizeDnsName(recordName);
    return (
      records.find((r) => normalizeDnsName(r.Name ?? '') === normalized && r.Type === recordType) ??
      null
    );
  }

  public assertZoneAuthoritative(zoneName: string, domainName: string): void {
    if (!isZoneAuthoritativeForDomain(zoneName, domainName)) {
      throw new ValidationError(
        `Hosted zone '${zoneName}' is NOT authoritative for '${domainName}'.`,
      );
    }
  }

  public async upsertAlbAliasRecord(options: {
    hostedZoneId: string;
    hostedZoneName: string;
    domainName: string;
    albDnsName: string;
    albCanonicalHostedZoneId: string;
    includeIpv6AAAA?: boolean;
  }): Promise<void> {
    this.assertZoneAuthoritative(options.hostedZoneName, options.domainName);
    const fqdn = normalizeDnsName(options.domainName);
    const targetDns = normalizeDnsName(options.albDnsName);

    const changes: Array<{
      Action: 'UPSERT';
      ResourceRecordSet: ResourceRecordSet;
    }> = [
      {
        Action: 'UPSERT',
        ResourceRecordSet: {
          Name: fqdn,
          Type: 'A',
          AliasTarget: {
            HostedZoneId: options.albCanonicalHostedZoneId,
            DNSName: targetDns,
            EvaluateTargetHealth: true,
          },
        },
      },
    ];

    if (options.includeIpv6AAAA) {
      changes.push({
        Action: 'UPSERT',
        ResourceRecordSet: {
          Name: fqdn,
          Type: 'AAAA',
          AliasTarget: {
            HostedZoneId: options.albCanonicalHostedZoneId,
            DNSName: targetDns,
            EvaluateTargetHealth: true,
          },
        },
      });
    }

    try {
      await this.route53.send(
        new ChangeResourceRecordSetsCommand({
          HostedZoneId: options.hostedZoneId,
          ChangeBatch: {
            Comment: 'Managed by aws-infrastructure-manager',
            Changes: changes,
          },
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Upsert Route 53 Alias record ${options.domainName}`);
    }
  }

  public async upsertStandardRecord(options: {
    hostedZoneId: string;
    hostedZoneName: string;
    recordName: string;
    recordType: 'CNAME' | 'A' | 'TXT';
    values: string[];
    ttl?: number;
  }): Promise<void> {
    this.assertZoneAuthoritative(options.hostedZoneName, options.recordName);
    const fqdn = normalizeDnsName(options.recordName);

    try {
      await this.route53.send(
        new ChangeResourceRecordSetsCommand({
          HostedZoneId: options.hostedZoneId,
          ChangeBatch: {
            Comment: 'Managed by aws-infrastructure-manager',
            Changes: [
              {
                Action: 'UPSERT',
                ResourceRecordSet: {
                  Name: fqdn,
                  Type: options.recordType,
                  TTL: options.ttl ?? 300,
                  ResourceRecords: options.values.map((v) => ({ Value: v })),
                },
              },
            ],
          },
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Upsert DNS record ${options.recordName}`);
    }
  }

  public async deleteRecord(options: {
    hostedZoneId: string;
    recordSet: ResourceRecordSet;
  }): Promise<void> {
    try {
      await this.route53.send(
        new ChangeResourceRecordSetsCommand({
          HostedZoneId: options.hostedZoneId,
          ChangeBatch: {
            Changes: [
              {
                Action: 'DELETE',
                ResourceRecordSet: options.recordSet,
              },
            ],
          },
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Delete DNS record ${options.recordSet.Name}`);
    }
  }
}
