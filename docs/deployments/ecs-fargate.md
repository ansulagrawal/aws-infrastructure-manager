# Complete Containerized Stack Guide (ECS Fargate + ECR + ALB + Optional RDS & S3)

Complete reference for deploying **serverless containerized applications on AWS ECS Fargate** orchestrated through **AWS CloudFormation Change Sets** and **YAML Blueprints** (`src/deployments/container-application/container-app-wizard.ts`, `src/deployments/application-stack/blueprint-deploy-wizard.ts`, and `src/orchestration/templates/application-stack-template.ts`).

For EC2-hosted Blue/Green deployments behind a shared ALB, see [dotnet.md](dotnet.md), [php.md](php.md), or [python.md](python.md). For connecting an *existing* standalone RDS database to an *existing* ECS Fargate service later, see [Database Stack & RDS-ECS Wiring Guide](database-stack.md).

---

## 1. Architecture Overview

The generated CloudFormation template (`generateApplicationStackTemplate`) builds or reuses an interconnected VPC, Application Load Balancer, ECR repository, ECS Fargate Cluster & Service, CloudWatch Log Group, least-privilege IAM roles, optional private RDS database + Secrets Manager credentials, and optional private S3 asset bucket:

```text
Internet
  └──► ALB (Public Subnets >= 2 AZs)
         ├── HTTP :80  -> Redirect to HTTPS :443 (if HTTPS/cert enabled)
         └── HTTPS :443 / HTTP :80 -> Target Group (targetType: ip)
                ▼
         Private App Subnet(s) (>= 1 AZ)
           └── ECS Fargate Service (desiredCount >= 1, awsvpc)
                 ├── Task Execution Role (AmazonECSTaskExecutionRolePolicy + ReadAppSecrets)
                 ├── Task Role (LeastPrivilegeAppAccess for S3 if enabled)
                 ├── CloudWatch Logs (/ecs/<prefix>, 30d retention)
                 ├── Env Vars: NODE_ENV/custom + DB_HOST, DB_PORT, S3_BUCKET
                 └── Secrets:  DB_USERNAME, DB_PASSWORD (from Secrets Manager ARN)
                        ├──► Private RDS Instance (Private DB Subnets >= 2 AZs, publiclyAccessible=false)
                        └──► Private S3 Bucket (AES256, BlockPublicAccess, BucketOwnerEnforced)
```

---

## 2. Subnets, VPC & Precondition Rules

Whether creating a new VPC or reusing an existing VPC, `generateApplicationStackTemplate` enforces strict topology validation:

| Option | Requirement | Reason |
| --- | --- | --- |
| **New VPC (`useExistingVpc: false`)** | Presets: `simple`, `cost-optimized`, or `highly-available` | Generates public subnets (for ALB/NAT) and private subnets across AZs (`2` AZs for HA/Multi-AZ). |
| **Existing VPC (`useExistingVpc: true`) + Internet ALB** | At least **2 Public Subnets** in distinct AZs | AWS ALB requires >= 2 subnets across 2 Availability Zones. |
| **Existing VPC + ECS Fargate** | At least **1 Private App Subnet** (or falls back to public subnets with `assignPublicIp`) | Houses Fargate `awsvpc` ENIs securely. |
| **Existing VPC + New RDS** | At least **2 Private DB Subnets** across AZs | RDS `DBSubnetGroup` requires >= 2 AZs. |
| **Existing ECS Cluster / ECR / ALB / RDS / S3** | Selectable reuse flags (`useExisting*`) | Imports existing ARNs/IDs as CloudFormation Parameters (`Existing*`) rather than recreating them. |

---

## 3. Generated IAM Roles & Permissions

CloudFormation creates two distinct, least-privilege IAM roles (no `AdministratorAccess`):

### 3.1 `EcsTaskExecutionRole` (`<prefix>-ecs-exec-role`)

- **Trust Principal**: `ecs-tasks.amazonaws.com`
- **Managed Policy**: `arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy` (ECR image pull + CloudWatch Logs `PutLogEvents`)
- **Inline Policy (`ReadAppSecrets`, added only when database/secret is enabled)**:
  - `Actions`: `secretsmanager:GetSecretValue`, `secretsmanager:DescribeSecret`
  - `Resource`: Specific `DbCredentialsSecret` ARN (`!Ref DbCredentialsSecret` or supplied existing secret ARN)

### 3.2 `EcsTaskRole` (`<prefix>-ecs-task-role`)

- **Trust Principal**: `ecs-tasks.amazonaws.com`
- **Inline Policy (`LeastPrivilegeAppAccess`, added only when S3 storage is enabled)**:
  - `Actions`: `s3:ListBucket`, `s3:GetObject`, `s3:PutObject`
  - `Resources`: `arn:aws:s3:::<bucket>` and `arn:aws:s3:::<bucket>/*`

---

## 4. Environment Variables & Secrets Injected into the Container

`application-stack-template.ts` automatically injects runtime configuration into `EcsTaskDefinition`:

| Injection Type | Name | Value / Source |
| --- | --- | --- |
| `Environment` | User `environmentVariables` | From blueprint / wizard (e.g. `NODE_ENV: production`) |
| `Environment` | `DB_HOST` | RDS endpoint address (when database enabled or existing RDS attached) |
| `Environment` | `DB_PORT` | Engine port (`5432`, `3306`, `1433`, etc.) |
| `Environment` | `S3_BUCKET` | Created or reused S3 bucket name (when storage enabled) |
| `Secrets` | User `secretReferences` | Explicit Secrets Manager ARNs from blueprint |
| `Secrets` | `DB_USERNAME` | `<DbCredentialsSecretArn>:username::` |
| `Secrets` | `DB_PASSWORD` | `<DbCredentialsSecretArn>:password::` |

No database password ever sits in CloudFormation template plaintext or local disk manifests (`secretsmanager:SecretString` generation + CloudFormation `Secrets` reference).

---

## 5. YAML Blueprint Example (`blueprints/acme-api.yaml`)

Validate any blueprint offline before deploying:

```bash
bun run dev -- --validate-blueprint blueprints/acme-api.yaml
```

Key sections in `blueprints/acme-api.yaml`:

```yaml
application:
  name: acme-api
  environment: production
  region: ap-south-1

network:
  useExistingVpc: false
  vpcCidr: 10.20.0.0/16
  preset: highly-available
  alb:
    enabled: true
    useExisting: false
    type: application
    scheme: internet-facing
    listeners:
      - port: 80
        protocol: HTTP
        action: redirect-https
      - port: 443
        protocol: HTTPS
        action: forward
    domain:
      enabled: true
      hostname: api.example.com

compute:
  type: ecs-fargate
  useExistingCluster: false
  image:
    repository: acme-api
    tag: latest
    useExistingEcr: false
  cpu: 512
  memory: 1024
  desiredCount: 2
  containerPort: 3000
  healthCheckPath: /health
  environmentVariables:
    NODE_ENV: production

database:
  enabled: true
  useExisting: false
  engine: postgres
  instanceClass: db.t4g.medium
  allocatedStorageGb: 20
  publiclyAccessible: false
  multiAz: true
  encryption: true
  deletionProtection: true
  useSecretsManager: true

storage:
  enabled: true
  useExisting: false
  bucketName: acme-api-assets-example
  versioning: true
  encryption: AES256
```

Fargate CPU/Memory combinations are validated against AWS's exact Fargate matrix (`validateFargateCpuMemory`) before any stack change set is created.

---

## 6. Deployment & Operations (CLI & Dashboard)

### CLI
1. Run `bun run dev`.
2. Choose **Infrastructure Deployment** -> **Complete Containerized Application Stack (ECS Fargate + ALB + Optional RDS/S3)** or **Deploy from YAML Blueprint**.
3. Preview ASCII dependency graph + CloudFormation Change Set + Cost Estimate.
4. Monitor real-time stack events (`DeploymentMonitor`).

### Web Control Plane (`bun run dashboard`)
- **Deploy & Blueprints** tab with **4-stage One-by-One Guided Stepper**:
  1. `1. Validate YAML & Cost` (`POST /api/blueprints/validate`)
  2. `2. Preview Change Set` (`POST /api/blueprints/<name>/preview-changeset`, gated on Stage 1 unless unlocked)
  3. `3. Execute Stack Deploy` (`POST /api/blueprints/<name>/deploy`, gated on Stage 2 unless unlocked)
  4. `4. Validate Live Stack & Drift` (`GET /api/stacks/<name>` + `POST /api/stacks/<name>/drift`)
- **Update & Reconcile** tab (`POST /api/change-plan`, `POST /api/deployments/reconcile`)
- **ECS Fargate & ECR** tab:
  - Inspect running & stopped ECS tasks (`GET /api/ecs/tasks`) including container `exitCode` and `stoppedReason` for crash debugging
  - Scale desired count / update CPU & memory / image (`PATCH /api/ecs/services`)
  - Configure Target Tracking Auto Scaling (`POST /api/ecs/services/autoscaling`)
  - Stop a running task (`POST /api/ecs/tasks/stop`)
  - Manage ECR repositories & inspect image tags/digests (`GET /api/ecr/repositories`, `GET /api/ecr/images`)
- **Stacks & Drift Detection**: `GET /api/stacks`, `GET /api/stacks/<name>`, `POST /api/stacks/<name>/drift`.

---

## 7. ECS Fargate Troubleshooting

- **Task Stuck in `PENDING` / Stops Immediately (`CannotPullContainerError` or Exit Code 1)**:
  - Open **ECS Fargate & ECR -> Inspect Tasks** (`GET /api/ecs/tasks`) to view `stoppedReason` and container exit codes, and inspect **Lambda, Logs, Secrets, SQS, CDN -> CloudWatch Logs** (`/ecs/<prefix>`).
  - Verify your ECR image tag actually exists (`GET /api/ecr/images`) before setting `desiredCount > 0`.
  - If placed in a private subnet without a NAT Gateway, verify VPC interface endpoints (`ecr.api`, `ecr.dkr`, `logs`, `secretsmanager`) and S3 gateway endpoint exist, or use `highly-available` preset which includes NAT connectivity.
- **`ResourceInitializationError: unable to pull secrets`**: Confirm `DbCredentialsSecret` ARN exists in the same region and `EcsTaskExecutionRole` has `secretsmanager:GetSecretValue`.
- **CloudFormation Change Set Failure / Rollback**: `deployment.automaticRollback: true` preserves stack integrity; review failed stack events under `GET /api/stacks/<name>`.
