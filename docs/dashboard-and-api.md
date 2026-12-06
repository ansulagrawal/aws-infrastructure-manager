# Local Web Control Plane & REST API Reference

Complete reference for running, securing, and automating the **Local Web Control Plane** (`src/dashboard/server.ts`, bound strictly to `http://127.0.0.1:4310`).

---

## 1. Starting & Securing the Dashboard

Launch directly:

```bash
bun run dashboard
# Or customize profile, region, port, or defer browser login:
bun run dashboard -- --profile my-profile --region ap-south-1 --port 4310
bun run dashboard -- --no-auth
```

Or launch from inside the CLI: choose **View Running Infrastructure Dashboard** -> **Launch Local Web Control Plane (`127.0.0.1`)**.

### Built-In HTTP Security Hardening

- **Loopback-Only Bind**: Listens on `127.0.0.1:<port>` (never `0.0.0.0`).
- **CSRF Origin Guard**: Any mutating request (`POST`, `PATCH`, `PUT`, `DELETE`) carrying a non-local `Origin` header (`^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i`) is rejected with `403 SAFETY_VIOLATION`.
- **Security Headers**: Responses set `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store` on all `/api/*` endpoints.
- **Confirmed Deletion Modal**: Destructive operations require supplying the exact active 12-digit AWS `accountId` plus typing `confirmationText`.

---

## 2. Web UI Navigation & Direct URL Routing (All 16 Views)

Every view defined in `NAV_ITEMS` ([src/dashboard/ui-app.ts](../src/dashboard/ui-app.ts)) has its own **HTML5 History URL path** (`history.pushState` + browser Back/Forward `popstate` + direct refresh/bookmark support in `server.ts`):

- **Direct URLs**: Open any view directly in the browser (e.g., `http://127.0.0.1:4310/bluegreen-github`, `/react-frontend`, `/deploy`, `/rds`, `/alb-dns`, `/server-logs`, `/history-settings`).
- **Optional Deep-Link Query Parameters**: On `/bluegreen-github` and `/react-frontend`, pass `?preset=<presetId>&region=<awsRegion>` (for example `http://127.0.0.1:4310/bluegreen-github?preset=php-bluegreen&region=ap-south-1`) to jump straight to that preset/region on load.

### Group 1: Monitor & Deploy

1. **`/` or `/overview` (`overview`) — Live Overview**: Account/region summary cards (running EC2s, ECS clusters/services/tasks, Lambda functions, RDS DBs, ALBs, CloudFront distributions, SQS/SNS, S3 buckets, VPCs, CloudFormation stacks) plus unauthenticated startup profile/credential login.
2. **`/server-logs` (`server-logs`) — Server Logs & Jobs**: Live log stream filterable by level/search (`GET /api/server-logs`, SSE `/api/logs/stream`), live step progress bars (`[STEP k/total DONE|FAILED]`), and recent job history (`GET /api/jobs`).
3. **`/bluegreen-github` (`bluegreen-github`) — Blue/Green EC2 + GitHub**: End-to-end guided stepper & form backed by `GET /api/bluegreen/bootstrap`, provisioning `.NET`, `PHP`, or `Python` Blue/Green EC2 + ECR + Shared ALB stacks (either one-by-one `1a..1g` or all at once), anytime ALB rule reconfiguration, GitHub secrets/variables upload, branch merges, and live validation.
4. **`/react-frontend` (`react-frontend`) — React S3 + CloudFront + GH**: Private S3 + CloudFront OAC + SPA 403/404 fallback + 3 `us-east-1` ACM cert modes (one-by-one `1a..1f` or all at once) + GitHub OIDC & secrets/variables push + CloudFront domain/cert updates + live frontend validation.
5. **`/deploy` (`deploy`) — Deploy & Blueprints**: Upload/validate YAML blueprints, preview CloudFormation Change Sets, inspect cost estimates, execute stack deployments stage-by-stage, and validate live stack drift.
6. **`/discovery` (`discovery`) — Discovery & Import**: Discover unmanaged AWS resources + dependency relationships and import existing resources into local manifests.
7. **`/reconcile` (`reconcile`) — Update & Reconcile**: Inspect live drift and plan updates against local deployment manifests.
8. **`/delete` (`delete`) — Safe Deletion Center**: Preview `DeletionSafetyEngine` reports (shared dependencies, stateful RDS/S3 warnings, `RetainResources`) and delete stacks/deployments with typed confirmation.

### Group 2: Core Infrastructure

9. **`/s3-iam` (`s3-iam`) — S3 & IAM Policies**: Create/inspect/update/delete S3 buckets, generate least-privilege S3 policies (bucket or identity policy), inspect IAM roles/users/groups, and preview non-destructive policy merges.
10. **`/networking` (`networking`) — VPC & Security Groups**: Create preset VPCs (`simple`, `cost-optimized`, `highly-available`), create subnets, inspect AZs, and create/update/delete Security Groups + least-privilege presets (`alb`, `ecs-app`, `ec2-app`, `rds`).
11. **`/ec2` (`ec2`) — EC2 Instances**: Discover AL2023/Ubuntu AMIs, manage SSH KeyPairs (SSM recommended), launch instances (IMDSv2 + encrypted gp3 EBS), and run start/stop/reboot/terminate lifecycle operations.
12. **`/rds` (`rds`) — RDS & ECS Wiring**: Create/inspect private encrypted RDS DBs, trigger start/stop/reboot/snapshot lifecycle actions, and wire an existing RDS DB to an existing ECS Fargate service step-by-step via `RdsEcsConnector`.
13. **`/containers` (`containers`) — ECS Fargate & ECR**: Create ECS clusters, scale/update services, configure Target Tracking auto scaling, debug running & stopped tasks (exit codes & `stoppedReason`), stop runaway tasks, and manage ECR repos & images.
14. **`/alb-dns` (`alb-dns`) — ALB, Domains & SSL**: Create/inspect ALBs, HTTP/HTTPS listeners, host/path listener rules, Target Groups & target health, request DNS-validated ACM certificates, manage Route 53 zones, and upsert Alias records.

### Group 3: Serverless & Ops

15. **`/serverless` (`serverless`) — Lambda, Logs, Secrets, SQS, CDN**: Invoke Lambda functions / inspect config (redacted env vars), read CloudWatch Log events & set retention, create/reveal Secrets Manager secrets and SSM parameters, create/send/purge SQS queues & SNS topics/subscriptions, and invalidate CloudFront distributions (`/*`).
16. **`/history-settings` (`history-settings`) — History & Settings**: View local audit logs (`GET /api/history`), switch AWS profiles/regions or supply temporary credentials, edit runtime `logLevel` / `consoleLogging` / organization overrides / `blueGreenDefaults` / `reactFrontendDefaults`, and update safe resource defaults.

---

## 3. Live Server Logs Drawer & Step Tracker (`JobTracker`)

Every page includes the toggleable bottom **Live Server Logs & Step Progress** drawer powered by Server-Sent Events (`GET /api/logs/stream`) with polling fallback:

- Sends initial `snapshot` (`{ logs, jobs }`) on connect, then pushes real-time `log` and `job` SSE events (`15s` keepalive).
- Tracks multi-step operations via `StepTracker` ([src/core/step-tracker.ts](../src/core/step-tracker.ts)):
  - Displays live counters (`completed / total`), step status badges (`pending`, `running`, `completed`, `failed`), duration (`ms`), and structured metadata (redacted automatically by `redactSensitiveData`).

---

## 4. Complete REST API Endpoint Catalog

### 4.1 Core, Session, Settings & Logs ([server.ts](../src/dashboard/server.ts), [orchestration-routes.ts](../src/dashboard/orchestration-routes.ts))

| Method & Path | Purpose |
| --- | --- |
| `GET /api/health` | Unauthenticated/authenticated health, active `accountId`, and `region` |
| `GET /api/logs/stream` | SSE stream emitting `snapshot`, `log`, and `job` events |
| `GET /api/server-logs` | Fetch buffered server logs (`sinceSeq`, `limit`, `level`, `search`) |
| `DELETE /api/server-logs` | Clear in-memory log buffer |
| `GET /api/jobs` / `GET /api/jobs/:id` | List recent tracked background/provisioning jobs |
| `GET /api/profiles` | Discover `~/.aws/config` + credentials profiles |
| `POST /api/session/profile` | Authenticate with named profile or default credential chain |
| `POST /api/session/credentials` | Activate in-memory temporary STS/IAM credentials |
| `GET /api/regions` / `POST /api/region` | List or switch active AWS region |
| `GET /api/overview` | Full live overview across all 15+ AWS services & organization defaults |
| `GET /api/settings` / `POST /api/settings` | Read or hot-reload `settings.yaml` (logLevel, consoleLogging, org defaults, presets) |
| `POST /api/settings/defaults` | Update `defaults.yaml` (`tags`, `vpcCidr`, `s3`, `rds`, `ecs`) |
| `GET /api/history` | List redacted local audit operation records |

### 4.2 Blueprints, Orchestration, Discovery & Safe Deletion ([orchestration-routes.ts](../src/dashboard/orchestration-routes.ts))

| Method & Path | Purpose |
| --- | --- |
| `GET /api/blueprints` / `POST /api/blueprints` | List or save application YAML blueprints |
| `GET /api/blueprints/:name` | Read a specific blueprint YAML |
| `POST /api/blueprints/validate` | Validate blueprint schema, dependency graph, CloudFormation template preview, and cost estimate |
| `POST /api/blueprints/:name/change-set` | Create & preview a CloudFormation Change Set diff |
| `POST /api/blueprints/:name/deploy` | Execute a CloudFormation Change Set stack deployment |
| `GET /api/discovery` / `GET /api/discovery/relationships` | Discover live AWS resources and their cross-resource links |
| `GET /api/deployments` / `POST /api/deployments/import` | List local manifests or import existing AWS resources |
| `POST /api/change-plan` / `POST /api/deployments/reconcile` | Plan and reconcile manifest drift |
| `POST /api/deployments/delete-plan` / `DELETE /api/deployments` | Generate deletion safety plan (`sharedResourcesToRetain`, `statefulResources`) and execute safe stack/resource deletion |
| `GET /api/stacks`, `/api/stacks/:name`, `POST /api/stacks/:name/drift` | List CloudFormation stacks, inspect resources/events, and trigger drift detection |
| `GET /api/shared-resources` | List shared resources tracked across applications |

### 4.3 Blue/Green EC2, React Frontend & GitHub CI/CD ([bluegreen-github-routes.ts](../src/dashboard/bluegreen-github-routes.ts))

| Method & Path | Purpose |
| --- | --- |
| `GET /api/bluegreen/bootstrap` | Load live ALBs, TGs, VPCs, Subnets, SGs, AMIs, KeyPairs, ECR, IAM, Route 53, GitHub, one-by-one step list, & presets |
| `POST /api/bluegreen/templates` | Save reusable `.bluegreen.yaml` preset |
| `POST /api/bluegreen/provision` | Execute full 10-step `BlueGreenEc2Orchestrator` |
| `POST /api/bluegreen/provision-step` | Execute a single one-by-one Blue/Green step (`inspect-alb`, `ecr`, `sg-and-iam`, `ec2`, `target-groups`, `alb-rule-and-dns`, `oidc-and-manifest`) |
| `POST /api/bluegreen/validate` | Run live deployment validation across EC2/SSM status, Blue/Green Target Group health, ALB host rule, GitHub reachability, and HTTPS `/health` probe |
| `POST /api/bluegreen/reconfigure` | Update ALB rule, priority, or Blue/Green Target Group weights later |
| `GET /api/react-frontend/bootstrap` | Load S3 buckets, CloudFront distributions, `us-east-1` ACM certs, Route 53 zones, one-by-one step list, GitHub & presets |
| `POST /api/react-frontend/templates` | Save reusable `.frontend.yaml` preset |
| `POST /api/react-frontend/provision` | Execute full 6-step `ReactFrontendOrchestrator` |
| `POST /api/react-frontend/provision-step` | Execute a single one-by-one React Frontend step (`s3`, `acm-cert`, `cloudfront`, `s3-policy`, `route53-dns`, `oidc-and-manifest`) |
| `POST /api/react-frontend/validate` | Run live frontend validation across private S3 OAC policy, CloudFront status, `us-east-1` ACM cert, GitHub reachability, and HTTPS availability |
| `POST /api/react-frontend/update-distribution` | Attach custom domain, swap `us-east-1` ACM cert, toggle SPA fallback, or upsert Route 53 Alias |
| `GET /api/github/status` | Check local `gh` CLI login & authentication state |
| `POST /api/github/branches` | List remote branches of `<owner>/<repo>` |
| `POST /api/github/configure` | Push repository Secrets (`libsodium` / `gh`) and Variables |
| `POST /api/github/merge` | Merge `sourceBranch` (`setup`) -> `targetBranch` (`main`) |

### 4.4 Individual AWS Services ([service-routes.ts](../src/dashboard/service-routes.ts))

| Domain | Endpoints |
| --- | --- |
| **S3 & IAM** | `GET/POST/PATCH/DELETE /api/s3/buckets`, `GET/PATCH /api/s3/buckets/:name/permissions`, `GET /api/iam/principals`, `GET /api/iam/inspect`, `POST /api/iam/roles` |
| **VPC & Security Groups** | `GET/POST /api/networking/vpcs`, `GET /api/networking/vpcs/:id`, `POST /api/networking/subnets`, `GET /api/networking/azs`, `GET/POST/DELETE /api/security-groups`, `PATCH/DELETE /api/security-groups/:id/rules` |
| **EC2** | `GET/POST /api/ec2/instances`, `GET /api/ec2/amis`, `GET/POST /api/ec2/keypairs`, `GET/PATCH/DELETE /api/ec2/instances/:id`, `POST /api/ec2/instances/:id/lifecycle` |
| **RDS** | `GET/POST /api/rds/instances`, `GET /api/rds/engines`, `GET/DELETE /api/rds/instances/:id`, `POST /api/rds/instances/:id/lifecycle`, `POST /api/rds/connect-ecs` |
| **ECS & ECR** | `GET/POST /api/ecs/clusters`, `GET/PATCH/DELETE /api/ecs/services`, `GET /api/ecs/tasks`, `POST /api/ecs/services/autoscaling`, `POST /api/ecs/tasks/stop`, `GET/POST/DELETE /api/ecr/repositories`, `GET /api/ecr/images` |
| **ALB, Target Groups, ACM & Route 53** | `GET/POST/DELETE /api/alb/load-balancers`, `GET /api/alb/inspect`, `POST /api/alb/rules`, `POST /api/alb/listeners`, `GET/POST/DELETE /api/target-groups`, `GET /api/target-groups/health`, `GET/POST /api/acm/certificates`, `GET/POST /api/route53/zones`, `GET /api/route53/records`, `POST /api/route53/alias` |
| **Lambda & CloudWatch Logs** | `GET /api/lambda/functions`, `GET/PATCH/DELETE /api/lambda/functions/:name`, `POST /api/lambda/functions/:name/invoke`, `GET /api/logs/groups`, `GET /api/logs/events`, `POST /api/logs/retention` |
| **Secrets & SSM** | `GET/POST /api/secrets`, `POST /api/secrets/reveal`, `GET/POST /api/ssm/parameters`, `POST /api/ssm/parameters/reveal` |
| **SQS, SNS & CloudFront** | `GET/POST/DELETE /api/sqs/queues`, `POST /api/sqs/send`, `POST /api/sqs/purge`, `GET/POST /api/sns/topics`, `POST /api/sns/subscribe`, `POST /api/sns/publish`, `GET /api/cloudfront/distributions`, `POST /api/cloudfront/invalidate` |
