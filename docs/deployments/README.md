# Deployment Guides Index

Complete deployment documentation for every application stack, Blue/Green EC2 + GitHub pipeline, static frontend CDN, and database topology supported by AWS Infrastructure Manager.

---

## Comparison Matrix

| Guide | Target Runtime | Compute / Hosting | Ingress & TLS | CI/CD Automation | Key Source |
| --- | --- | --- | --- | --- | --- |
| [.NET Blue/Green EC2](dotnet.md) | .NET 8 / ASP.NET Core | EC2 Docker (`5001`/`5002` -> `:80`) + SSM + ECR | Shared ALB host-header rule + weighted Blue/Green TGs | OIDC role + GitHub Secrets/Vars + `setup -> main` merge | [bluegreen-ec2-orchestrator.ts](../../src/deployments/bluegreen-ec2/bluegreen-ec2-orchestrator.ts) |
| [PHP Blue/Green EC2](php.md) | PHP-FPM + Nginx / Apache | EC2 Docker (`5001`/`5002` -> `:80`) + SSM + ECR | Shared ALB host-header rule + weighted Blue/Green TGs | OIDC role + GitHub Secrets/Vars + `setup -> main` merge | [php-bluegreen.bluegreen.yaml](../../blueprints/php-bluegreen.bluegreen.yaml) |
| [Python Blue/Green EC2](python.md) | FastAPI / Uvicorn / Gunicorn / Django | EC2 Docker (`5001`/`5002` -> `:8000`) + SSM + ECR | Shared ALB host-header rule + weighted Blue/Green TGs | OIDC role + GitHub Secrets/Vars + `setup -> main` merge | [python-bluegreen.bluegreen.yaml](../../blueprints/python-bluegreen.bluegreen.yaml) |
| [React Frontend SPA](react-frontend.md) | React / Vite SPA | Private S3 + CloudFront (OAC SigV4, 403/404 -> `/index.html`) | CloudFront HTTPS + optional custom domain (`none` / existing / request `us-east-1` ACM) | OIDC role (`s3:*` + `cloudfront:CreateInvalidation`) + GitHub Secrets/Vars | [react-s3-cloudfront-orchestrator.ts](../../src/deployments/react-frontend/react-s3-cloudfront-orchestrator.ts) |
| [ECS Fargate App Stack](ecs-fargate.md) | Any Container Image (Node, Go, Java, Python, .NET) | ECS Fargate + CloudFormation Change Sets + Optional RDS & S3 | New/Reused ALB + HTTPS redirect + Route 53 Alias | CloudFormation Change Set diff + Blueprint YAML + Rollback circuit breaker | [application-stack-template.ts](../../src/orchestration/templates/application-stack-template.ts) |
| [Dedicated EC2 App Stack](ec2-app.md) | Multi-AZ Linux App (AL2023 / Ubuntu) | 1..N EC2 instances + Encrypted gp3 EBS + IMDSv2 + SSM Role | New/Reused ALB + Instance TG + Optional ACM & Route 53 Alias | Cloud-init User Data + SSM-first administration | [ec2-app-wizard.ts](../../src/deployments/ec2-application/ec2-app-wizard.ts) |
| [Database Stack & RDS-ECS](database-stack.md) | PostgreSQL, MySQL, MariaDB, SQL Server, Aurora | Private RDS (`publiclyAccessible=false`) + Secrets Manager | Private DB Subnets + SG-to-SG ingress only | `RdsEcsConnector` injects `DB_HOST`/`DB_PORT`/`DB_USERNAME`/`DB_PASSWORD` into ECS | [rds-ecs-connector.ts](../../src/deployments/rds-ecs-connector.ts) |

---

## Shared Architectural Guarantees Across All Deployments

1. **Zero Plaintext Secrets on Disk**: Deployment manifests under `~/.aws-infrastructure-manager/` store ARNs and resource IDs only; database credentials use AWS Secrets Manager, GitHub tokens stay in memory (or use `gh` CLI), and sensitive fields are redacted before YAML/log serialization.
2. **Least-Privilege IAM Only**: Every generated role (EC2 SSM/ECR, ECS Task Execution, ECS Task, GitHub OIDC Blue/Green, GitHub OIDC React S3+CloudFront) uses resource-scoped statements merged safely under `AwsInfraMgr_*` Sids.
3. **No Open Public SSH (`22`) or Public Databases (`5432`/`3306`/`1433`)**: Compute workloads default to AWS SSM management (`AmazonSSMManagedInstanceCore`), and Security Groups reference ALB / ECS Security Group IDs directly instead of `0.0.0.0/0`.
4. **Live Step Tracking & Anytime Reconfiguration**: Multi-step Web UI provisioners log every step (`[STEP k/total DONE|FAILED]`) to **Server Logs & Jobs** (`/api/logs/stream`) and support anytime post-deploy updates (`/api/bluegreen/reconfigure`, `/api/react-frontend/update-distribution`, `/api/deployments/reconcile`).
