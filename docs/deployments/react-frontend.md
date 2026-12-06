# React SPA Frontend Deployment Guide (S3 + CloudFront OAC + Optional Domain & ACM)

Complete reference for deploying **React / Vite single-page applications (SPAs)** backed by a **private Amazon S3 bucket**, **Amazon CloudFront with Origin Access Control (OAC)**, **SPA 403/404 fallback routing**, **optional custom domain + `us-east-1` ACM SSL certificate**, and **GitHub Actions OIDC CI/CD** (`react-frontend` preset).

For organization-level `.env` overrides (`AWS_INFRA_COMPANY_NAME`, `AWS_INFRA_GITHUB_ORG`, `AWS_INFRA_BASE_DOMAIN`), see [Configuration & Environment Guide](../configuration.md).

---

## 1. Architecture Overview

```text
Browser (HTTPS)
  └──► Amazon CloudFront Distribution (OAC SigV4, HTTP->HTTPS redirect, CachingOptimized)
         ├── Custom Error Responses: HTTP 403 -> /index.html (200)
         │                            HTTP 404 -> /index.html (200)
         ├── Optional Custom Domain + us-east-1 ACM Certificate (SNI-only, TLSv1.2_2021)
         │      └── Optional Route 53 Alias A + AAAA -> Z2FDTNDATAQYW2
         ▼
Private Amazon S3 Bucket (BlockPublicAccess = ALL, AES256, BucketOwnerEnforced)
  └── Bucket Policy: Allow s3:GetObject ONLY from CloudFront Distribution ARN
      (Statement Sid: AwsInfraMgr_AllowCloudFrontOAC_<distId>, non-destructive merge)
         ▲
         │  aws s3 sync + cloudfront create-invalidation
GitHub Actions (OIDC Role -> AWS_ROLE_ARN)
```

> [!IMPORTANT]
> The S3 bucket remains **100% private** (public website hosting is disabled and `BlockPublicAccess` stays enabled). Only the CloudFront distribution can read objects using **Origin Access Control (OAC)** signed requests.

---

## 2. Preset Defaults & Certificate Modes

Built-in template `react-frontend` (see [blueprints/react-frontend.frontend.yaml](../../blueprints/react-frontend.frontend.yaml) and [react-s3-cloudfront-orchestrator.ts](../../src/deployments/react-frontend/react-s3-cloudfront-orchestrator.ts)):

| Setting | Default | Description |
| --- | --- | --- |
| `region` | `ap-south-1` | Region for the S3 bucket and GitHub `AWS_REGION` variable |
| `CLOUDFRONT_CACHING_OPTIMIZED_POLICY_ID` | `658327ea-f89d-4fab-a63d-7e88639e58f6` | AWS Managed CachingOptimized cache policy |
| `CLOUDFRONT_ALIAS_HOSTED_ZONE_ID` | `Z2FDTNDATAQYW2` | Global Route 53 hosted zone ID for CloudFront Alias records |
| `spaRoutingFallback` | `true` | Maps HTTP `403` and `404` responses to `/index.html` with status `200` |
| `s3.versioning` | `true` | Enables S3 versioning on the static asset bucket |
| `certificateMode` | `'none'` \| `'existing-us-east-1'` \| `'request-us-east-1'` | Controls CloudFront custom domain & TLS handling |

### The 3 Domain / Certificate Modes

1. **`none` (Default CloudFront Domain Only)**
   - Uses `<distribution>.cloudfront.net` with `CloudFrontDefaultCertificate: true`.
   - Zero ACM or Route 53 DNS setup required — ideal for staging or immediate launch.
2. **`existing-us-east-1` (Reuse Issued `us-east-1` ACM Certificate)**
   - Requires an `ISSUED` ACM certificate in **`us-east-1`** (mandatory CloudFront requirement, regardless of where your S3 bucket lives).
   - Attaches `Aliases` (`domainName`), `ACMCertificateArn`, `SSLSupportMethod: 'sni-only'`, and `MinimumProtocolVersion: 'TLSv1.2_2021'`.
   - Optionally creates/updates Route 53 `A` + `AAAA` Alias records (`Z2FDTNDATAQYW2`).
3. **`request-us-east-1` (Request New DNS-Validated `us-east-1` ACM Certificate)**
   - Calls ACM in `us-east-1` to request a new DNS-validated certificate for `domainName`.
   - If a Route 53 hosted zone is selected, automatically upserts the CNAME validation record and polls until `ISSUED` (or times out safely with instructions to finish DNS CNAME validation and attach later via **Update Distribution Domain & Cert**).

---

## 3. Provisioning Flow (`ReactFrontendOrchestrator.provision`)

`POST /api/react-frontend/provision` runs `REACT_FRONTEND_PROVISION_STEPS` (6 steps, live-tracked in **Server Logs & Jobs**):

| Step | Action | Details / Resource Created |
| --- | --- | --- |
| `1/6` | **Ensure Private S3 Bucket** | Creates or reuses S3 bucket with `BlockPublicAccess` (`true`), `AES256` encryption, `BucketOwnerEnforced`, and optional versioning. |
| `2/6` | **Resolve ACM SSL Certificate (`us-east-1`)** | Executes chosen `certificateMode` (`none`, `existing-us-east-1`, or `request-us-east-1` + optional Route 53 CNAME validation). |
| `3/6` | **Ensure CloudFront OAC & Distribution** | Ensures Origin Access Control (OAC, `sigv4` signing for S3 origin) and creates or reuses the CloudFront distribution with `CachingOptimized`, HTTP-to-HTTPS redirect, optional custom domain/ACM, and optional 403/404 SPA fallback to `/index.html`. |
| `4/6` | **Apply Least-Privilege S3 OAC Bucket Policy** | Safely merges statement Sid `AwsInfraMgr_AllowCloudFrontOAC_<distId>` into the S3 bucket policy allowing `cloudfront.amazonaws.com` (`AWS:SourceArn = distributionArn`) to execute `s3:GetObject` on `arn:aws:s3:::<bucket>/*`, preserving unrelated statements. |
| `5/6` | **Upsert Route 53 Alias Record (If Custom Domain + Zone)** | Creates/updates `A` and `AAAA` Alias records pointing `<domainName>` to CloudFront (`Z2FDTNDATAQYW2`). |
| `6/6` | **Create Scoped GitHub OIDC IAM Deploy Role** | Creates/updates `<prefix>-github-frontend-role` trusting `token.actions.githubusercontent.com` for `repo:<owner>/<repo>:*` with inline policy `AwsInfraMgr_ReactS3CloudFrontDeploy`. |

Every created resource is saved into `~/.aws-infrastructure-manager/deployments/<environment>/` without secrets.

---

## 4. Exact IAM Permissions (`AwsInfraMgr_ReactS3CloudFrontDeploy`)

### 4.1 S3 Origin Bucket Policy (Merged Safely)

- **Statement Sid**: `AwsInfraMgr_AllowCloudFrontOAC_<distributionId>`
- **Principal**: `{ "Service": "cloudfront.amazonaws.com" }`
- **Action**: `s3:GetObject`
- **Resource**: `arn:aws:s3:::<bucketName>/*`
- **Condition**: `StringEquals: { "AWS:SourceArn": "<cloudFrontDistributionArn>" }`

### 4.2 GitHub Actions OIDC Deploy Role (`AWS_ROLE_ARN`)

- **Trust Provider**: `arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com`
- **Trust Conditions**: `aud = "sts.amazonaws.com"` and `sub = "repo:<owner>/<repo>:*"`
- **Inline Policy Name**: `AwsInfraMgr_ReactS3CloudFrontDeploy`

| Capability | Actions | Resource Scope |
| --- | --- | --- |
| **List Bucket Objects** | `s3:ListBucket` | `arn:aws:s3:::<bucketName>` |
| **Upload / Sync / Prune Build** | `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` | `arn:aws:s3:::<bucketName>/*` |
| **Invalidate CDN Cache** | `cloudfront:CreateInvalidation`, `cloudfront:GetInvalidation` | `<cloudFrontDistributionArn>` |

---

## 5. GitHub Secrets & Variables Pushed Automatically

From **React S3 + CloudFront + GH** in the Web UI (`POST /api/github/configure`):

### GitHub Repository Secrets

| Secret Name | Value Source | Purpose |
| --- | --- | --- |
| `AWS_ROLE_ARN` | Provisioned React OIDC IAM Role ARN | GitHub Actions AWS authentication |
| `AWS_S3_BUCKET` | Target private S3 bucket name | `aws s3 sync dist/ s3://$AWS_S3_BUCKET --delete` |
| `CLOUDFRONT_DISTRIBUTION_ID` | CloudFront Distribution ID | `aws cloudfront create-invalidation --paths "/*"` |
| `VITE_API_KEY` *(optional)* | User-provided value (if supplied) | Build-time frontend API key |

### GitHub Repository Variables

| Variable Name | Value Source | Purpose |
| --- | --- | --- |
| `AWS_REGION` | S3 bucket AWS region (e.g. `ap-south-1`) | AWS CLI region in GitHub Actions |
| `VITE_API_BASE_URL` *(optional)* | Backend API URL (e.g. `https://api.example.com`) | Injected at `vite build` time |

---

## 6. Anytime Reconfiguration & API Routes

| Operation | UI Control | Endpoint |
| --- | --- | --- |
| Load S3 buckets, CloudFront dists, `us-east-1` ACM certs, Route 53 zones, one-by-one steps, GitHub status, presets | **Refresh** / tab open | `GET /api/react-frontend/bootstrap` |
| Save reusable `.frontend.yaml` preset | **Save Template** | `POST /api/react-frontend/templates` |
| Run full 6-step S3 + OAC + CloudFront + OIDC provisioning | **Run All Step 1 S3 + CloudFront (1a–1f)** | `POST /api/react-frontend/provision` |
| Run one-by-one step (`s3`, `acm-cert`, `cloudfront`, `s3-policy`, `route53-dns`, `oidc-and-manifest`) | **Run Next Incomplete Step / Run 1a..1f** | `POST /api/react-frontend/provision-step` |
| Validate private S3 OAC policy, CloudFront deployment status, `us-east-1` ACM cert, GitHub reachability, and HTTPS | **Step 4: Validate Live Frontend** | `POST /api/react-frontend/validate` |
| Attach custom domain, swap `us-east-1` ACM cert, toggle SPA fallback, or upsert Route 53 Alias later (3 steps) | **Update Domain / ACM / SPA Fallback** | `POST /api/react-frontend/update-distribution` |
| Invalidate CDN cache on demand | **Serverless & Ops -> CloudFront** (`POST /api/cloudfront/invalidate`) | `POST /api/cloudfront/invalidate` |
| Push GitHub secrets & variables | **Configure GitHub Secrets** | `POST /api/github/configure` |
| Merge `setup` -> `main` | **Merge Branch** | `POST /api/github/merge` |

---

## 7. React / CloudFront Troubleshooting

- **`AccessDenied` on Deep Routes (`/dashboard/settings`)**: Ensure **SPA Routing Fallback (`403`/`404` -> `/index.html` HTTP `200`)** is enabled. You can toggle it anytime via `POST /api/react-frontend/update-distribution`.
- **`AccessDenied` Even on `/index.html`**: Check the S3 bucket policy includes `AwsInfraMgr_AllowCloudFrontOAC_<distId>` matching the exact `distributionArn`, and confirm the CloudFront origin has an attached `OriginAccessControlId`.
- **ACM Certificate Not Listed in Dropdown**: CloudFront **only accepts ACM certificates created in `us-east-1`** (`N. Virginia`) that are in `ISSUED` status. Choose **Request New `us-east-1` ACM Certificate** if none exist in `us-east-1`.
- **External DNS Registrar (Cloudflare, Namecheap, GoDaddy)**: When not using Route 53, create a `CNAME` record pointing `<domainName>` to `<cloudfrontDomainName>` (and add the ACM DNS validation CNAME if requesting a new certificate).
