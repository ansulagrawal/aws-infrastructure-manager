# DotNet Blue/Green EC2 + ECR + Shared ALB + GitHub CI/CD Guide

This guide documents every AWS resource, IAM role/policy, Security Group rule, GitHub Actions secret & variable, HTTP API endpoint, and day-2 reconfiguration option used for **DotNet Blue/Green EC2 deployments** (`BlueGreenEc2Orchestrator`).

> **Note:** All built-in presets dynamically read organization defaults (`AWS_INFRA_COMPANY_NAME`, `AWS_INFRA_COMPANY_SLUG`, `AWS_INFRA_GITHUB_ORG`, `AWS_INFRA_BASE_DOMAIN`, `AWS_INFRA_SHARED_ALB`) from `.env` or UI **History & Settings**, falling back to `acme` / `example.com` / `shared-app-lb` when unset.

---

## 1. Architecture & Resource Topology

When deploying multiple DotNet services behind a single existing Application Load Balancer (e.g., `shared-app-lb`), **each service gets its own isolated infrastructure** while **sharing only the ALB and HTTPS/HTTP listener** via host-header routing (`<app>.example.com`):

```text
Internet
  └── Shared ALB (e.g. shared-app-lb, HTTPS :443)
        ├── Rule P10: Host == crm.api.example.com
        │     ├── Forward 100% -> <app1>-blue-tg  (:5001) ──┐
        │     └── Forward   0% -> <app1>-green-tg (:5002) ──┴─> Dedicated EC2 #1 (Docker + SSM) <── ECR Repo #1
        │
        └── Rule P20: Host == api.example.com
              ├── Forward 100% -> <app2>-blue-tg  (:5001) ──┐
              └── Forward   0% -> <app2>-green-tg (:5002) ──┴─> Dedicated EC2 #2 (Docker + SSM) <── ECR Repo #2
```

### What Gets Created / Shared Per Application

| Component | Ownership | Notes |
| :--- | :--- | :--- |
| **Shared ALB & Listener** | Shared (`reused-external`) | Inspected to obtain VPC ID, ALB Security Groups, and next non-conflicting priority (`suggestNextAvailablePriority`). |
| **ECR Repository** | Dedicated per app | Created with `scanOnPush: true`, `AES256` encryption, `IMMUTABLE` (default) or `MUTABLE` tags, and keep-last-30 lifecycle policy. Can also reuse existing repo. |
| **EC2 Security Group** | Dedicated per app | Created in ALB's VPC; **ingress restricted solely to the ALB's Security Group(s)** on `BLUE_PORT` (`5001`) and `GREEN_PORT` (`5002`) TCP — zero `0.0.0.0/0` SSH/app exposure. |
| **EC2 IAM Instance Profile** | Dedicated per app | `<appName>-<env>-ec2-role` (`ec2.amazonaws.com` trust). Attaches AWS managed policies listed in [Section 3.1](#31-ec2-instance-profile-permissions). |
| **EC2 Instance** | Dedicated per app | Amazon Linux 2023 (`dnf install -y docker jq`) or Ubuntu (`apt-get install -y docker.io curl jq unzip`) with Docker enabled and `amazon-ssm-agent` active, encrypted `gp3` volume (`30 GB`), IMDSv2. |
| **Blue & Green Target Groups** | Dedicated per app | Two HTTP `instance` target groups (`<app>-blue-tg` on `5001`, `<app>-green-tg` on `5002`) sharing `HEALTH_PATH` (default `/health`). |
| **ALB Weighted Forward Rule** | Dedicated per app | Host-header match (`[domainName]`) with initial weighted forward action (`Blue = 100`, `Green = 0`) so CI/CD active-slot detection works on the very first deploy. |
| **Route 53 Alias Record** | Optional | If an authoritative Route 53 Hosted Zone is selected, creates/updates Alias `A` record pointing `domainName -> alb.DNSName`; otherwise prints external CNAME target guidance. |
| **GitHub OIDC Deploy Role** | Dedicated per app | `<appName>-<env>-github-deploy-role` trusted exclusively for `repo:<owner>/<repo>:*` with scoped ECR, SSM, and ELBv2 permissions ([Section 3.2](#32-github-actions-oidc-deploy-role)). |

---

## 2. Step-by-Step Provisioning Pipeline (10 Tracked Steps)

`BlueGreenEc2Orchestrator.provision` executes 10 logged steps via `StepTracker`, printing `[STEP k/10 START|DONE|FAILED] ... (completed/10 completed)` to both server console/log file and live dashboard SSE stream:

1. **Inspect Shared ALB & Listeners** — validates VPC ID, attached ALB Security Groups, and chosen Listener ARN.
2. **Provision / Reuse Dedicated ECR Repository** — creates or fetches the app's container registry.
3. **Provision / Reuse Isolated EC2 Security Group** — opens `bluePort` and `greenPort` TCP solely from the shared ALB's SG(s).
4. **Ensure EC2 IAM Instance Profile** — creates/reuses `<app>-<env>-ec2-role` + instance profile.
5. **Launch / Reuse Dedicated EC2 Instance (Docker + SSM)** — launches EC2 with Docker/SSM bootstrap script (`buildDockerSsmBootstrapUserData`) and waits until running.
6. **Ensure Blue Target Group** — creates or reuses Blue `instance` target group.
7. **Ensure Green Target Group** — creates or reuses Green `instance` target group.
8. **Configure Shared ALB Host-Header Weighted Listener Rule** — creates a new weighted rule (`Blue=100, Green=0`) at the next available priority or modifies a selected `existingListenerRuleArn`.
9. **Configure Optional Route 53 Alias DNS Record** — upserts Alias `A` record or returns external DNS CNAME instructions.
10. **Create GitHub OIDC Deploy Role & Save Manifest** — creates/updates the OIDC role, registers shared ALB dependency, and saves the local deployment manifest.

### One-by-One Step Mode & Step 4 Validation

Inside the **`Blue/Green EC2 + GitHub`** UI tab, you can either click **`Run All Step 1 AWS Resources (1a–1g)`** or run each stage **one by one** using **`Run Next Incomplete Step`** or individual **`Run Step`** buttons (`POST /api/bluegreen/provision-step`):

- **`1a. ALB & Listener`** (`inspect-alb`) → **`1b. ECR Repo`** (`ecr`) → **`1c. SG & IAM Role`** (`sg-and-iam`) → **`1d. EC2 Host`** (`ec2`) → **`1e. Blue/Green TGs`** (`target-groups`) → **`1f. ALB Rule & DNS`** (`alb-rule-and-dns`) → **`1g. OIDC & Manifest`** (`oidc-and-manifest`)
- Each completed step auto-fills Card 5 (`AWS_ROLE_ARN`, `ECR_REPOSITORY`, `EC2_INSTANCE_ID`, `BLUE_TG_ARN`, `GREEN_TG_ARN`, `LISTENER_RULE_ARN`) and unlocks **Step 2 (GitHub Secrets + Optional Extra `KEY=VALUE` Secrets)** → **Step 3 (`setup -> main` Branch Merge)** → **Step 4 (`POST /api/bluegreen/validate` checking EC2 + SSM Online, Target Group Health, ALB Rule, GitHub repo, and HTTPS `/health`)**.

---

## 3. IAM Roles & Permissions Required

### 3.1 EC2 Instance Profile Permissions

Created via `APPROVED_EC2_MANAGED_POLICIES` in `src/permissions/permission-presets.ts` when `existingInstanceProfileNameOrArn` is not specified:

- **Trust Principal**: `ec2.amazonaws.com`
- **Managed Policies Attached**:
  1. `arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore` — enables GitHub Actions remote deployment commands over AWS Systems Manager (`ssm:SendCommand`) without opening SSH port 22.
  2. `arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly` — allows `docker pull` from Amazon ECR on the EC2 host.

### 3.2 GitHub Actions OIDC Deploy Role

Ensures the account-level OIDC provider `https://token.actions.githubusercontent.com` exists (`ClientIDList: ['sts.amazonaws.com']`), then creates `<appName>-<env>-github-deploy-role` (`createLeastPrivilegeGitHubDeployRole`):

**Trust Policy (`AssumeRolePolicyDocument`):**
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com"
        },
        "StringLike": {
          "token.actions.githubusercontent.com:sub": "repo:<OWNER>/<REPO>:*"
        }
      }
    }
  ]
}
```

**Inline Policy (`AwsInfraMgr_BlueGreenGitHubDeploy`):**

| Statement Sid | Actions | Scoped Resource | Purpose |
| :--- | :--- | :--- | :--- |
| `AwsInfraMgr_EcrAuth` | `ecr:GetAuthorizationToken` | `*` | Obtain temporary Docker login token for ECR |
| `AwsInfraMgr_EcrRepoPush` | `ecr:BatchCheckLayerAvailability`, `ecr:GetDownloadUrlForLayer`, `ecr:BatchGetImage`, `ecr:PutImage`, `ecr:InitiateLayerUpload`, `ecr:UploadLayerPart`, `ecr:CompleteLayerUpload`, `ecr:BatchDeleteImage` | `arn:aws:ecr:<REGION>:<ACCOUNT_ID>:repository/<ECR_REPO>` | Push new container images and prune old images for this app's repo only |
| `AwsInfraMgr_SsmDeployInstance` | `ssm:SendCommand` | Instance `arn:aws:ec2:<REGION>:<ACCOUNT_ID>:instance/<INSTANCE_ID>` and `AWS-RunShellScript` | Execute Blue/Green container startup/stop commands on the app's EC2 host only |
| `AwsInfraMgr_SsmInvocationStatus` | `ssm:GetCommandInvocation` | `*` | Poll SSM command execution status |
| `AwsInfraMgr_AlbBlueGreen` | `elasticloadbalancing:DescribeRules`, `elasticloadbalancing:ModifyRule`, `elasticloadbalancing:RegisterTargets`, `elasticloadbalancing:DeregisterTargets`, `elasticloadbalancing:DescribeTargetHealth` | `*` *(Condition: `aws:RequestedRegion == <REGION>`)* | Inspect active Blue/Green slot weights, register new slot container, wait for target health, shift traffic, and deregister old slot |

---

## 4. Required GitHub Actions Secrets & Variables

Matched directly to `.github/workflows/deploy.yml`:

### Repository Secrets (`gh secret set` or GitHub REST sealed-box API)

| Secret Key | Example Value | Description |
| :--- | :--- | :--- |
| `AWS_ROLE_ARN` | `arn:aws:iam::123456789012:role/acme-core-api-production-github-deploy-role` | GitHub OIDC IAM role assumed by `aws-actions/configure-aws-credentials` |
| `AWS_REGION` | `ap-south-1` | Target AWS region |
| `AWS_ACCOUNT_ID` | `123456789012` | 12-digit AWS account ID |
| `ECR_REPOSITORY` | `acme-core-api` | Dedicated ECR repository name |
| `EC2_INSTANCE_ID` | `i-0abc123456789def0` | Dedicated EC2 instance ID |
| `BLUE_TG_ARN` | `arn:aws:elasticloadbalancing:ap-south-1:123456789012:targetgroup/acme-core-api-blue-tg/...` | Blue Target Group ARN |
| `GREEN_TG_ARN` | `arn:aws:elasticloadbalancing:ap-south-1:123456789012:targetgroup/acme-core-api-green-tg/...` | Green Target Group ARN |
| `LISTENER_RULE_ARN` | `arn:aws:elasticloadbalancing:ap-south-1:123456789012:listener-rule/app/shared-app-lb/...` | Weighted Forward ALB Listener Rule ARN |

### Repository Variables (`gh variable set` or GitHub REST variables API)

| Variable Key | Default Value | Description |
| :--- | :--- | :--- |
| `APP_NAME` | `acme-core-api` | Container/application identifier on the EC2 host |
| `BLUE_PORT` | `5001` | Host EC2 port bound for Blue container slot |
| `GREEN_PORT` | `5002` | Host EC2 port bound for Green container slot |
| `CONTAINER_PORT` | `80` | Internal port exposed by the DotNet Docker image (`80` for DotNet/PHP, `8000` for Python) |
| `HEALTH_PATH` | `/health` | HTTP health check endpoint path checked by ALB Target Groups and `deploy.yml` |

> **Security:** GitHub tokens (`ghp_...`) entered in the UI are used in memory only and never persisted to disk, blueprints, or server logs. When `gh` CLI is authenticated locally (`gh auth status`), `GitHubIntegrationClient` automatically uses `gh` CLI via stdin.

---

## 5. DotNet Application Requirements (`Dockerfile` & `/health`)

To work cleanly with the provisioned EC2 host, Target Groups, and `deploy.yml`:

1. **Container Port**: DotNet `Dockerfile` should expose port `80` (`ASPNETCORE_URLS=http://+:80` / `ENV ASPNETCORE_HTTP_PORTS=80`), or adjust `CONTAINER_PORT` in the dashboard/template to match your `EXPOSE` port (for example `8080`).
2. **Health Endpoint**: Return HTTP `200 OK` on `GET /health` (or match your custom `HEALTH_PATH`), e.g.:
   ```csharp
   app.MapGet("/health", () => Results.Ok(new { status = "healthy" }));
   ```
3. **ECR Platform**: Defaults match `linux/amd64` (`t3.*` / `m6i.*` x86_64 AMIs). Select matching AMI architecture if launching Graviton (`t4g.*`).
4. **SSM Readiness**: Wait ~60–90 seconds after a brand-new EC2 instance launches for `cloud-init` to finish installing Docker before triggering the first `deploy.yml` run.

---

## 6. Blueprint YAML Templates

Reusable templates live in `blueprints/` (and user-saved templates live in `~/.aws-infrastructure-manager/blueprints/applications/`):

- [blueprints/acme-core-api.bluegreen.yaml](../../blueprints/acme-core-api.bluegreen.yaml)
- [blueprints/acme-crm-api.bluegreen.yaml](../../blueprints/acme-crm-api.bluegreen.yaml)

Example schema:
```yaml
templateId: acme-core-api
appName: acme-core-api
environment: production
region: ap-south-1
domainName: api.example.com
preferredAlbName: shared-app-lb
ec2:
  osFamily: amazon-linux-2023
  instanceType: t3.small
  associatePublicIp: false
  rootVolumeSizeGb: 30
ecr:
  repositoryName: acme-core-api
  useExisting: false
  imageTagMutability: IMMUTABLE
blueGreen:
  bluePort: 5001
  greenPort: 5002
  containerPort: 80
  healthCheckPath: /health
github:
  repoUrlOrSlug: https://github.com/acme-corp/acme-core-api
  sourceBranch: setup
  targetBranch: main
  createOidcRole: true
```

---

## 7. Dashboard UI Workflow (`Blue/Green EC2 + GitHub`)

1. Start the local dashboard:
   ```zsh
   bun run dashboard
   ```
2. Open **Blue/Green EC2 + GitHub** in the sidebar:
   - Choose a preset or saved `.bluegreen.yaml` template (every field remains editable anytime).
   - Select **AWS Region** (reloads ALBs, VPC subnets, Security Groups, AMIs, Key Pairs, EC2 instances, Target Groups, and ECR repos live).
   - Select **Shared ALB** (`shared-app-lb`), **HTTPS :443 Listener**, **Priority**, and optional **Route 53 Zone**.
   - Click **Fetch GitHub Branches** to populate Source (`setup`) and Target (`main`) branches dynamically.
   - Click **Step 1: Provision AWS Resources** and monitor the 10 steps (`k/10 completed`) in the inline step tracker & bottom **Server Logs** drawer.
   - Review the populated Secrets & Variables preview (edit any value if needed), then click **Step 2: Push Secrets & Variables to GitHub** or **Step 2 + 3: Push Secrets/Vars & Merge Branch**.

---

## 8. API Endpoints & Reconfiguring Existing Deployments Anytime

All operations are logged with `completed/total` step progress and are inspectable via `GET /api/server-logs`, `GET /api/logs/stream` (SSE), and `GET /api/jobs/:jobId`:

| Endpoint | Purpose |
| :--- | :--- |
| `GET /api/bluegreen/bootstrap?region=<r>` | Loads selectable ALBs, listeners, existing rules, VPCs/subnets, SGs, AMIs, EC2s, ECRs, Target Groups, IAM roles, Route 53 zones, presets, and `gh` CLI status. |
| `POST /api/bluegreen/templates` | Saves a custom `.bluegreen.yaml` template (sensitive keys automatically redacted). |
| `POST /api/bluegreen/provision` | Runs the 10-step Blue/Green AWS provisioning pipeline (supports creating new or reusing any combination of existing ECR, EC2, SG, IAM profile, Blue/Green TGs, Listener Rule, OIDC role). |
| `POST /api/bluegreen/reconfigure` | Updates **existing** Blue/Green Target Group `healthCheckPath`, EC2 target port registration, ALB weighted listener rule host-header & Blue/Green traffic weights, and Route 53 Alias anytime (3 tracked steps). |
| `POST /api/github/branches` | Lists branches from the target GitHub repository using `gh` CLI or in-memory PAT. |
| `POST /api/github/configure` | Upserts Secrets + Variables + optional Branch Merge (2–3 tracked steps). |
| `POST /api/github/merge` | Merges `head` (e.g. `setup`) into `base` (e.g. `main`) to trigger `deploy.yml`. |
