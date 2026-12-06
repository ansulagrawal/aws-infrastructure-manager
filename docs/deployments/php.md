# PHP Blue/Green EC2 + ECR + Shared ALB Deployment Guide

Complete reference for provisioning and deploying containerized **PHP APIs / Web Services** (PHP-FPM + Nginx or Apache) using the **Blue/Green EC2 + ECR + Shared ALB + GitHub CI/CD** workflow (`php-bluegreen` preset).

If you want full `.NET` or `Python` equivalents, see [dotnet.md](dotnet.md) and [python.md](python.md). For organization-level `.env` overrides (`AWS_INFRA_*`), see [Configuration & Environment Guide](../configuration.md).

---

## 1. Architecture Overview

Each application receives an **isolated ECR repository, EC2 Docker host (managed via AWS SSM), Security Group, and Blue/Green Target Groups**, while sharing an existing **Application Load Balancer (`shared-app-lb`)** via host-header routing:

```text
Internet (HTTPS :443 / HTTP :80)
  └──► Shared ALB (e.g. shared-app-lb)
         │  Listener Rule (Host header: php-api.example.com)
         ├──► Weighted Target Groups:
         │      ├── <app>-<env>-blue  (EC2 Port 5001, initial weight 100)
         │      └── <app>-<env>-green (EC2 Port 5002, initial weight 0)
         ▼
EC2 Docker Host (SSM-managed, No SSH required)
  ├── Container "blue"  : -p 5001:80  ──► PHP runtime listens on port 80
  └── Container "green" : -p 5002:80  ──► PHP runtime listens on port 80
         ▲
         │  docker pull (via Instance Profile ECR ReadOnly)
Amazon ECR Repository (<app-slug>)
         ▲
         │  docker push + SSM RunCommand + ELBv2 ModifyRule
GitHub Actions (OIDC role: AwsInfraMgr_BlueGreenGitHubDeploy -> AWS_ROLE_ARN)
```

---

## 2. Preset Defaults & Blueprint Template

Built-in preset `php-bluegreen` (see [blueprints/php-bluegreen.bluegreen.yaml](../../blueprints/php-bluegreen.bluegreen.yaml) and `getBuiltinBlueGreenPresets()` in [bluegreen-ec2-orchestrator.ts](../../src/deployments/bluegreen-ec2/bluegreen-ec2-orchestrator.ts)):

| Setting | Value | Notes |
| --- | --- | --- |
| `templateId` | `php-bluegreen` | Standard PHP Blue/Green preset |
| `BLUE_PORT` | `5001` | Host port mapped to the Blue container |
| `GREEN_PORT` | `5002` | Host port mapped to the Green container |
| `CONTAINER_PORT` | `80` | PHP container listening port (`nginx`/`apache2`/built-in HTTP) |
| `HEALTH_PATH` | `/health` | Target group HTTP health check path (200–399 match) |
| `preferredAlbName` | `shared-app-lb` | Override via `AWS_INFRA_SHARED_ALB` or Dashboard **Settings** |
| Target Group Protocol | `HTTP` | `targetType: 'instance'`, ALB terminates HTTPS TLS |

> [!TIP]
> Ensure your PHP web server inside the container (e.g., Nginx + PHP-FPM or Apache `mod_php`) serves `GET /health` with HTTP `200` on port `80` without redirecting to HTTPS (`301`/`302`), because the ALB forwards health probes over plain HTTP directly to `5001` / `5002`.

---

## 3. Prerequisites & Organization Defaults

1. **AWS Authentication**: Valid AWS credentials verified by `STS GetCallerIdentity` (see [Authentication Guide](../authentication.md)).
2. **Existing Shared ALB & VPC**:
   - An existing shared ALB (default `shared-app-lb`, or set `AWS_INFRA_SHARED_ALB`).
   - An HTTPS (`:443`) listener (preferred) or HTTP (`:80`) listener.
   - Public or private subnet in the ALB's VPC (if using a private subnet or no public IP, ensure VPC endpoints or NAT access for `ssm`, `ssmmessages`, `ec2messages`, and `ecr`).
3. **Existing OIDC Provider (for GitHub Actions)**:
   - `arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com` must exist in IAM for `AWS_ROLE_ARN` creation.
4. **GitHub Access (for Secrets/Variables Push & Branch Merge)**:
   - Authenticated local `gh` CLI (`gh auth status`), **or** an in-memory GitHub PAT (`repo` scope).
5. **Organization Defaults (Optional `.env`)**:

```env
AWS_INFRA_COMPANY_NAME=acme
AWS_INFRA_COMPANY_SLUG=acme
AWS_INFRA_GITHUB_ORG=acme-corp
AWS_INFRA_BASE_DOMAIN=example.com
AWS_INFRA_SHARED_ALB=shared-app-lb
```

---

## 4. Provisioning Flow (`BlueGreenEc2Orchestrator.provision`)

In the Web Control Plane (`bun run dashboard` -> **Blue/Green EC2 + GitHub**), `POST /api/bluegreen/provision` executes `BLUEGREEN_PROVISION_STEPS` (10 tracked steps, visible in **Server Logs & Jobs**):

| Step | Action | Details / Resource Created |
| --- | --- | --- |
| `1/10` | **Inspect Target Shared ALB & VPC** | Reads shared ALB ARN, DNS name, canonical zone ID, VPC ID, Security Groups, Listeners, and lowest free rule priority (`suggestNextAvailablePriority`). |
| `2/10` | **Ensure Amazon ECR Repository** | Creates/reuses private ECR repo (`imageTagMutability: MUTABLE`, `scanOnPush: true`). |
| `3/10` | **Ensure App Security Group** | Creates `<prefix>-sg` in ALB VPC, allowing TCP `bluePort` (`5001`) and `greenPort` (`5002`) **strictly from ALB Security Group(s)** (`sourceSecurityGroupId`), no SSH (`22`) opened. |
| `4/10` | **Ensure EC2 IAM Instance Profile** | Creates `<prefix>-ec2-ssm-role` + instance profile if not selected, attaching `AmazonSSMManagedInstanceCore` and `AmazonEC2ContainerRegistryReadOnly`. |
| `5/10` | **Ensure Blue & Green Target Groups** | Creates HTTP instance Target Groups (`<prefix>-blue` on port `5001`, `<prefix>-green` on port `5002`) with `healthCheckPath`. |
| `6/10` | **Launch / Reuse EC2 Docker Host** | Launches AMI (`ubuntu` `24.04`/`22.04` or `amazon-linux-2023`), `IMDSv2` required (`httpTokens: required`), encrypted root EBS volume, and injects Docker + SSM + AWS CLI v2 cloud-init bootstrap (`buildDockerSsmBootstrapUserData`). |
| `7/10` | **Register Instance in Blue & Green Target Groups** | Registers `instanceId:5001` (Blue) and `instanceId:5002` (Green). |
| `8/10` | **Configure Weighted Host-Header ALB Listener Rule** | Adds forward rule on `host-header: <domainName>` with `Blue: 100`, `Green: 0`. |
| `9/10` | **Create Route 53 Alias DNS Record (Optional)** | Upserts `A` + `AAAA` Alias records pointing `<domainName>` to the ALB DNS & canonical hosted zone if a matching Route 53 zone is selected. |
| `10/10` | **Create Scoped GitHub OIDC IAM Deploy Role** | Creates/updates `<prefix>-github-deploy-role` trusting `token.actions.githubusercontent.com` for `repo:<owner>/<repo>:*` with inline policy `AwsInfraMgr_BlueGreenGitHubDeploy`. |

Every created resource is saved into the local deployment manifest under `~/.aws-infrastructure-manager/deployments/<environment>/` with zero plaintext secrets.

---

## 5. Exact IAM Permissions & Security Groups

### 5.1 EC2 Instance Role (`<prefix>-ec2-ssm-role`)

- **Trust Principal**: `ec2.amazonaws.com` (`sts:AssumeRole`)
- **Attached AWS Managed Policies**:
  - `arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore` — SSM RunCommand delivery without SSH keys or port 22.
  - `arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly` — `docker pull` from ECR.

### 5.2 GitHub Actions OIDC Deploy Role (`AWS_ROLE_ARN`)

- **Trust Principal**: `arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com`
- **Trust Conditions**:
  - `StringEquals`: `{ "token.actions.githubusercontent.com:aud": "sts.amazonaws.com" }`
  - `StringLike`: `{ "token.actions.githubusercontent.com:sub": "repo:<owner>/<repo>:*" }`
- **Inline Policy Name**: `AwsInfraMgr_BlueGreenGitHubDeploy` (merged non-destructively via `mergeAndPutInlinePolicy`):

| Statement | Actions | Resource Scope |
| --- | --- | --- |
| **ECR Auth Token** | `ecr:GetAuthorizationToken` | `*` |
| **ECR Image Push/Pull** | `ecr:BatchCheckLayerAvailability`, `ecr:GetDownloadUrlForLayer`, `ecr:BatchGetImage`, `ecr:InitiateLayerUpload`, `ecr:UploadLayerPart`, `ecr:CompleteLayerUpload`, `ecr:PutImage`, `ecr:DescribeRepositories`, `ecr:DescribeImages` | `arn:aws:ecr:<region>:<account>:repository/<ecrRepo>` |
| **SSM Deploy Trigger** | `ssm:SendCommand` | `arn:aws:ssm:<region>::document/AWS-RunShellScript`, `arn:aws:ec2:<region>:<account>:instance/<ec2InstanceId>` |
| **SSM Command Status** | `ssm:GetCommandInvocation`, `ssm:ListCommandInvocations` | `*` |
| **ALB Traffic Shift** | `elasticloadbalancing:DescribeRules`, `elasticloadbalancing:DescribeListeners`, `elasticloadbalancing:ModifyRule`, `elasticloadbalancing:DescribeTargetHealth` | Shared ALB rule / target group inspection & weight shift |

### 5.3 EC2 Security Group Ingress

Only allows:
- `TCP 5001` (`BLUE_PORT`) from ALB Security Group(s)
- `TCP 5002` (`GREEN_PORT`) from ALB Security Group(s)
- Outbound HTTPS/all egress (needed for Docker `apt`/`dnf`, SSM agent, and ECR pulls)

---

## 6. GitHub Secrets & Variables Pushed Automatically

From **Blue/Green EC2 + GitHub -> Push GitHub Secrets & Variables** (`POST /api/github/configure`), sealed with `libsodium-wrappers` (or pushed via `gh`):

### GitHub Repository Secrets

| Secret Name | Value Source | Purpose |
| --- | --- | --- |
| `AWS_ROLE_ARN` | Provisioned GitHub OIDC IAM Role ARN | Passwordless OIDC `aws-actions/configure-aws-credentials` login |
| `AWS_REGION` | Target AWS Region (e.g. `ap-south-1`) | ECR, SSM, and ELBv2 API region |
| `AWS_ACCOUNT_ID` | Active verified 12-digit AWS account ID | ECR registry host construction (`<acct>.dkr.ecr.<region>.amazonaws.com`) |
| `ECR_REPOSITORY` | ECR repository name | Target image repository |
| `EC2_INSTANCE_ID` | Target EC2 instance ID | SSM `AWS-RunShellScript` deployment target |
| `BLUE_TG_ARN` | Blue Target Group ARN | Target health checks & weight shifting |
| `GREEN_TG_ARN` | Green Target Group ARN | Target health checks & weight shifting |
| `LISTENER_RULE_ARN` | ALB Host-header Listener Rule ARN | Weighted Blue/Green traffic cutover |

### GitHub Repository Variables

| Variable Name | Default (`php-bluegreen`) | Purpose |
| --- | --- | --- |
| `APP_NAME` | Selected `appName` | Container & systemd/logging prefix |
| `BLUE_PORT` | `5001` | EC2 host port for Blue container |
| `GREEN_PORT` | `5002` | EC2 host port for Green container |
| `CONTAINER_PORT` | `80` | Internal PHP HTTP port exposed inside the container |
| `HEALTH_PATH` | `/health` | Endpoint probed before shifting ALB weights |

Optional extra `extraSecrets` / `extraVariables` (such as PHP app keys, database connection parameters, or Composer tokens) can also be added directly in the UI before pushing.

---

## 7. Anytime Reconfiguration & Branch Merge APIs

| Action | UI Control | Endpoint |
| --- | --- | --- |
| Discover AWS + GitHub dropdown values | Auto-loaded on tab open | `GET /api/bluegreen/bootstrap` |
| Save reusable `.bluegreen.yaml` preset | **Save Template** | `POST /api/bluegreen/templates` |
| Provision full Blue/Green stack | **Provision Infrastructure** | `POST /api/bluegreen/provision` |
| Update ALB domain, rule priority, TGs, or weights later | **Reconfigure ALB Rule / Weights** | `POST /api/bluegreen/reconfigure` |
| Push all GitHub secrets & variables | **Configure GitHub Secrets** | `POST /api/github/configure` |
| Merge `setup` -> `main` after secrets are ready | **Merge Branch (`setup -> main`)** | `POST /api/github/merge` |

---

## 8. PHP-Specific Checklist & Troubleshooting

- **Target Group `502 Bad Gateway` / Unhealthy**: Verify Nginx or Apache inside the Docker image listens on `0.0.0.0:80` (not `127.0.0.1:80`) and responds `200` on `GET /health`.
- **Docker/SSM Not Ready Immediately on New EC2**: Wait 1–2 minutes for `cloud-init` user-data (`buildDockerSsmBootstrapUserData`) to finish installing Docker CE and starting `amazon-ssm-agent`. Check EC2 -> SSM Online status in **Server Logs & Jobs** / EC2 console.
- **Permission Denied Pulling from ECR on EC2**: Confirm `Instance Profile` has `AmazonEC2ContainerRegistryReadOnly` attached and outbound HTTPS access is allowed.
- **PHP OPcache / Upload Size**: Bake production `php.ini` and `opcache` tuning directly into the container image so immutable Blue/Green swaps behave identically.
