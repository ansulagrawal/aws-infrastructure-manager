# AWS Infrastructure Manager — Complete Documentation

Welcome to the documentation hub for **AWS Infrastructure Manager**: a local-first AWS infrastructure control plane built with **TypeScript**, **Bun**, **AWS SDK for JavaScript v3**, and **AWS CloudFormation** (with both an **Interactive CLI** and a **Local Web Control Plane** bound to `127.0.0.1:4310`).

---

## Core Platform & Setup Guides

| Guide | What It Covers |
| --- | --- |
| [Authentication & Identity](authentication.md) | AWS SDK v3 native auth (Default Chain, Named Profiles, AWS SSO / IAM Identity Center browser OIDC flow without AWS CLI, multi-account SSO org setup, in-memory keys), STS Account Lock, Operator IAM policy, and GitHub (`gh` CLI + PAT) auth |
| [Configuration, `.env` & Local State](configuration.md) | Every `.env` variable (`AWS_INFRA_COMPANY_NAME`, `AWS_INFRA_BASE_DOMAIN`, etc.), precedence rules, `settings.yaml` / `defaults.yaml` Zod schemas, `~/.aws-infrastructure-manager/` layout, and runtime log/timeout controls |
| [Web Control Plane & REST API](dashboard-and-api.md) | Starting & operating `bun run dashboard`, all 16 UI sections, Live Server Logs drawer & SSE stream (`/api/logs/stream`), Step-Tracked Jobs, CSRF protection, and the complete REST API catalog |
| [Interactive CLI & Blueprints](cli-and-blueprints.md) | All CLI startup flags (`--profile`, `--region`, `--validate-blueprint`), all 13 main menu workflows, YAML blueprint schema, discovery/import, change plans, cost estimation, and audit history |
| [AWS Services, IAM & Safety Rails](services-and-iam.md) | Detailed guide for all 15 supported AWS services, `AwsInfraMgr_` Sid-preserving IAM/S3 policy merger, Security Group presets, CloudFormation Change Sets & Drift Detection, and Dependency-Safe Deletion Engine |

---

## Deployment Guides (`docs/deployments/`)

See [Deployment Guides Index](deployments/README.md) for the side-by-side comparison matrix, or jump directly to a runtime/stack:

- **[.NET Blue/Green EC2 + ECR + Shared ALB + GitHub CI/CD](deployments/dotnet.md)** (`CONTAINER_PORT=80`)
- **[PHP Blue/Green EC2 + ECR + Shared ALB + GitHub CI/CD](deployments/php.md)** (`CONTAINER_PORT=80`)
- **[Python Blue/Green EC2 + ECR + Shared ALB + GitHub CI/CD](deployments/python.md)** (`CONTAINER_PORT=8000`)
- **[React SPA Frontend (S3 + CloudFront OAC + Optional `us-east-1` ACM + GitHub CI/CD)](deployments/react-frontend.md)**
- **[Complete Containerized Application Stack (ECS Fargate + ECR + ALB + RDS/S3)](deployments/ecs-fargate.md)**
- **[Dedicated EC2 Application Stack (Multi-AZ EC2 + ALB + SSM + Route 53)](deployments/ec2-app.md)**
- **[Database Stack & Existing RDS-to-ECS Connector](deployments/database-stack.md)**

---

## Quick Start Commands

```bash
# Install dependencies (requires Bun >= 1.1)
bun install

# Copy optional org/environment template and edit if desired
cp .env.example .env

# Option A: Interactive terminal CLI
bun run dev

# Option B: Full Local Web Control Plane (http://127.0.0.1:4310)
bun run dashboard

# Validate a blueprint offline before touching AWS
bun run dev -- --validate-blueprint blueprints/acme-api.yaml

# Run lint, typecheck, and unit tests
bun run lint && bun run typecheck && bun run test
```
