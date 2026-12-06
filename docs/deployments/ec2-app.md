# Dedicated EC2 Application Stack Guide

Complete reference for provisioning a **multi-AZ Dedicated EC2 Application Stack** (with ALB, Target Group, SSM-managed IAM Instance Profile, Encrypted gp3 EBS, optional HTTPS/ACM listener + Route 53 Alias DNS) via [ec2-app-wizard.ts](../../src/deployments/ec2-application/ec2-app-wizard.ts).

For zero-downtime Blue/Green Docker container swaps on EC2 using GitHub Actions OIDC, see [dotnet.md](dotnet.md), [php.md](php.md), and [python.md](python.md). For serverless Fargate containers, see [ecs-fargate.md](ecs-fargate.md).

---

## 1. Architecture Overview

```text
Internet
  └──► ALB (Reused or newly created internet-facing ALB across >= 2 public AZ subnets)
         ├── If new ALB + ACM Cert: HTTP :80 -> Redirect HTTPS :443 -> Target Group
         ├── If new ALB without Cert: HTTP :80 -> Forward -> Target Group
         └── If reused ALB + domain: Adds lowest free host-header listener rule
                ▼
         Target Group (<appName>-<environment>-tg, protocol HTTP, targetType: instance)
                ▼
         EC2 Instances (<appName>-<environment>-1..N, round-robin across target subnets)
           ├── Security Group (<appName>-<environment>-ec2-sg): allows appPort ONLY from ALB SG
           ├── IAM Role (<appName>-<environment>-ec2-role): AmazonSSMManagedInstanceCore (No SSH needed)
           ├── Encrypted Root EBS Volume (20 GiB gp3, encrypted=true, deleteOnTermination=true)
           ├── IMDSv2 Enforced + Detailed Monitoring (enabled automatically in production)
           └── Optional cloud-init User Data (defaults to Node.js 20 HTTP status server if blank)
```

---

## 2. Interactive Wizard Prompts & Defaults

Run via `bun run dev` -> **Infrastructure Deployment** -> **EC2 Application Stack**:

| Prompt / Field | Default | Notes |
| --- | --- | --- |
| `appName` | `web-app` | Lowercase alphanumeric + hyphens |
| `environment` | Active default | `production`, `staging`, `development`, or `sandbox` |
| `osFamily` | `amazon-linux-2023` | Supports `amazon-linux-2023` or `ubuntu` |
| `instanceType` | `t3.micro` | Selectable EC2 instance size |
| `instanceCount` | `2` | Distributed evenly across target subnets (`i % targetSubnets.length`) |
| `appPort` | `80` | Container / web process listening port (`appPort`) |
| `healthCheckPath` | `/` | ALB Target Group HTTP probe path |
| `vpcId` / subnets | Selected VPC | Prefers private subnets when private subnets exist alongside public ALB subnets |
| `reuseAlb` | Interactive choice | Either attach a host-header rule to an existing ALB or create a new internet-facing ALB |
| `mapDomain` | `false` | Optional `hostname` (`app.example.com`) + `ISSUED` ACM cert + Route 53 Alias `A`/`AAAA` |

---

## 3. Security Groups, IAM & OS Hardening

### 3.1 Security Groups (`buildPresetSecurityGroupRules`)

- **New ALB Security Group (when `reuseAlb = false`)**:
  - `alb` preset: opens HTTP `80` and HTTPS `443` publicly (`0.0.0.0/0`), unrestricted outbound to VPC targets.
- **EC2 App Security Group (`<appName>-<environment>-ec2-sg`)**:
  - `ec2-app` preset: allows TCP `appPort` **only from `albSgId`** (`sourceSecurityGroupId`).
  - **No public SSH (`port 22`) or RDP (`port 3389`) rule is created.** Administration uses AWS Systems Manager (SSM).

### 3.2 IAM Role & Instance Profile (`<appName>-<environment>-ec2-role`)

- **Trust Principal**: `ec2.amazonaws.com` (`sts:AssumeRole`)
- **Attached Managed Policy**: `APPROVED_EC2_MANAGED_POLICIES[0]` (`arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore`)
- **Instance Profile**: Created and attached automatically so Session Manager / RunCommand works without bastion hosts or SSH keys.

### 3.3 Instance Security Defaults

- **IMDSv2**: `HttpTokens: required` enforced in [ec2-manager.ts](../../src/resources/ec2/ec2-manager.ts).
- **Encrypted EBS**: Root volume `/dev/xvda`, `20` GiB `gp3`, `encrypted: true`, `deleteOnTermination: true`.
- **Detailed CloudWatch Monitoring**: Enabled automatically when `environment === 'production'`.
- **Network Placement**: Public IPs are assigned only when launched in a `public` subnet tier (`sub.tier === 'public'`).

---

## 4. Routing, Certificates & DNS Behavior

1. **Reusing an Existing ALB (`reuseAlb = true`)**:
   - Inspects the ALB listeners (`albMgr.inspectLoadBalancer`), prefers HTTPS if present (falls back to first listener), computes the next available rule priority (`suggestNextAvailablePriority`), and inserts a `host-header: [hostname]` listener rule forwarding to `<appName>-<environment>-tg`.
2. **Creating a New ALB (`reuseAlb = false`)**:
   - Creates `<appName>-<environment>-alb` (truncated to 32 chars) across 2 public subnets; enables deletion protection automatically in `production`.
   - If an `ISSUED` ACM certificate is selected: creates HTTP `:80 -> redirect-https` and HTTPS `:443 -> forward` to Target Group.
   - Otherwise: creates HTTP `:80 -> forward` directly to Target Group.
3. **Route 53 / External DNS**:
   - Searches hosted zones (`isZoneAuthoritativeForDomain`); if matched, upserts an ALB Alias record (`A`/`AAAA`). If external DNS is detected, prints exact CNAME instructions (`hostname -> albDnsName`).

---

## 5. Individual EC2 Management & Local Manifest

Created resources (ALB, ALB SG, App SG, IAM Role, Target Group, EC2 instances, Route 53 Alias) are recorded under `~/.aws-infrastructure-manager/deployments/<environment>/` via `createDeploymentManifest`.

Ongoing EC2 operations are also exposed in the Web UI (**EC2 Instances** tab) and API (`GET /api/ec2/instances`, `POST /api/ec2/instances`, `POST /api/ec2/instances/<id>/lifecycle` for start/stop/reboot/terminate, and `GET /api/target-groups/health`).

---

## 6. EC2 Stack Troubleshooting

- **Targets Show `unhealthy` Right After Launch**: Verify your `userData` service binds `0.0.0.0:<appPort>` and responds `200` on `healthCheckPath`. Default fallback `userData` installs Node.js 20 and starts a health server on `appPort`.
- **SSM Agent Offline on Private-Subnet EC2**: Ensure the VPC either routes through a NAT Gateway (`cost-optimized` / `highly-available` VPC preset) or has VPC interface endpoints (`ssm`, `ssmmessages`, `ec2messages`).
