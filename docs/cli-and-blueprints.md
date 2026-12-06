# Interactive CLI, Blueprints, Cost Estimation & Audit History

Complete guide to running workflows in the interactive `@clack/prompts` terminal CLI (`src/cli/`), authoring and validating YAML blueprints, estimating AWS costs, and managing local operation history.

---

## 1. CLI Entrypoint & All 13 Main Menu Actions

Launch the interactive CLI:

```bash
bun run dev
# Optional startup profile/region:
bun run dev -- --profile production --region ap-south-1
```

From `showMainMenu()` ([src/cli/menu.ts](../src/cli/menu.ts)):

| Action ID | Label | Description |
| --- | --- | --- |
| `live-overview` | **View Running Infrastructure Dashboard** | Live terminal tables for EC2, ECS Fargate, RDS, ALB/Target Health & CloudFormation Stacks, plus option to launch the `127.0.0.1` Web Control Plane |
| `deploy-infrastructure` | **Infrastructure Deployment** | Wizards for Complete Container App (ECS Fargate), Dedicated EC2 App, Database Stack (Standalone or RDS-to-ECS), or YAML Blueprint deployment |
| `manage-individual` | **Manage Individual Resources** | Interactive wizards for S3, EC2, RDS, ECS, ECR, ALB, Target Groups, Security Groups, Route 53, ACM, IAM, Lambda, CloudWatch Logs, Secrets/SSM, SQS/SNS, and CloudFront |
| `discover-infrastructure` | **Discover Existing Infrastructure** | Live scan across AWS services, cross-resource relationship mapping, and import into local manifests |
| `update-infrastructure` | **Update Infrastructure** | Generate live vs desired YAML diffs, inspect Change Plan / CloudFormation Change Set, and apply safely |
| `delete-infrastructure` | **Delete Infrastructure** | Dependency-safe deletion via `DeletionSafetyEngine`, shared-resource detection, `RetainResources` choices, and account-verified confirmation |
| `manage-networking` | **Manage Networking** | VPC presets, subnets, IGW, NAT Gateway, route tables, VPC endpoints, Security Groups |
| `manage-iam` | **Manage IAM & Permissions** | Principal discovery (`Role`, `User`, `Group`), S3 permission preset generation, and `AwsInfraMgr_` non-destructive policy merging |
| `manage-domains-ssl` | **Manage Domains & SSL** | Route 53 hosted zones, Alias records, external DNS CNAME instructions, ACM SSL requests & DNS validation polling |
| `manage-configurations` | **Manage Configurations** | View/manage saved blueprints, deployment manifests, shared resource registry, and import/export YAML |
| `operation-history` | **Operation History** | Search and export redacted local operation audit logs stored under `~/.aws-infrastructure-manager/history/` |
| `settings` | **Settings** | Switch region, re-authenticate profile/account, edit defaults |
| `exit` | **Exit** | Cleanly closes shared HTTPS socket pool (`sharedAwsHttpsAgent.destroy()`) and exits |

---

## 2. Application Blueprints (`blueprints/*.yaml`)

AWS Infrastructure Manager supports three YAML blueprint/preset formats:

1. **Full Application Stack Blueprints (`*.yaml`)** — e.g., [blueprints/acme-api.yaml](../blueprints/acme-api.yaml), validated against `applicationBlueprintSchema` and compiled into CloudFormation templates via `generateApplicationStackTemplate`.
2. **Blue/Green EC2 + GitHub Presets (`*.bluegreen.yaml`)** — e.g., [blueprints/acme-crm-api.bluegreen.yaml](../blueprints/acme-crm-api.bluegreen.yaml), [blueprints/php-bluegreen.bluegreen.yaml](../blueprints/php-bluegreen.bluegreen.yaml), [blueprints/python-bluegreen.bluegreen.yaml](../blueprints/python-bluegreen.bluegreen.yaml).
3. **React S3 + CloudFront Presets (`*.frontend.yaml`)** — e.g., [blueprints/react-frontend.frontend.yaml](../blueprints/react-frontend.frontend.yaml).

### Offline Blueprint Validation & Dependency Plan

Run without AWS credentials to verify YAML structure, resource dependencies, Fargate CPU/Memory validity, and ASCII execution order:

```bash
bun run dev -- --validate-blueprint blueprints/acme-api.yaml
```

### Core Sections of an Application Stack Blueprint

```yaml
application:
  name: my-service             # lowercase [a-z0-9-]
  environment: production      # production | staging | development | sandbox
  region: ap-south-1
  description: Optional description

network:
  useExistingVpc: false
  vpcCidr: 10.20.0.0/16
  preset: highly-available     # simple | cost-optimized | highly-available
  alb:
    enabled: true
    useExisting: false
    type: application
    scheme: internet-facing    # internet-facing | internal
    listeners:
      - { port: 80, protocol: HTTP, action: redirect-https }
      - { port: 443, protocol: HTTPS, action: forward }
    domain:
      enabled: true
      hostname: api.example.com

compute:
  type: ecs-fargate            # ecs-fargate | ec2
  useExistingCluster: false
  image:
    repository: my-service
    tag: latest
    useExistingEcr: false
  cpu: 512
  memory: 1024
  desiredCount: 2
  containerPort: 3000
  healthCheckPath: /health
  environmentVariables:
    NODE_ENV: production
  secretReferences: {}         # { VAR_NAME: arn:aws:secretsmanager:... }

database:
  enabled: true
  useExisting: false
  engine: postgres
  instanceClass: db.t4g.medium
  allocatedStorageGb: 20
  publiclyAccessible: false
  multiAz: true
  encryption: true
  backupRetention: 7
  deletionProtection: true
  useSecretsManager: true

storage:
  enabled: true
  useExisting: false
  bucketName: my-service-assets
  versioning: true
  encryption: AES256           # AES256 | aws:kms

security:
  publicAccess: false
  useSecretsManager: true

deployment:
  automaticRollback: true
```

---

## 3. Cost Estimation & Change Planning

- **Pre-Deploy Cost Estimator** ([src/aws/providers/cost-estimator.ts](../src/aws/providers/cost-estimator.ts), `@aws-sdk/client-pricing`): Queries AWS Pricing (`us-east-1` pricing catalog API with built-in resilient fallback) for ECS Fargate vCPU/memory, ALB LCU, NAT Gateways, EC2 instances, RDS instances/storage, and S3 when `settings.showCostEstimates` is `true`.
- **Change Planner** ([src/core/change-planner.ts](../src/core/change-planner.ts)): Compares desired blueprint configuration against deployed state (`DeploymentManifest` + live AWS inspection) using structured YAML diffs ([src/utils/diff.ts](../src/utils/diff.ts)), flagging zero-downtime updates vs replacement/downtime risks before applying changes.

---

## 4. Discovery, Import & Audit History

- **Discovery (`InfrastructureDiscovery`)**: Scans VPCs, Subnets, Security Groups, EC2, ECS clusters/services, ECR, RDS, S3, ALBs, Target Groups, Lambda, SQS/SNS, CloudFront, Route 53, ACM, and CloudFormation stacks to build relationship maps (`VPC -> Subnets -> Compute -> Target Group -> ALB`, `RDS -> Secrets Manager -> ECS Task`).
- **Import (`POST /api/deployments/import`)**: Registers pre-existing AWS resources into a `DeploymentManifest` with `ownership: 'reused-external'` so they are tracked safely without accidental deletion.
- **Audit History (`ConfigManager.recordOperation`)**: Writes every create, update, reconcile, and delete operation to `~/.aws-infrastructure-manager/history/` (`0600` permissions) after running `redactSensitiveData` so secrets are never recorded.
