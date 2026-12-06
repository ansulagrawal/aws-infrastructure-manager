# Authentication, Multi-Account SSO & Security Model

Complete guide to AWS and GitHub authentication, IAM Identity Center (AWS SSO) multi-account setups, account-lock safety, and required IAM permissions.

---

## 1. AWS SDK v3 Native Authentication (No AWS CLI Required)

AWS Infrastructure Manager resolves credentials natively in Node/Bun using `@aws-sdk/credential-providers`, `@aws-sdk/client-sts`, `@aws-sdk/client-sso-oidc`, and `@aws-sdk/client-sso`. You **do not** need the `aws` CLI installed to run CLI wizards or the Web Control Plane.

Supported authentication methods:

1. **Default AWS Credential Provider Chain (`fromNodeProviderChain`)**:
   - Reads `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` (+ optional `AWS_SESSION_TOKEN`), `AWS_WEB_IDENTITY_TOKEN_FILE` + `AWS_ROLE_ARN`, ECS container credentials, `AWS_PROFILE`, `~/.aws/credentials`, `~/.aws/config`, or EC2 IMDSv2 automatically.
2. **Named Profiles (`fromIni`)**:
   - Discovers profiles from `~/.aws/config` and `~/.aws/credentials` (exposed in `GET /api/profiles` and selectable in CLI startup or Web UI header/Settings).
3. **AWS SSO / IAM Identity Center Browser OIDC Device Flow**:
   - Native SDK device authorization flow via `@aws-sdk/client-sso-oidc` + `@aws-sdk/client-sso` (no `aws sso login` command needed).
   - Opens/displays the verification URI + user code, polls for completion, lists authorized AWS accounts/roles, and activates temporary STS role credentials in memory.
4. **In-Memory Temporary Credentials (`POST /api/session/credentials`)**:
   - Accepts short-lived `accessKeyId`, `secretAccessKey`, and optional `sessionToken`.
   - Stored **strictly in memory** — **never written** to `.aws/`, `~/.aws-infrastructure-manager/`, YAML files, or logs.

Every authentication step calls `STS GetCallerIdentity` (`AwsSession.activate`) to verify the **12-digit AWS Account ID**, caller ARN, and active region before exposing mutating operations.

---

## 2. Managing Multiple AWS Accounts in the Same IAM Identity Center (SSO) Organization

If your organization uses AWS IAM Identity Center (SSO) and you have access to **multiple AWS accounts** (e.g., staging + production) or multiple roles under the same org:

1. Find your **AWS Access Portal / Start URL** (for example `https://your-org.signin.aws.amazon.com/console` or `https://d-xxxxxxxxxx.awsapps.com/start`).
2. Create **separate named profiles** in `~/.aws/config` sharing one `sso-session`:

```ini
[sso-session my-org]
sso_start_url = https://your-org.awsapps.com/start
sso_region = ap-south-1
sso_registration_scopes = sso:account:access

[profile acme-dev]
sso_session = my-org
sso_account_id = 111111111111
sso_role_name = AdministratorAccess
region = ap-south-1

[profile acme-prod]
sso_session = my-org
sso_account_id = 222222222222
sso_role_name = PowerUserAccess
region = ap-south-1
```

3. Switch cleanly between them at launch or in the UI:
   - CLI: `bun run dev -- --profile acme-dev --region ap-south-1`
   - Web Control Plane: Open **History & Settings** (or the session bar) and pick the target profile from **Discovered AWS Profiles**, or pass `--profile acme-prod` when launching `bun run dashboard`.

---

## 3. Account-Lock Safety & Account Switching

Once a session is active for an AWS Account ID:

- **Accidental cross-account switching is blocked** by `AwsSession.activate`.
- To intentionally switch accounts in the Web Control Plane (`POST /api/session/profile` or `POST /api/session/credentials`), pass `allowAccountSwitch: true` (handled explicitly in the UI Settings switch control) or restart the session.
- **Every destructive action** (`DELETE /api/deployments`, EC2 termination, RDS deletion, ALB/TG/S3/SQS/Lambda deletion) checks the **active verified AWS account ID** and requires a **typed confirmation target** (`assertDestructiveApiConfirmation`).

---

## 4. Recommended Operator IAM Permissions

Attach scoped permissions (never grant `AdministratorAccess` unnecessarily) to the IAM user/role or SSO permission set used to operate AWS Infrastructure Manager:

- `sts:GetCallerIdentity`
- `cloudformation:*` (for ECS stack / Change Set orchestration & drift detection)
- `ec2:*` (VPC, subnets, route tables, SGs, EC2, EBS, key pairs)
- `s3:*`, `rds:*`, `secretsmanager:*`
- `ecs:*`, `ecr:*`, `logs:*`, `application-autoscaling:*`
- `elasticloadbalancing:*`, `acm:*`, `route53:*`, `cloudfront:*`
- `lambda:*`, `sqs:*`, `sns:*`, `ssm:*`
- `iam:Get*`, `iam:List*`, `iam:CreateRole`, `iam:CreateInstanceProfile`, `iam:AddRoleToInstanceProfile`, `iam:AttachRolePolicy`, `iam:PutRolePolicy`, `iam:PutUserPolicy`, `iam:PutGroupPolicy`, `iam:PassRole`
- `pricing:GetProducts` *(optional, for live pre-deploy cost estimates)*

---

## 5. GitHub Authentication (Blue/Green & React CI/CD Provisioning)

Used by `GitHubIntegrationClient` ([src/integrations/github-client.ts](../src/integrations/github-client.ts)) for repository branch discovery, encrypted GitHub Actions secret push (`libsodium-wrappers`), repository variables, and `setup -> main` merges:

1. **Preferred — Authenticated `gh` CLI (Single or Multiple Accounts)**:
   - Discovers **every** logged-in GitHub account via `GET /api/github/status` (`gh auth status --json hosts` with plain-text fallback).
   - Both **`Blue/Green EC2 + GitHub`** (`#bg-gh-user`) and **`React S3 + CloudFront + GH`** (`#rf-gh-user`) populate a **`gh CLI Account`** selector listing all detected handles (highlighting the currently active account).
   - Selecting any account passes `ghUser` per request, resolving that account's token in memory (`gh auth token --hostname github.com --user <ghUser>`) for that request only—without changing your terminal's global active `gh auth switch` state.
2. **Fallback — In-Memory GitHub PAT**:
   - Enter a fine-grained or classic PAT (`repo` scope) in the UI **GitHub PAT (Optional if `gh` logged in)** field.
   - Sent only in the immediate API request (`POST /api/github/branches`, `/api/github/configure`, `/api/github/merge`), redacted cleanly from server logs, and **never written to disk**.
