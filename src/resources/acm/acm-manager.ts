import {
  type ACMClient,
  type CertificateDetail,
  type CertificateSummary,
  DeleteCertificateCommand,
  DescribeCertificateCommand,
  ListCertificatesCommand,
  RequestCertificateCommand,
} from '@aws-sdk/client-acm';
import { pollWithBackoff } from '../../core/execution-engine.js';
import { classifyAwsError, ValidationError } from '../../utils/errors.js';
import { toAwsTags } from '../../utils/format.js';

export interface DnsValidationRecord {
  domainName: string;
  recordName: string;
  recordType: string;
  recordValue: string;
  validationStatus?: string;
}

export class AcmManager {
  constructor(
    private readonly acm: ACMClient,
    private readonly region: string,
  ) {}

  public async listCertificates(): Promise<CertificateSummary[]> {
    try {
      const res = await this.acm.send(new ListCertificatesCommand({}));
      return res.CertificateSummaryList ?? [];
    } catch (error) {
      throw classifyAwsError(error, 'List ACM certificates');
    }
  }

  public async describeCertificate(certificateArn: string): Promise<CertificateDetail> {
    try {
      const res = await this.acm.send(
        new DescribeCertificateCommand({ CertificateArn: certificateArn }),
      );
      if (!res.Certificate) {
        throw new Error(`Certificate ${certificateArn} not found.`);
      }
      return res.Certificate;
    } catch (error) {
      throw classifyAwsError(error, `Describe ACM certificate ${certificateArn}`);
    }
  }

  public validateCertificateForAlb(cert: CertificateDetail, albRegion: string): void {
    const arnParts = (cert.CertificateArn ?? '').split(':');
    const certRegion = arnParts[3];
    if (certRegion && certRegion !== albRegion) {
      throw new ValidationError(
        `ACM certificate region (${certRegion}) must match ALB region (${albRegion}).`,
      );
    }
    if (cert.Status !== 'ISSUED') {
      throw new ValidationError(
        `ACM certificate ${cert.CertificateArn} has status '${cert.Status}'. Certificate must be ISSUED before attaching to an HTTPS listener.`,
      );
    }
  }

  public extractDnsValidationRecords(cert: CertificateDetail): DnsValidationRecord[] {
    const records: DnsValidationRecord[] = [];
    for (const opt of cert.DomainValidationOptions ?? []) {
      if (opt.ResourceRecord?.Name && opt.ResourceRecord.Value && opt.ResourceRecord.Type) {
        records.push({
          domainName: opt.DomainName ?? '',
          recordName: opt.ResourceRecord.Name,
          recordType: opt.ResourceRecord.Type,
          recordValue: opt.ResourceRecord.Value,
          validationStatus: opt.ValidationStatus,
        });
      }
    }
    return records;
  }

  public async requestCertificate(options: {
    domainName: string;
    subjectAlternativeNames?: string[];
    tags?: Record<string, string>;
  }): Promise<{ certificateArn: string; validationRecords: DnsValidationRecord[] }> {
    try {
      const res = await this.acm.send(
        new RequestCertificateCommand({
          DomainName: options.domainName,
          SubjectAlternativeNames:
            options.subjectAlternativeNames && options.subjectAlternativeNames.length > 0
              ? options.subjectAlternativeNames
              : undefined,
          ValidationMethod: 'DNS',
          Tags: toAwsTags({ ManagedBy: 'aws-infrastructure-manager', ...options.tags }),
        }),
      );

      const certificateArn = res.CertificateArn;
      if (!certificateArn) throw new Error('RequestCertificate did not return CertificateArn.');

      // Poll briefly for ACM to populate DNS validation CNAME records
      const detail = await pollWithBackoff({
        label: 'ACM validation CNAME generation',
        initialDelayMs: 2000,
        maxDelayMs: 5000,
        timeoutMs: 60000,
        check: async () => {
          const d = await this.describeCertificate(certificateArn);
          const recs = this.extractDnsValidationRecords(d);
          return {
            done: recs.length > 0,
            statusText: `Waiting for ACM DNS validation records (${this.region})`,
            value: d,
          };
        },
      });

      return {
        certificateArn,
        validationRecords: this.extractDnsValidationRecords(detail),
      };
    } catch (error) {
      throw classifyAwsError(error, `Request ACM certificate for ${options.domainName}`);
    }
  }

  public async waitForCertificateIssued(
    certificateArn: string,
    options?: { timeoutMs?: number; signal?: AbortSignal; onProgress?: (s: string) => void },
  ): Promise<CertificateDetail> {
    return pollWithBackoff({
      label: `ACM certificate issuance (${certificateArn})`,
      initialDelayMs: 5000,
      maxDelayMs: 20000,
      timeoutMs: options?.timeoutMs ?? 600000,
      signal: options?.signal,
      onProgress: options?.onProgress,
      check: async () => {
        const d = await this.describeCertificate(certificateArn);
        if (
          d.Status === 'FAILED' ||
          d.Status === 'REVOKED' ||
          d.Status === 'VALIDATION_TIMED_OUT'
        ) {
          return {
            done: false,
            failed: true,
            reason: `Certificate entered status ${d.Status} (${d.FailureReason ?? 'unknown'})`,
          };
        }
        return {
          done: d.Status === 'ISSUED',
          statusText: `Certificate status: ${d.Status}`,
          value: d,
        };
      },
    });
  }

  public async deleteCertificate(certificateArn: string): Promise<void> {
    try {
      await this.acm.send(new DeleteCertificateCommand({ CertificateArn: certificateArn }));
    } catch (error) {
      throw classifyAwsError(error, `Delete ACM certificate ${certificateArn}`);
    }
  }
}
