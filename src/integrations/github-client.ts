import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import sodium from 'libsodium-wrappers';
import { AwsInfraError, ValidationError } from '../utils/errors.js';

const execFileAsync = promisify(execFile);

export interface ParsedGitHubRepo {
  owner: string;
  repo: string;
  suggestedBranch?: string;
}

export interface GhCliAccount {
  host: string;
  username: string;
  active: boolean;
  scopes?: string;
  state?: string;
}

export interface GhCliStatus {
  installed: boolean;
  authenticated: boolean;
  accountInfo?: string;
  activeAccount?: string;
  accounts: GhCliAccount[];
}

export function parseGhAuthStatusText(combinedOutput: string): GhCliAccount[] {
  const accounts: GhCliAccount[] = [];
  let currentHost = 'github.com';
  let lastAccount: GhCliAccount | null = null;

  for (const rawLine of combinedOutput.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;

    if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(line)) {
      currentHost = line;
      continue;
    }

    const acctMatch = line.match(/Logged in to ([^\s]+) account ([^\s(]+)/i);
    if (acctMatch) {
      lastAccount = {
        host: acctMatch[1] || currentHost,
        username: acctMatch[2]!,
        active: true,
        state: 'success',
      };
      accounts.push(lastAccount);
      continue;
    }

    const activeMatch = line.match(/Active account:\s*(true|false)/i);
    if (activeMatch && lastAccount) {
      lastAccount.active = activeMatch[1]!.toLowerCase() === 'true';
      continue;
    }

    const scopeMatch = line.match(/Token scopes:\s*(.+)$/i);
    if (scopeMatch && lastAccount) {
      lastAccount.scopes = scopeMatch[1]!.trim();
    }
  }

  return accounts;
}

export function parseGhAuthStatusJson(jsonOutput: string): GhCliAccount[] {
  const parsed = JSON.parse(jsonOutput) as {
    hosts?: Record<
      string,
      Array<{ login?: string; active?: boolean; scopes?: string; state?: string }>
    >;
  };
  const accounts: GhCliAccount[] = [];
  for (const [host, entries] of Object.entries(parsed.hosts ?? {})) {
    for (const entry of entries ?? []) {
      if (!entry.login) continue;
      accounts.push({
        host,
        username: entry.login,
        active: Boolean(entry.active),
        scopes: entry.scopes,
        state: entry.state,
      });
    }
  }
  return accounts;
}

export function parseGitHubRepoInput(input: string): ParsedGitHubRepo {
  const trimmed = input.trim().replace(/\.git$/, '');
  if (/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(trimmed)) {
    const [owner, repo] = trimmed.split('/') as [string, string];
    return { owner, repo };
  }

  try {
    const url = new URL(trimmed);
    if (!url.hostname.includes('github.com')) {
      throw new ValidationError(`Unsupported Git host '${url.hostname}'. Expected github.com.`);
    }
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 2) {
      throw new ValidationError(`Invalid GitHub repository URL: ${input}`);
    }
    const owner = parts[0]!;
    const repo = parts[1]!;
    let suggestedBranch: string | undefined;
    if (parts[2] === 'tree' && parts[3]) {
      suggestedBranch = parts.slice(3).join('/');
    }
    return { owner, repo, suggestedBranch };
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError(`Invalid GitHub repository format: ${input}`);
  }
}

export async function encryptSecretForGitHub(
  publicKeyBase64: string,
  secretValue: string,
): Promise<string> {
  await sodium.ready;
  const binKey = sodium.from_base64(publicKeyBase64, sodium.base64_variants.ORIGINAL);
  const binSec = sodium.from_string(secretValue);
  const encBytes = sodium.crypto_box_seal(binSec, binKey);
  return sodium.to_base64(encBytes, sodium.base64_variants.ORIGINAL);
}

async function runGhWithStdin(
  args: string[],
  stdinValue: string,
  envOverrides?: Record<string, string>,
): Promise<{ stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn('gh', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(envOverrides ? { env: { ...process.env, ...envOverrides } } : {}),
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(stderr.trim() || `gh exited with code ${code}`));
      }
    });
    child.stdin.write(stdinValue);
    child.stdin.end();
  });
}

export class GitHubIntegrationClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options?: { baseUrl?: string; fetchImpl?: typeof fetch }) {
    this.baseUrl = (options?.baseUrl ?? 'https://api.github.com').replace(/\/$/, '');
    this.fetchImpl = options?.fetchImpl ?? fetch;
  }

  public async detectGhCliStatus(): Promise<GhCliStatus> {
    try {
      await execFileAsync('gh', ['--version']);
    } catch {
      return { installed: false, authenticated: false, accounts: [] };
    }

    try {
      const { stdout } = await execFileAsync('gh', ['auth', 'status', '--json', 'hosts']);
      const accounts = parseGhAuthStatusJson(stdout).filter(
        (a) => !a.state || a.state === 'success',
      );
      if (accounts.length > 0) {
        const active = accounts.find((a) => a.active) ?? accounts[0];
        return {
          installed: true,
          authenticated: true,
          activeAccount: active?.username,
          accounts,
          accountInfo: accounts
            .map((a) => `${a.username}@${a.host}${a.active ? ' (active)' : ''}`)
            .join(' | '),
        };
      }
    } catch {
      // Fallback to plain-text parsing for older gh CLI releases
    }

    try {
      const { stdout, stderr } = await execFileAsync('gh', ['auth', 'status']);
      const combined = (stdout || stderr).trim();
      const accounts = parseGhAuthStatusText(combined);
      const active = accounts.find((a) => a.active) ?? accounts[0];
      return {
        installed: true,
        authenticated: accounts.length > 0 || /Logged in/i.test(combined),
        activeAccount: active?.username,
        accounts,
        accountInfo:
          accounts.length > 0
            ? accounts
                .map((a) => `${a.username}@${a.host}${a.active ? ' (active)' : ''}`)
                .join(' | ')
            : combined.split('\n').slice(0, 3).join(' | '),
      };
    } catch {
      return { installed: true, authenticated: false, accounts: [] };
    }
  }

  private async resolveGhCliEnv(ghUser?: string): Promise<Record<string, string> | undefined> {
    const cleanUser = ghUser?.trim();
    if (!cleanUser) return undefined;
    try {
      const { stdout } = await execFileAsync('gh', [
        'auth',
        'token',
        '--hostname',
        'github.com',
        '--user',
        cleanUser,
      ]);
      const token = stdout.trim();
      if (token) {
        return { GH_TOKEN: token };
      }
    } catch (err) {
      throw new ValidationError(
        `Could not resolve gh CLI token for account '${cleanUser}'. Run 'gh auth login' or verify account name.`,
        { cause: err },
      );
    }
    return undefined;
  }

  private async shouldUseGhCli(token?: string, preferGhCli = true): Promise<boolean> {
    if (token && token.trim().length > 0 && !preferGhCli) return false;
    if (token && token.trim().length > 0) return false;
    const status = await this.detectGhCliStatus();
    if (status.installed && status.authenticated) return true;
    if (!token?.trim()) {
      throw new ValidationError(
        status.installed
          ? 'gh CLI is installed but not logged in (`gh auth login`), and no GitHub PAT was provided.'
          : 'gh CLI is not installed, and no GitHub Personal Access Token was provided.',
      );
    }
    return false;
  }

  private async request<T>(
    path: string,
    token: string,
    init?: RequestInit,
  ): Promise<{ status: number; data: T }> {
    if (!token.trim()) {
      throw new ValidationError(
        'GitHub Personal Access Token (in-memory) is required when gh CLI is not used.',
      );
    }

    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token.trim()}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'aws-infrastructure-manager',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    });

    const text = await res.text();
    const data = text ? (JSON.parse(text) as T) : ({} as T);

    if (!res.ok) {
      const msg = (data as { message?: string })?.message ?? res.statusText;
      throw new AwsInfraError(
        `GitHub API error (${res.status}) on ${path}: ${msg}`,
        res.status === 401 || res.status === 403
          ? 'AWS_PERMISSION_ERROR'
          : res.status === 404
            ? 'AWS_NOT_FOUND'
            : res.status === 409
              ? 'AWS_CONFLICT'
              : 'AWS_API_ERROR',
        {
          remediation:
            'Verify your gh CLI login (`gh auth status`) or GitHub PAT permissions (repo, actions, secrets, variables).',
        },
      );
    }

    return { status: res.status, data };
  }

  public async listBranches(
    owner: string,
    repo: string,
    token?: string,
    preferGhCli = true,
    ghUser?: string,
  ): Promise<string[]> {
    if (await this.shouldUseGhCli(token, preferGhCli)) {
      const envOverrides = await this.resolveGhCliEnv(ghUser);
      const { stdout } = await execFileAsync(
        'gh',
        ['api', `repos/${owner}/${repo}/branches?per_page=100`, '--jq', '.[].name'],
        { encoding: 'utf8', ...(envOverrides ? { env: { ...process.env, ...envOverrides } } : {}) },
      );
      return stdout
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
    }

    const res = await this.request<Array<{ name: string }>>(
      `/repos/${owner}/${repo}/branches?per_page=100`,
      token!,
    );
    return res.data.map((b) => b.name);
  }

  public async upsertRepositorySecrets(
    owner: string,
    repo: string,
    secrets: Record<string, string>,
    options?: { token?: string; preferGhCli?: boolean; ghUser?: string },
  ): Promise<{ updated: string[]; method: 'gh-cli' | 'rest-api' }> {
    if (await this.shouldUseGhCli(options?.token, options?.preferGhCli ?? true)) {
      const envOverrides = await this.resolveGhCliEnv(options?.ghUser);
      const updated: string[] = [];
      for (const [name, value] of Object.entries(secrets)) {
        if (!value) continue;
        await runGhWithStdin(
          ['secret', 'set', name, '--repo', `${owner}/${repo}`],
          value,
          envOverrides,
        );
        updated.push(name);
      }
      return { updated, method: 'gh-cli' };
    }

    const token = options?.token ?? '';
    const pubKeyRes = await this.request<{ key_id: string; key: string }>(
      `/repos/${owner}/${repo}/actions/secrets/public-key`,
      token,
    );

    const updated: string[] = [];
    for (const [name, value] of Object.entries(secrets)) {
      if (!value) continue;
      const encryptedValue = await encryptSecretForGitHub(pubKeyRes.data.key, value);
      await this.request(
        `/repos/${owner}/${repo}/actions/secrets/${encodeURIComponent(name)}`,
        token,
        {
          method: 'PUT',
          body: JSON.stringify({
            encrypted_value: encryptedValue,
            key_id: pubKeyRes.data.key_id,
          }),
        },
      );
      updated.push(name);
    }
    return { updated, method: 'rest-api' };
  }

  public async upsertRepositoryVariables(
    owner: string,
    repo: string,
    variables: Record<string, string>,
    options?: { token?: string; preferGhCli?: boolean; ghUser?: string },
  ): Promise<{ updated: string[]; method: 'gh-cli' | 'rest-api' }> {
    if (await this.shouldUseGhCli(options?.token, options?.preferGhCli ?? true)) {
      const envOverrides = await this.resolveGhCliEnv(options?.ghUser);
      const updated: string[] = [];
      for (const [name, value] of Object.entries(variables)) {
        if (!value) continue;
        await execFileAsync(
          'gh',
          ['variable', 'set', name, '--repo', `${owner}/${repo}`, '--body', String(value)],
          envOverrides ? { env: { ...process.env, ...envOverrides } } : undefined,
        );
        updated.push(name);
      }
      return { updated, method: 'gh-cli' };
    }

    const token = options?.token ?? '';
    const updated: string[] = [];
    for (const [name, value] of Object.entries(variables)) {
      if (value === undefined || value === null || value === '') continue;
      const encodedName = encodeURIComponent(name);
      try {
        await this.request(`/repos/${owner}/${repo}/actions/variables/${encodedName}`, token, {
          method: 'PATCH',
          body: JSON.stringify({ name, value: String(value) }),
        });
      } catch (err) {
        if (err instanceof AwsInfraError && err.code === 'AWS_NOT_FOUND') {
          await this.request(`/repos/${owner}/${repo}/actions/variables`, token, {
            method: 'POST',
            body: JSON.stringify({ name, value: String(value) }),
          });
        } else {
          throw err;
        }
      }
      updated.push(name);
    }
    return { updated, method: 'rest-api' };
  }

  public async mergeBranch(options: {
    owner: string;
    repo: string;
    token?: string;
    preferGhCli?: boolean;
    ghUser?: string;
    base: string;
    head: string;
    commitMessage?: string;
  }): Promise<{
    merged: boolean;
    alreadyUpToDate: boolean;
    sha?: string;
    message: string;
    method: 'gh-cli' | 'rest-api';
  }> {
    const commitMsg =
      options.commitMessage ??
      `Merge ${options.head} into ${options.base} (configured via aws-infrastructure-manager)`;

    if (await this.shouldUseGhCli(options.token, options.preferGhCli ?? true)) {
      const envOverrides = await this.resolveGhCliEnv(options.ghUser);
      const { stdout } = await execFileAsync(
        'gh',
        [
          'api',
          '-X',
          'POST',
          `repos/${options.owner}/${options.repo}/merges`,
          '-f',
          `base=${options.base}`,
          '-f',
          `head=${options.head}`,
          '-f',
          `commit_message=${commitMsg}`,
        ],
        { encoding: 'utf8', ...(envOverrides ? { env: { ...process.env, ...envOverrides } } : {}) },
      );
      const parsed = stdout.trim() ? (JSON.parse(stdout) as { sha?: string }) : {};
      if (!stdout.trim()) {
        return {
          merged: false,
          alreadyUpToDate: true,
          message: `Branch '${options.base}' already contains '${options.head}'.`,
          method: 'gh-cli',
        };
      }
      return {
        merged: true,
        alreadyUpToDate: false,
        sha: parsed.sha,
        message: `Merged '${options.head}' into '${options.base}' via gh CLI (${parsed.sha ?? 'ok'}).`,
        method: 'gh-cli',
      };
    }

    const res = await this.request<{ sha?: string; message?: string }>(
      `/repos/${options.owner}/${options.repo}/merges`,
      options.token!,
      {
        method: 'POST',
        body: JSON.stringify({
          base: options.base,
          head: options.head,
          commit_message: commitMsg,
        }),
      },
    );

    if (res.status === 204) {
      return {
        merged: false,
        alreadyUpToDate: true,
        message: `Branch '${options.base}' already contains all commits from '${options.head}'.`,
        method: 'rest-api',
      };
    }

    return {
      merged: true,
      alreadyUpToDate: false,
      sha: res.data.sha,
      message: `Merged '${options.head}' into '${options.base}' (${res.data.sha ?? 'ok'}).`,
      method: 'rest-api',
    };
  }
}
