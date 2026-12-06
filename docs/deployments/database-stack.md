# Database Stack & RDS-to-ECS Connector Guide

Complete reference for provisioning **private Amazon RDS databases with AWS Secrets Manager credentials**, as well as **safely wiring an existing RDS instance to an existing ECS Fargate service** (`src/deployments/database-stack/database-stack-wizard.ts` and `src/deployments/rds-ecs-connector.ts`).

---

## 1. Two Supported Modes

Under `runDatabaseStackWizard()` (`bun run dev` -> **Infrastructure Deployment** -> **Database Stack**), or via the **RDS & ECS Wiring** tab in `bun run dashboard`:

1. **Create Standalone Private RDS Stack (`create-standalone`)**:
   - Provisions a private RDS instance (PostgreSQL, MySQL, MariaDB, SQL Server, or Aurora PostgreSQL/MySQL), private DB Subnet Group (>= 2 AZs), least-privilege DB Security Group, and RDS-managed Secrets Manager master credentials (`ManageMasterUserPassword`).
2. **Connect Existing RDS Database to Existing ECS Fargate Service (`connect-ecs`)**:
   - Implemented by `RdsEcsConnector` (`prepareConnectionPlan` + `executeConnectionForService`) and exposed in the Web Control Plane via `POST /api/rds/connect-ecs`.
   - Zero secret values pass through your terminal or browser; only the Secrets Manager ARN is referenced.

---

## 2. Standalone Private RDS Safe Defaults

Configured in `defaultsConfigSchema.rds` ([src/config/schemas/index.ts](../../src/config/schemas/index.ts)) and enforced by [src/resources/rds/rds-wizard.ts](../../src/resources/rds/rds-wizard.ts):

| Setting | Default | Description |
| --- | --- | --- |
| `publiclyAccessible` | `false` | Private subnet placement only; public `0.0.0.0/0` DB rules are blocked |
| `storageEncrypted` | `true` | KMS storage encryption enabled by default |
| `backupRetentionPeriod` | `7` days | Automated snapshots (`1–35` days) |
| `deletionProtection` | `true` | Prevents accidental RDS deletion without explicit override |
| Credentials Management | Secrets Manager | Never asks for or stores plaintext DB passwords on local disk |
| Supported Engines | `postgres`, `mysql`, `mariadb`, `sqlserver-*`, `aurora-postgresql`, `aurora-mysql` | Auto-resolves engine port (`5432`, `3306`, `1433`, etc.) |

---

## 3. Existing RDS-to-ECS Fargate Connector (`RdsEcsConnector`)

### 3.1 Precondition Validation (`prepareConnectionPlan`)

Before changing a single AWS resource, `RdsEcsConnector` verifies every prerequisite and fails clearly if any check does not pass:

| Check | Requirement | Failure Condition |
| --- | --- | --- |
| **RDS Instance Exists & Has Endpoint** | `Endpoint.Address` present | DB still creating/missing |
| **VPC Match** | `ecsVpcId === rdsVpcId` | Fails immediately with VPC mismatch error if ECS service & RDS reside in different VPCs |
| **ECS Task Execution Role** | Task definition specifies `executionRoleArn` | Required to grant Secrets Manager read permission |
| **Secrets Manager ARN** | RDS uses `MasterUserSecret.SecretArn` or an explicit `secretArn` is supplied | Prevents hardcoding plaintext credentials into task definitions |
| **RDS Security Group Ingress Check** | Checks existing rules for `(rdsPort, ecsSecurityGroupId)` | Skips duplicate SG rule creation if already present |

### 3.2 Changes Applied (`executeConnectionForService`)

1. **Least-Privilege Security Group Ingress**:
   - Adds TCP ingress on `rdsPort` to `rdsSecurityGroupId` with source **`sourceSecurityGroupId: ecsSecurityGroupId`** (never a CIDR range).
   - Description: `Allow <rdsEngine> from ECS SG <ecsSecurityGroupId>`.
2. **Non-Destructive IAM Inline Policy (`mergeAndPutInlinePolicy`)**:
   - Policy Name: `AwsInfraMgr_RdsSecret_<rdsIdentifier>` attached to `ecsExecutionRoleName`.
   - Grants **only**:
     - `secretsmanager:GetSecretValue`
     - `secretsmanager:DescribeSecret`
   - Scoped **only** to `Resource: <secretArn>`.
   - Unrelated inline statements on the role are preserved intact.
3. **New ECS Task Definition Revision + Rolling Service Update**:
   - Registers a new Task Definition revision preserving existing containers, CPU, memory, architecture, and CloudWatch log config, while injecting into container `[0]`:
     - **Plain Environment Variables**:
       - `DB_HOST = <rdsEndpoint>`
       - `DB_PORT = <rdsPort>`
       - `DB_ENGINE = <rdsEngine>`
     - **Secrets Manager References (`secrets`)**:
       - `DB_USERNAME = <secretArn>:username::`
       - `DB_PASSWORD = <secretArn>:password::`
   - Calls `ecsMgr.updateService({ waitUntilStable: true })` to roll the ECS service onto the wired revision.

---

## 4. API Routes & Operations

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/api/rds/instances` | `GET` | List all RDS DB instances & status/endpoint/SG/VPC metadata |
| `/api/rds/engines` | `GET` | List supported database engines and defaults |
| `/api/rds/instances` | `POST` | Create a new private encrypted RDS instance (`Create Private Encrypted RDS` form in UI) |
| `/api/rds/instances/<id>/lifecycle` | `POST` | Start, stop, reboot, or create snapshot |
| `/api/rds/instances/<id>` | `DELETE` | Delete DB (enforces `deletionProtection` & final snapshot options) |
| `/api/rds/connect-ecs` | `POST` | Guided 3-step RDS-to-ECS Wizard (`1. Validate VPC/Secret/Role` -> `2. Apply SG + IAM + ECS` -> `3. Validate ECS Tasks` via `GET /api/ecs/tasks`) |

---

## 5. Database & RDS-ECS Troubleshooting

- **VPC Mismatch Error**: ECS Fargate service and RDS must share the same VPC (or use VPC Peering/Transit Gateway, which `RdsEcsConnector` intentionally flags rather than opening public access).
- **RDS Missing `MasterUserSecret`**: Legacy RDS instances created with a manual password instead of AWS-managed Secrets Manager need a Secrets Manager JSON secret containing `{"username": "...", "password": "..."}` passed explicitly as `secretArn`.
- **ECS Task Fails After Rollout (`ResourceInitializationError`)**: Confirm `ecsExecutionRoleName` has `secretsmanager:GetSecretValue` on `<secretArn>` and, if in a private subnet without NAT, verify a `com.amazonaws.<region>.secretsmanager` VPC endpoint exists.
