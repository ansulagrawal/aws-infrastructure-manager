# AWS Infrastructure Manager CLI

A fully local **AWS Infrastructure Manager CLI** built with **TypeScript**, **Bun**, **AWS SDK for JavaScript v3**, and **AWS CloudFormation** orchestration.

Manage individual AWS services or deploy, inspect, update, and safely delete complete interconnected application infrastructures directly from your terminal—with **no AWS CLI, Terraform, Docker, web server, or external database required**.

---

## Supported AWS Services

1. **Amazon S3** — Creation with secure defaults (private, AES256/KMS, BucketOwnerEnforced, versioning), inspection, updates with YAML diffs, policy generation & non-destructive merging, Object Lock/version-aware safe deletion.
2. **Amazon EC2** — Dynamic AMI discovery (AL2023, Ubuntu, Windows), architecture compatibility checks, EBS volumes, IMDSv2 enforcement, SSM-first security groups & IAM instance profiles, in-place instance type changes, lifecycle controls.
3. **Amazon RDS** — PostgreSQL, MySQL, MariaDB, SQL Server, Aurora PostgreSQL/MySQL; private DB subnet groups; Secrets Manager credential generation/referencing; downtime impact analysis; deletion protection & final snapshot checks.
4. **Amazon ECS (Fargate)** & **Amazon ECR** — Fargate CPU/memory matrix validation, CloudWatch logs, Secrets Manager injection, rolling deployments with circuit breaker rollback, Service Auto Scaling, ECR scanning & lifecycle policies.
5. **Application Load Balancer (ALB) & Target Groups** — Internet-facing & internal ALBs, HTTP-to-HTTPS redirects, host/path listener rules with priority conflict detection, IP/Instance Target Groups, target health checks.
6. **Security Groups** — Least-privilege presets (`alb`, `ecs-app`, `ec2-app`, `rds`), SG-to-SG referencing, public SSH/RDP/DB safety blocks.
7. **Route 53 & ACM SSL Certificates** — Hosted zone authority checks, Alias A/AAAA records for ALBs, external DNS guidance, DNS-validated ACM requests & polling.
8. **IAM Roles & Policies** — Principal discovery (roles, users, groups), Sid-prefixed (`AwsInfraMgr_`) policy merging preserving unrelated statements, identity-based policies for groups.
9. **Networking (VPC, Subnets, IGW, NAT Gateway, Route Tables, VPC Endpoints)** — Simple, Cost-Optimized, and Highly Available VPC presets, public/private subnet classification, network compatibility validation.
10. **CloudFormation Orchestration** — Generated templates, Change Set previews, real-time stack event streaming, drift detection, and `RetainResources` safe stack deletion.
11. **AWS Lambda** — Function discovery, config/env inspection (with secret key redaction), safe merged env/memory/timeout updates, test JSON payload invocation with tail logs, Function URLs, and CloudWatch log viewing.
12. **CloudWatch Logs** — Log Group discovery, search/filter log events, 30s live log tailing, retention policy updates, and safe deletion.
13. **Secrets Manager & SSM Parameter Store** — Metadata listing, secret/parameter creation and rotation, explicit opt-in value reveal (never persisted/logged), and `SecureString` support.
14. **Amazon SQS & Amazon SNS** — Standard/FIFO queues with automatic Dead-Letter Queue (DLQ) wiring, message counts, test sends, safe purges, SNS topics, and SQS/Email/HTTPS/Lambda subscriptions.
15. **Amazon CloudFront & ECS Task Debugger** — CDN distribution inspection, cache invalidations (`/*`), and ECS running/stopped task exit-code & `stoppedReason` debugging.

---

## Installation

Prerequisites: [Bun](https://bun.sh/) (`>= 1.1`)

```bash
bun install
```

Run the interactive CLI:

```bash
bun run dev
```

Or pass startup flags / offline blueprint validation:

```bash
bun run dev -- --profile production --region ap-south-1
bun run dev -- --validate-blueprint blueprints/acme-api.yaml
```

Start the **Full Local Web Control Plane & Backend API** (bound to `127.0.0.1:4310`, or launchable from the CLI's **View Running Infrastructure Dashboard** menu):

```bash
bun run dashboard
```

The Web Control Plane exposes all CLI capabilities (Complete Stack Deployments, **Blue/Green EC2 + ECR + Shared ALB + GitHub CI/CD Template Engine**, Blueprint Validation & CloudFormation Change Sets, Discovery & Import, Live Reconciliation, Dependency-Safe Deletion with Account + Typed Confirmation, S3 & IAM Policy Merger, VPC/SG, EC2, RDS & RDS-ECS Wiring, ECS Fargate & Task Debugger, ECR, ALB/Target Groups/ACM/Route 53, Lambda, CloudWatch Logs, Secrets Manager & SSM, SQS/SNS, CloudFront, Audit History & Settings) through local REST endpoints backed by AWS SDK v3.

### Blue/Green EC2 + ECR + Shared ALB + GitHub CI/CD Template

Under **Blue/Green EC2 + GitHub** in the dashboard (`blueprints/acme-crm-api.bluegreen.yaml`, `blueprints/acme-core-api.bluegreen.yaml`), every resource is selectable from live AWS/GitHub discovery:
- Reuses an existing shared ALB (e.g. `shared-app-lb`) with host-header routing (`crm.api.example.com`, `api.example.com`) and weighted Blue/Green Target Groups (`BLUE=100`, `GREEN=0`).
- Provisions isolated ECR repo, Security Group (allowing `BLUE_PORT`/`GREEN_PORT` only from the ALB SG), EC2 instance (Docker + SSM bootstrap), Blue/Green Target Groups, and scoped GitHub OIDC IAM Role (`AWS_ROLE_ARN`).
- Pushes all required `deploy.yml` secrets (`AWS_ROLE_ARN`, `AWS_REGION`, `AWS_ACCOUNT_ID`, `ECR_REPOSITORY`, `EC2_INSTANCE_ID`, `BLUE_TG_ARN`, `GREEN_TG_ARN`, `LISTENER_RULE_ARN`) and variables (`APP_NAME`, `BLUE_PORT`, `GREEN_PORT`, `CONTAINER_PORT`, `HEALTH_PATH`) using your local **`gh` CLI session** when authenticated (or an in-memory GitHub PAT fallback), and merges `setup` → `main`.

Type-check and run unit tests:

```bash
bun run typecheck
bun run test
```

Optional read-only AWS integration test (never modifies resources):

```bash
RUN_INTEGRATION_TESTS=1 bun run test:integration
```

---

## Authentication (No AWS CLI Required)

On startup, the CLI uses AWS SDK v3 native credential resolution (`@aws-sdk/credential-providers` + `@aws-sdk/client-sts`):

- **Default AWS Credential Provider Chain** (env vars, `~/.aws/credentials`, `~/.aws/config`, web identity, EC2/ECS metadata)
- **Named Profiles** (`fromIni`)
- **AWS SSO / IAM Identity Center** (`fromSSO` and a native SDK OIDC browser device flow via `@aws-sdk/client-sso-oidc` + `@aws-sdk/client-sso`—no `aws sso login` required)
- **In-Memory Temporary Credentials** (never written to disk)

Every session is validated with `STS GetCallerIdentity`. Account switching is blocked unless explicitly initiated from Settings, and every destructive operation verifies the active AWS account ID and requires typed confirmation.

- **Web Control Plane + GitHub CI/CD Templates** (`src/dashboard/`, `blueprints/`):
  - **DotNet, PHP & Python Blue/Green EC2 + ECR + Shared ALB** (`bluegreen-github`): Isolated ECR, EC2 (Docker+SSM), Security Group, Blue/Green Target Groups, and shared ALB host-header routing (`php-bluegreen` port `80`, `python-bluegreen` port `8000`, `dotnet-bluegreen-generic` port `80`, plus org-templated presets), with GitHub OIDC role, secrets/variables upload via `gh` CLI or PAT, and branch merge ([Deployment Index](docs/deployments/README.md): [.NET](docs/deployments/dotnet.md) · [PHP](docs/deployments/php.md) · [Python](docs/deployments/python.md)).
  - **React SPA S3 + CloudFront (OAC) + Optional Domain/ACM** (`react-frontend`): Private S3 bucket + CloudFront distribution with Origin Access Control + SPA 403/404 fallback + optional custom domain with 3 certificate choices (`none` / existing `us-east-1` ACM / request `us-east-1` ACM), pushing `AWS_ROLE_ARN`, `AWS_S3_BUCKET`, `CLOUDFRONT_DISTRIBUTION_ID`, `AWS_REGION`, `VITE_API_BASE_URL`, and optional `VITE_API_KEY` via `gh` CLI or PAT ([React Frontend Guide](docs/deployments/react-frontend.md)).
  - **Complete ECS Fargate, Dedicated EC2 & Private RDS Stacks**: CloudFormation Change Sets, multi-AZ EC2 + SSM + ALB stacks, and private RDS + Secrets Manager / Existing RDS-to-ECS wiring ([ECS Fargate](docs/deployments/ecs-fargate.md) · [EC2 App](docs/deployments/ec2-app.md) · [Database & RDS-ECS](docs/deployments/database-stack.md)).
  - **Live Server Logs, Step Progress (`completed/total`), & Anytime Reconfiguration**: Real-time SSE/polling server log drawer + `Server Logs & Jobs` dashboard tab tracking every step (`[STEP k/total DONE|FAILED]`), live runtime settings (`logLevel`, `consoleLogging`, defaults, region reload), and anytime reconfiguration for existing Blue/Green ALB rules/target groups and CloudFront domains/ACM certificates.

---

## Documentation

Full guides are available in [docs/README.md](docs/README.md):

- **Platform & Operations**: [Authentication & Multi-Account SSO](docs/authentication.md) · [Configuration & `.env`](docs/configuration.md) · [Web Control Plane & REST API](docs/dashboard-and-api.md) · [CLI & Blueprints](docs/cli-and-blueprints.md) · [AWS Services, IAM Merger & Deletion Safety](docs/services-and-iam.md)
- **Deployments ([docs/deployments/](docs/deployments/README.md))**: [.NET Blue/Green EC2](docs/deployments/dotnet.md) · [PHP Blue/Green EC2](docs/deployments/php.md) · [Python Blue/Green EC2](docs/deployments/python.md) · [React SPA S3 + CloudFront](docs/deployments/react-frontend.md) · [ECS Fargate Stack](docs/deployments/ecs-fargate.md) · [Dedicated EC2 App Stack](docs/deployments/ec2-app.md) · [Database Stack & RDS-ECS Wiring](docs/deployments/database-stack.md)

---

## Architecture

```text
src/
├── cli/            # Interactive @clack/prompts UI, menus, discovery, update, delete wizards
├── core/           # Auth, STS account lock, region manager, execution polling, dependency graph, change planner, deletion safety
├── aws/            # Modular SDK client factory, cross-service discovery, AWS Pricing API lookup
├── resources/      # Independent service managers & wizards (s3, ec2, rds, ecs, ecr, alb, target-groups, route53, acm, iam)
├── networking/     # VPC presets, subnet classifier, security group presets & validator
├── deployments/    # Complete Container App, EC2 App, and Blueprint deployment orchestrators
├── orchestration/  # CloudFormation template generator, StackManager, ChangeSetManager, DeploymentMonitor
├── permissions/    # IAM discovery, policy generator, Sid-preserving policy merger, least-privilege presets
├── config/         # Zod schemas, ~/.aws-infrastructure-manager/ local YAML storage, BlueprintManager
└── utils/          # Error classification, secret redaction, diffs, tables
```

---

## Local Storage & Security

Local manifests, blueprints, defaults, and redacted audit logs are stored under `~/.aws-infrastructure-manager/` (overridable via `AWS_INFRA_MANAGER_HOME`) with `0700`/`0600` permissions:

- **Zero plaintext secrets or credentials** are persisted locally (`password`, `secret`, `accessKeyId`, `sessionToken` are automatically redacted; only Secrets Manager ARNs are referenced).
- **Least-privilege IAM**: `AdministratorAccess` is never attached automatically.
- **Safe defaults**: Private S3 buckets (`BlockPublicAccess`, `BucketOwnerEnforced`, encryption, versioning), private non-public RDS instances with encryption & deletion protection, IMDSv2 on EC2, and no unrestricted SSH/RDP/DB rules by default.

---

## Recommended IAM Permissions for Operator Identity

Grant your operator role/user scoped permissions for the services you manage:
- `sts:GetCallerIdentity`
- `cloudformation:*` (for stack/change-set orchestration)
- `ec2:*` (VPC, subnets, route tables, SGs, EC2, EBS)
- `s3:*`, `rds:*`, `secretsmanager:*`
- `ecs:*`, `ecr:*`, `logs:*`, `application-autoscaling:*`
- `elasticloadbalancing:*`, `acm:*`, `route53:*`
- `iam:Get*`, `iam:List*`, `iam:CreateRole`, `iam:CreateInstanceProfile`, `iam:AddRoleToInstanceProfile`, `iam:AttachRolePolicy`, `iam:PutRolePolicy`, `iam:PutUserPolicy`, `iam:PutGroupPolicy`, `iam:PassRole`
- `pricing:GetProducts` (optional, for cost estimates)
