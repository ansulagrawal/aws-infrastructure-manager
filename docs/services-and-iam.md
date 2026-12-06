# Supported AWS Services, IAM Policy Merger & Deletion Safety Rails

Detailed reference for all 15 AWS service modules, least-privilege IAM & S3 policy merging (`AwsInfraMgr_*`), VPC/Security Group hardening presets, CloudFormation Change Sets, and the Dependency-Safe Deletion Engine.

---

## 1. All 15 Supported AWS Service Modules

Located under `src/resources/` and `src/networking/`:

| Service | Capabilities | Safety Defaults |
| --- | --- | --- |
| **Amazon S3** | Create, inspect, versioning/encryption updates, policy generator + merger, versioned/Object-Lock-aware deletion | Private (`BlockPublicAccess = ALL`), `AES256` or `aws:kms`, `BucketOwnerEnforced` (ACLs disabled) |
| **Amazon EC2** | Dynamic AMI discovery (`amazon-linux-2023`, `ubuntu`, Windows), architecture validation, encrypted gp3 EBS, IAM SSM profile, key pairs, start/stop/reboot/terminate | `IMDSv2` (`httpTokens: required`), no public SSH (`22`) opened by default |
| **Amazon RDS** | PostgreSQL, MySQL, MariaDB, SQL Server, Aurora PostgreSQL/MySQL; private DB subnet groups; Secrets Manager integration; start/stop/reboot/snapshot/delete; `RdsEcsConnector` | `publiclyAccessible: false`, `storageEncrypted: true`, `backupRetentionPeriod: 7`, `deletionProtection: true` |
| **Amazon ECS (Fargate) & ECR** | Cluster creation, Fargate CPU/Memory matrix validation, service scaling/image updates, Task Debugger (`stoppedReason` + exit codes), Target Tracking Auto Scaling, ECR repo scan-on-push & image tag inspection | Rolling updates with deployment circuit breaker rollback |
| **ALB & Target Groups** | Internet-facing & internal ALBs, HTTP->HTTPS redirects, host/path listener rules with free-priority detection (`suggestNextAvailablePriority`), IP/Instance Target Groups, target health checks | Production ALBs enable deletion protection by default |
| **VPC, Subnets & Routing** | Presets (`simple`, `cost-optimized`, `highly-available`), public/private subnet classification, IGW, NAT Gateway, route tables, VPC endpoint awareness | Multi-AZ public/private isolation |
| **Security Groups** | Least-privilege rule presets (`alb`, `ecs-app`, `ec2-app`, `rds`), SG-to-SG ingress referencing | Blocks unrestricted `0.0.0.0/0` SSH/RDP/DB rules unless explicitly guarded |
| **Route 53 & ACM** | Hosted zone authority matching (`isZoneAuthoritativeForDomain`), ALB (`dualstack.`) & CloudFront (`Z2FDTNDATAQYW2`) Alias `A`/`AAAA` records, DNS-validated ACM requests & polling, external CNAME guidance | Uses Alias records at zone apex or subdomains cleanly |
| **IAM** | Principal discovery (Roles, Users, Groups), service role creation + instance profiles, non-destructive `AwsInfraMgr_` inline policy merging | Never attaches `AdministratorAccess`; validates group vs bucket-policy rules |
| **AWS Lambda** | Function discovery, config/env inspection (redacted sensitive env values), merged env/memory/timeout updates, test JSON invocation (`LogType: Tail`), Function URLs | Env updates preserve unrelated variables |
| **CloudWatch Logs** | Log group listing, time-range/filter event queries, 30s CLI tailing, retention policy updates | Retention configurable per group |
| **Secrets Manager & SSM Parameter Store** | Secret/parameter metadata listing, creation, `SecureString` support, explicit opt-in value reveal (never persisted or written to log files) | Reveals only on explicit user action |
| **Amazon SQS & SNS** | Standard & FIFO queues with optional Dead-Letter Queue (DLQ) wiring, approximate message counts, test message sends, safe purge, SNS topics & SQS/Email/HTTPS/Lambda subscriptions | Typed confirmation required before purge/delete |
| **Amazon CloudFront** | Distribution & Origin Access Control (OAC) inspection, on-demand cache invalidation (`/*`), optional SPA 403/404 fallback, `us-east-1` ACM + custom domain updates | Enforces `sigv4` OAC + HTTPS redirect |
| **AWS CloudFormation** | Template generation, Change Set preview (`describeChangeSet` resource diffs), live event polling, drift detection, `RetainResources` selective stack deletion | Automatic rollback enabled on failure |

---

## 2. Non-Destructive IAM & S3 Policy Merger (`AwsInfraMgr_`)

Implemented in [src/permissions/policy-generator.ts](../src/permissions/policy-generator.ts) and [src/permissions/policy-merger.ts](../src/permissions/policy-merger.ts):

### How `mergePolicyDocuments` Works

1. Reads the existing IAM inline policy or S3 bucket policy (`Statement[]`).
2. Preserves **every unrelated statement** untouched.
3. Replaces **only** statements whose `Sid` either:
   - matches an incoming managed statement `Sid`, **or**
   - begins with `AwsInfraMgr_` matching an explicit `sidPrefixToReplace`.
4. S3 Bucket Policies vs IAM Groups safety check: rejects assigning an IAM Group as an S3 bucket policy `Principal` (AWS disallows group ARNs in resource policies) and recommends identity-based policies instead.

### Common Managed Statement `Sid`s & Policy Names

| Component | Inline Policy Name / Statement Sid Prefix | Permissions Scope |
| --- | --- | --- |
| **Blue/Green GitHub OIDC Role** | `AwsInfraMgr_BlueGreenGitHubDeploy` | ECR token + repo push, SSM `AWS-RunShellScript` on target EC2, ELBv2 listener rule weight modification |
| **React Frontend OIDC Role** | `AwsInfraMgr_ReactS3CloudFrontDeploy` | `s3:ListBucket` + `s3:GetObject|PutObject|DeleteObject` on target bucket, `cloudfront:CreateInvalidation|GetInvalidation` on target distribution |
| **React S3 Origin OAC Policy** | `AwsInfraMgr_AllowCloudFrontOAC_<distId>` | `s3:GetObject` for `cloudfront.amazonaws.com` restricted to `AWS:SourceArn = <distArn>` |
| **RDS-to-ECS Execution Role** | `AwsInfraMgr_RdsSecret_<rdsId>` | `secretsmanager:GetSecretValue` + `DescribeSecret` scoped to `<secretArn>` |
| **S3 Bucket / Identity Generator** | `AwsInfraMgr_S3Bucket_<suffix>` / Object statements | Read-only, write-only, read-write, CloudFront OAC, or custom S3 action presets |

---

## 3. CloudFormation Change Sets & Drift Detection

Used for Complete Application Stacks (`POST /api/blueprints/:name/change-set`, `POST /api/blueprints/:name/deploy`, `GET /api/stacks`, `POST /api/stacks/:name/drift`):

1. **Plan Before Apply**: Every blueprint update generates a CloudFormation **Change Set** showing exact `Add`, `Modify`, `Remove`, and `Replacement` actions before executing.
2. **Real-Time Event Polling**: Streams resource creation/update/rollback status events via `DeploymentMonitor`.
3. **Drift Detection**: Runs `DetectStackDrift` + inspects drifted resources cleanly in both CLI and the Web Control Plane.

---

## 4. Dependency-Safe Deletion Engine (`DeletionSafetyEngine`)

Implemented in [src/core/deletion-engine.ts](../src/core/deletion-engine.ts):

1. **Shared Resource Registry (`shared-resources.yaml`)**: Before deleting a deployment, checks whether any resource (`shared` ALB, VPC, RDS, S3) is marked `reused-external` or depended on by another application.
2. **Automatic Retention Plan (`analyzeManifestDeletion`)**:
   - Classifies shared/external resources into `sharedResourcesToRetain` (so deleting one microservice never takes down `shared-app-lb` or a shared VPC).
   - Highlights `statefulResources` (`rds`, `s3`, `secrets-manager`) explicitly in the preview plan (`POST /api/deployments/delete-plan`).
   - Supports CloudFormation `RetainResources` for stateful resources when deleting a stack (`DELETE /api/deployments`).
3. **Double Confirmation Gate**: Requires verified active AWS `accountId` + exact typed confirmation target (`confirmationText`) in both CLI prompts and HTTP API endpoints (`assertDestructiveApiConfirmation`).
