# Configuration, Environment Variables & Local Storage

Complete reference for environment variables (`.env`), CLI startup flags, persistent YAML configuration under `~/.aws-infrastructure-manager/`, default security settings, and logging behavior.

---

## 1. Environment Variables (`.env`)

Bun automatically loads `.env` from the repository root on startup. Start from [.env.example](../.env.example):

```env
# Optional organization / company naming defaults (fallback: acme / example.com / shared-app-lb)
AWS_INFRA_COMPANY_NAME=acme
AWS_INFRA_COMPANY_SLUG=acme
AWS_INFRA_GITHUB_ORG=acme-corp
AWS_INFRA_BASE_DOMAIN=example.com
AWS_INFRA_SHARED_ALB=shared-app-lb

# Optional AWS CLI profile & default region
# AWS_PROFILE=my-profile
# AWS_REGION=ap-south-1
```

### 1.1 Complete Supported Environment Variables Table

Resolved in [src/config/org-defaults.ts](../src/config/org-defaults.ts), [src/config/config-manager.ts](../src/config/config-manager.ts), [src/core/credential-manager.ts](../src/core/credential-manager.ts), [src/dashboard/cli.ts](../src/dashboard/cli.ts), and [src/core/logger.ts](../src/core/logger.ts):

| Variable | Aliases Accepted | Default / Fallback | Purpose |
| --- | --- | --- | --- |
| `AWS_INFRA_COMPANY_NAME` | `COMPANY_NAME`, `AWS_INFRA_ORG_NAME`, `ORG_NAME` | `Acme` | Human-readable organization/company label displayed in Web UI presets and defaults |
| `AWS_INFRA_COMPANY_SLUG` | `COMPANY_SLUG` | Slugified `companyName` (`acme`) | Lowercase `[a-z0-9-]` slug used in default resource/app names |
| `AWS_INFRA_GITHUB_ORG` | `GITHUB_ORG` | `acme-corp` (when slug is `acme`) or `<companySlug>` | Default GitHub owner/org suggested in Blue/Green & React GitHub inputs |
| `AWS_INFRA_BASE_DOMAIN` | `BASE_DOMAIN` | `example.com` | Default base domain used for host-header & CloudFront examples |
| `AWS_INFRA_SHARED_ALB` | `SHARED_ALB_NAME` | `shared-app-lb` | Default shared ALB name pre-selected in Blue/Green EC2 + GitHub provisioning |
| `AWS_INFRA_MANAGER_HOME` | — | `~/.aws-infrastructure-manager` | Overrides local storage directory for settings, manifests, blueprints, logs, and history |
| `AWS_PROFILE` | — | — | Default AWS named or SSO profile on startup |
| `AWS_REGION` | `AWS_DEFAULT_REGION` | `us-east-1` (`settings.yaml`) | Default active AWS region |
| `AWS_ACCESS_KEY_ID` | — | — | Used by AWS SDK v3 default credential chain (in-memory only) |
| `AWS_SECRET_ACCESS_KEY` | — | — | Used by AWS SDK v3 default credential chain (in-memory only) |
| `AWS_SESSION_TOKEN` | — | — | Optional STS session token when supplying temporary env credentials |
| `AWS_WEB_IDENTITY_TOKEN_FILE` + `AWS_ROLE_ARN` | — | — | Standard Web Identity OIDC federation credentials |
| `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` / `FULL_URI` | — | — | ECS / container IAM role credentials |
| `RUN_INTEGRATION_TESTS` | — | Unset | Enables read-only live integration tests (`RUN_INTEGRATION_TESTS=1 bun run test:integration`) |

### 1.2 Organization Default Precedence (`resolveOrgDefaults`)

1. Saved **`settings.yaml` -> `organization`** (edited in **History & Settings** or `POST /api/settings`) — highest priority
2. **Environment variables** (`AWS_INFRA_*` or short alias `COMPANY_NAME`, `BASE_DOMAIN`, etc.)
3. **Neutral international fallback** (`Acme` / `acme` / `acme-corp` / `example.com` / `shared-app-lb`)

---

## 2. Startup CLI & Dashboard Flags

### CLI (`bun run dev [options]`)

- `-p, --profile <name>` — Authenticate with a specific AWS named/SSO profile at startup
- `-r, --region <region>` — Set active AWS region (e.g., `ap-south-1`)
- `--validate-blueprint <path>` — Validate a YAML blueprint file offline and print its ASCII dependency graph (`exit 0` or `exit 1`)
- `-v, --version` — Print `aws-infrastructure-manager v1.0.0`
- `-h, --help` — Print help text

### Dashboard (`bun run dashboard [options]`)

- `--profile <name>` / `-p` — Initial AWS profile
- `--region <region>` / `-r` — Initial AWS region
- `--port <number>` — Local HTTP port (default `4310`; always bound to `127.0.0.1`)
- `--no-auth` — Skip initial credential lookup and boot directly into browser authentication

---

## 3. Persistent YAML Configuration (`settings.yaml` & `defaults.yaml`)

Validated strictly by Zod in [src/config/schemas/index.ts](../src/config/schemas/index.ts):

### 3.1 `config/settings.yaml` (`settingsSchema`)

| Key | Default | Description |
| --- | --- | --- |
| `defaultRegion` | `'us-east-1'` | Default region when no env/CLI flag is passed |
| `defaultProfile` | `undefined` | Optional saved AWS profile name |
| `defaultEnvironment` | `'development'` | `production` \| `staging` \| `development` \| `sandbox` |
| `confirmAccountBeforeDestructive` | `true` | Requires verifying the 12-digit AWS account ID before deletes |
| `showCostEstimates` | `true` | Computes AWS Pricing estimates before provisioning |
| `preferCloudFormationForStacks` | `true` | Uses CloudFormation Change Sets for complete application stacks |
| `logLevel` | `'info'` | `'fatal' \| 'error' \| 'warn' \| 'info' \| 'debug'` (hot-reloadable via Web UI / `POST /api/settings`) |
| `consoleLogging` | `true` | Echoes Pino logs to terminal stdout |
| `pollingIntervalMs` | `5000` | Poll interval for stack/ACM/EC2/ECS waiters (`1000`–`60000` ms) |
| `pollingTimeoutMs` | `900000` | Max wait timeout (`30000`–`3600000` ms, default 15 minutes) |
| `blueGreenDefaults` | `{ preferredAlbName: 'shared-app-lb', bluePort: 5001, greenPort: 5002, containerPort: 80, healthCheckPath: '/health' }` | Saved UI defaults for Blue/Green provisioner |
| `reactFrontendDefaults` | `{ region: 'ap-south-1', spaRoutingFallback: true, certificateMode: 'none' }` | Saved UI defaults for React S3 + CloudFront provisioner |
| `organization` | Optional overrides | Overrides `.env` for `companyName`, `companySlug`, `githubOrg`, `baseDomain`, `sharedAlbName` |

### 3.2 `config/defaults.yaml` (`defaultsConfigSchema`)

| Key | Default | Description |
| --- | --- | --- |
| `tags` | `{ ManagedBy: 'aws-infrastructure-manager' }` | Default tags attached to provisioned resources |
| `vpcCidr` | `'10.0.0.0/16'` | Default CIDR when creating new VPCs |
| `s3` | `{ versioning: true, encryption: 'AES256', blockPublicAccess: true }` | Safe S3 bucket defaults |
| `rds` | `{ publiclyAccessible: false, storageEncrypted: true, backupRetentionPeriod: 7, deletionProtection: true }` | Safe RDS defaults |
| `ecs` | `{ cpu: 512, memory: 1024, desiredCount: 2, logRetentionDays: 30 }` | Safe ECS Fargate defaults |

---

## 4. Local Directory Layout (`~/.aws-infrastructure-manager/`)

Initialized with strict `0700` directory permissions and `0600` file permissions by `ConfigManager.ensureInitialized()`:

```text
~/.aws-infrastructure-manager/  (or $AWS_INFRA_MANAGER_HOME)
├── config/
│   ├── settings.yaml           # Runtime app settings & org overrides
│   ├── defaults.yaml           # Infrastructure security & resource defaults
│   └── shared-resources.yaml   # Tracks shared resources & app dependents for deletion safety
├── profiles/                   # Profile metadata (never stores raw secrets)
├── blueprints/
│   ├── applications/           # Saved YAML blueprints, .bluegreen.yaml, .frontend.yaml
│   ├── ec2/
│   ├── rds/
│   └── s3/
├── deployments/
│   ├── production/             # Deployment manifests per app
│   ├── staging/
│   ├── development/
│   └── sandbox/
├── history/                    # Audit operation records (GET /api/history)
├── logs/                       # Structured Pino JSON logs (never logs plaintext secrets)
├── backups/                    # State/template backups
└── cache/                      # Cached non-sensitive lookups
```

---

## 5. Runtime Networking Note (Bun & `MaxListenersExceededWarning`)

All AWS SDK v3 clients share non-keepalive agents (`sharedAwsHttpAgent` and `sharedAwsHttpsAgent`) from [src/aws/clients/http-agent.ts](../src/aws/clients/http-agent.ts):

- `keepAlive: false`, `maxSockets: 50`, and `maxCachedSessions: 0` on `sharedAwsHttpsAgent`
- `http.globalAgent` and `https.globalAgent` also disable `keepAlive` (`false`) so nested AWS SDK credential/role helpers cannot fall back to Bun's keep-alive pool
- `setMaxListeners(50)` applied on both agents and constructed TLS sockets (`createConnection`), preventing Bun `TLSSocket` `MaxListenersExceededWarning` during concurrent tab switches and discovery scans (`collectLiveInfrastructureOverview`, `/api/bluegreen/bootstrap`, etc.)
