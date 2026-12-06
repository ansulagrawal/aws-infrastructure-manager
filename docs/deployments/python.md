# Python Blue/Green EC2 + ECR + Shared ALB Deployment Guide

Complete reference for provisioning and deploying containerized **Python APIs / Services** (FastAPI / Uvicorn, Gunicorn + Flask/Django, etc.) using the **Blue/Green EC2 + ECR + Shared ALB + GitHub CI/CD** workflow (`python-bluegreen` preset).

For `.NET` or `PHP`, see [dotnet.md](dotnet.md) and [php.md](php.md). For organization-level `.env` overrides (`AWS_INFRA_*`), see [Configuration & Environment Guide](../configuration.md).

---

## 1. Architecture Overview

Each Python service gets its own **ECR repository, EC2 Docker instance (SSM-managed, no public SSH), Security Group, and Blue/Green Target Groups**, behind a shared **Application Load Balancer (`shared-app-lb`)** using host-header rules:

```text
Internet (HTTPS :443 / HTTP :80)
  └──► Shared ALB (e.g. shared-app-lb)
         │  Listener Rule (Host header: python-api.example.com)
         ├──► Weighted Target Groups:
         │      ├── <app>-<env>-blue  (EC2 Port 5001, initial weight 100)
         │      └── <app>-<env>-green (EC2 Port 5002, initial weight 0)
         ▼
EC2 Docker Host (SSM-managed, IMDSv2 enforced)
  ├── Container "blue"  : -p 5001:8000 ──► uvicorn/gunicorn on :8000
  └── Container "green" : -p 5002:8000 ──► uvicorn/gunicorn on :8000
         ▲
         │  docker pull (Instance Profile ECR ReadOnly)
Amazon ECR Repository (<app-slug>)
         ▲
         │  docker push + SSM RunCommand + ELBv2 ModifyRule
GitHub Actions (OIDC Role -> AWS_ROLE_ARN)
```

---

## 2. Preset Defaults & Blueprint Template

Built-in preset `python-bluegreen` (see [blueprints/python-bluegreen.bluegreen.yaml](../../blueprints/python-bluegreen.bluegreen.yaml) and `getBuiltinBlueGreenPresets()` in [bluegreen-ec2-orchestrator.ts](../../src/deployments/bluegreen-ec2/bluegreen-ec2-orchestrator.ts)):

| Setting | Value | Notes |
| --- | --- | --- |
| `templateId` | `python-bluegreen` | Standard Python Blue/Green preset |
| `BLUE_PORT` | `5001` | EC2 host port mapped to the Blue container |
| `GREEN_PORT` | `5002` | EC2 host port mapped to the Green container |
| `CONTAINER_PORT` | `8000` | Default Uvicorn / Gunicorn / Django container port |
| `HEALTH_PATH` | `/health` | Target group HTTP probe endpoint |
| `preferredAlbName` | `shared-app-lb` | Overridable via `AWS_INFRA_SHARED_ALB` or Dashboard **Settings** |
| Target Group Protocol | `HTTP` | `targetType: 'instance'` |

> [!IMPORTANT]
> Bind your ASGI/WSGI server to `0.0.0.0:8000` inside your `Dockerfile` (for example `uvicorn app.main:app --host 0.0.0.0 --port 8000` or `gunicorn -b 0.0.0.0:8000`). Binding to `127.0.0.1:8000` makes the container unreachable through Docker port mapping `-p 5001:8000`.

---

## 3. Prerequisites & Organization Defaults

1. **AWS Authentication**: Active session verified via `STS GetCallerIdentity` (see [Authentication Guide](../authentication.md)).
2. **Existing Shared ALB & VPC**:
   - Shared ALB (default `shared-app-lb`, or set `AWS_INFRA_SHARED_ALB`).
   - Existing HTTPS (`:443`) listener (preferred) or HTTP (`:80`) listener.
   - Subnet in the ALB's VPC with outbound access to SSM (`ssm`, `ssmmessages`, `ec2messages`) and ECR (NAT/IGW or VPC endpoints).
3. **GitHub OIDC Identity Provider in IAM**:
   - `arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com`
4. **GitHub Auth**: Authenticated `gh` CLI session or an in-memory GitHub PAT (`repo` scope).
5. **Optional `.env` Organization Overrides**:

```env
AWS_INFRA_COMPANY_NAME=acme
AWS_INFRA_COMPANY_SLUG=acme
AWS_INFRA_GITHUB_ORG=acme-corp
AWS_INFRA_BASE_DOMAIN=example.com
AWS_INFRA_SHARED_ALB=shared-app-lb
```

---

## 4. Provisioning Flow (`BlueGreenEc2Orchestrator.provision`)

`POST /api/bluegreen/provision` executes `BLUEGREEN_PROVISION_STEPS` (10 steps, tracked live in **Server Logs & Jobs**):

| Step | Action | Details / Resource Created |
| --- | --- | --- |
| `1/10` | **Inspect Target Shared ALB & VPC** | Reads ALB listeners, SG IDs, VPC ID, canonical hosted zone, and suggests next free listener rule priority. |
| `2/10` | **Ensure Amazon ECR Repository** | Creates or reuses private ECR repo (`MUTABLE`, `scanOnPush: true`). |
| `3/10` | **Ensure App Security Group** | Creates `<prefix>-sg` in the ALB VPC allowing TCP `5001` (`bluePort`) and `5002` (`greenPort`) strictly from the ALB SG(s). |
| `4/10` | **Ensure EC2 IAM Instance Profile** | Creates `<prefix>-ec2-ssm-role` + instance profile if not reusing an existing profile (`AmazonSSMManagedInstanceCore` + `AmazonEC2ContainerRegistryReadOnly`). |
| `5/10` | **Ensure Blue & Green Target Groups** | Creates HTTP instance Target Groups on ports `5001` and `5002` probing `HEALTH_PATH` (`/health`). |
| `6/10` | **Launch / Reuse EC2 Docker Host** | Launches AMI (`amazon-linux-2023` or `ubuntu`), enforces IMDSv2 (`httpTokens: required`), encrypts root EBS, installs Docker + AWS CLI v2 + SSM via `buildDockerSsmBootstrapUserData`. |
| `7/10` | **Register Instance Targets** | Registers `instanceId:5001` in Blue TG and `instanceId:5002` in Green TG. |
| `8/10` | **Configure Weighted ALB Listener Rule** | Creates host-header rule for `<domainName>` forwarding `Blue=100`, `Green=0`. |
| `9/10` | **Create Route 53 Alias DNS Record (Optional)** | Upserts `A` + `AAAA` Alias records for `<domainName>` if an authoritative hosted zone is chosen. |
| `10/10` | **Create Scoped GitHub OIDC IAM Deploy Role** | Creates/updates `<prefix>-github-deploy-role` for `repo:<owner>/<repo>:*` with `AwsInfraMgr_BlueGreenGitHubDeploy`. |

---

## 5. Exact IAM Permissions & Security Groups

### 5.1 EC2 Instance Role (`<prefix>-ec2-ssm-role`)

- **Trust Policy**: `ec2.amazonaws.com`
- **Managed Policies**:
  - `arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore`
  - `arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly`

### 5.2 GitHub Actions OIDC Deploy Role (`AWS_ROLE_ARN`)

- **Trust Provider**: `arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com`
- **Subject Claim**: `repo:<owner>/<repo>:*` (`aud = sts.amazonaws.com`)
- **Inline Policy Name**: `AwsInfraMgr_BlueGreenGitHubDeploy` (merged via `mergeAndPutInlinePolicy`):

| Capability | Actions | Resource Scope |
| --- | --- | --- |
| **ECR Login** | `ecr:GetAuthorizationToken` | `*` |
| **ECR Push/Describe** | `ecr:BatchCheckLayerAvailability`, `ecr:GetDownloadUrlForLayer`, `ecr:BatchGetImage`, `ecr:InitiateLayerUpload`, `ecr:UploadLayerPart`, `ecr:CompleteLayerUpload`, `ecr:PutImage`, `ecr:DescribeRepositories`, `ecr:DescribeImages` | `arn:aws:ecr:<region>:<account>:repository/<ecrRepo>` |
| **SSM Deploy Run** | `ssm:SendCommand` | `AWS-RunShellScript` document + target `<ec2InstanceId>` |
| **SSM Poll Status** | `ssm:GetCommandInvocation`, `ssm:ListCommandInvocations` | `*` |
| **ALB Traffic Shift** | `elasticloadbalancing:DescribeRules`, `elasticloadbalancing:DescribeListeners`, `elasticloadbalancing:ModifyRule`, `elasticloadbalancing:DescribeTargetHealth` | Shared ALB rule / target groups |

---

## 6. GitHub Secrets & Variables Pushed Automatically

Using **Blue/Green EC2 + GitHub -> Push GitHub Secrets & Variables** (`POST /api/github/configure`):

### GitHub Repository Secrets

| Secret Name | Description |
| --- | --- |
| `AWS_ROLE_ARN` | Scoped GitHub OIDC IAM Deploy Role ARN |
| `AWS_REGION` | AWS deployment region |
| `AWS_ACCOUNT_ID` | Active verified 12-digit AWS account ID |
| `ECR_REPOSITORY` | Private ECR repository name |
| `EC2_INSTANCE_ID` | SSM-managed EC2 Docker host ID |
| `BLUE_TG_ARN` | Blue Target Group ARN |
| `GREEN_TG_ARN` | Green Target Group ARN |
| `LISTENER_RULE_ARN` | Shared ALB host-header listener rule ARN |

### GitHub Repository Variables

| Variable Name | Default (`python-bluegreen`) | Description |
| --- | --- | --- |
| `APP_NAME` | `<appName>` | Container naming prefix |
| `BLUE_PORT` | `5001` | Blue EC2 host port |
| `GREEN_PORT` | `5002` | Green EC2 host port |
| `CONTAINER_PORT` | `8000` | Python server container port (`8000`) |
| `HEALTH_PATH` | `/health` | HTTP health check path |

---

## 7. API Routes & Reconfiguration

- `GET /api/bluegreen/bootstrap` — Populates ALBs, TGs, VPCs, Subnets, SGs, AMIs, KeyPairs, ECR repos, Instance Profiles, IAM Roles, Route 53 zones, GitHub status, and presets.
- `POST /api/bluegreen/templates` — Saves custom `.bluegreen.yaml` preset under `~/.aws-infrastructure-manager/blueprints/applications/`.
- `POST /api/bluegreen/provision` — Runs the 10-step Blue/Green provisioner.
- `POST /api/bluegreen/reconfigure` — Updates existing host-header routing, listener rule priority, target groups, or Blue/Green traffic weights (`Blue` / `Green` weights must total `> 0`) in 3 steps.
- `POST /api/github/configure` & `POST /api/github/merge` — Encrypts and uploads secrets/variables, then merges `sourceBranch` (`setup`) -> `targetBranch` (`main`).

---

## 8. Python-Specific Checklist & Troubleshooting

- **Container Exits Immediately / Health Check Failing**: Verify Uvicorn/Gunicorn binds `0.0.0.0:8000` (not `127.0.0.1`) and your `HEALTH_PATH` (`/health`) returns HTTP `200` quickly (avoid heavy DB migrations blocking worker startup before serving `/health`; run migrations in a startup job or non-blocking entrypoint).
- **Large ML/Python Images Filling Root Volume**: Adjust `ebsVolumeGb` in provisioning if your Python dependencies require larger Docker image storage on the EC2 host.
- **Reverse Proxy Headers**: Because TLS terminates on the shared ALB and forwards HTTP to `5001`/`5002`, enable `--proxy-headers` / `--forwarded-allow-ips='*'` (Uvicorn) or `ProxyFix` so Python reads `X-Forwarded-Proto` and `X-Forwarded-For` cleanly.
