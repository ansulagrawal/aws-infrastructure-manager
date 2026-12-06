export interface OrganizationDefaults {
  companyName: string;
  companySlug: string;
  githubOrg: string;
  baseDomain: string;
  sharedAlbName: string;
}

export interface OrganizationOverrides {
  companyName?: string;
  companySlug?: string;
  githubOrg?: string;
  baseDomain?: string;
  sharedAlbName?: string;
}

export function slugifyOrgName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'acme';
}

function toDisplayName(slugOrName: string): string {
  const trimmed = slugOrName.trim();
  if (!trimmed) return 'Acme';
  if (/[A-Z]/.test(trimmed)) return trimmed;
  return trimmed
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/**
 * Resolves organization / company naming defaults from saved settings -> environment variables -> 'acme' fallback.
 */
export function resolveOrgDefaults(overrides?: OrganizationOverrides): OrganizationDefaults {
  const envCompany =
    process.env['AWS_INFRA_COMPANY_NAME'] ??
    process.env['COMPANY_NAME'] ??
    process.env['AWS_INFRA_ORG_NAME'] ??
    process.env['ORG_NAME'];

  const envSlug = process.env['AWS_INFRA_COMPANY_SLUG'] ?? process.env['COMPANY_SLUG'];

  const rawCompany = overrides?.companyName?.trim() || envCompany?.trim() || 'Acme';
  const companySlug = slugifyOrgName(
    overrides?.companySlug?.trim() || envSlug?.trim() || rawCompany,
  );
  const companyName = toDisplayName(rawCompany);

  const envGithubOrg = process.env['AWS_INFRA_GITHUB_ORG'] ?? process.env['GITHUB_ORG'];
  const githubOrg =
    overrides?.githubOrg?.trim() ||
    envGithubOrg?.trim() ||
    (companySlug === 'acme' ? 'acme-corp' : companySlug);

  const envDomain = process.env['AWS_INFRA_BASE_DOMAIN'] ?? process.env['BASE_DOMAIN'];
  const baseDomain = overrides?.baseDomain?.trim() || envDomain?.trim() || 'example.com';

  const envAlb = process.env['AWS_INFRA_SHARED_ALB'] ?? process.env['SHARED_ALB_NAME'];
  const sharedAlbName = overrides?.sharedAlbName?.trim() || envAlb?.trim() || 'shared-app-lb';

  return {
    companyName,
    companySlug,
    githubOrg,
    baseDomain,
    sharedAlbName,
  };
}
