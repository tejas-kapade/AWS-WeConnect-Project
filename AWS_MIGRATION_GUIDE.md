# WeConnect AWS Migration Guide

**Reviewed:** 2026-12-16  
**Scope:** Move the current Node.js, Express, Socket.IO application from local Docker Compose to AWS.  
**Status:** This is a migration plan. The AWS infrastructure described here has not been provisioned by this repository.

This guide explains the target architecture, the source changes to complete before building a production image, an ordered Terraform deployment, CI/CD, operations, and common troubleshooting. AWS service limits, pricing, engine support, and console labels change; verify the linked AWS documentation and regional pricing before deployment.

## 1. Target architecture

```mermaid
flowchart TB
    U[Browser] -->|HTTPS and Socket.IO upgrade| WAF[AWS WAF Web ACL]
    WAF --> ALB[Public Application Load Balancer<br/>ACM certificate]
    ALB -->|HTTP 3000 inside VPC| ECS[ECS service<br/>Fargate tasks across AZs]
    ECS <-->|Socket.IO adapter and rate limits<br/>TLS| REDIS[ElastiCache Redis OSS / Valkey<br/>Multi-AZ replication group]
    ECS -->|TLS 3306| RDS[RDS MariaDB<br/>private DB subnets, Multi-AZ]
    ECS -->|DynamoDB API| DDB[DynamoDB messages table<br/>PITR and KMS]
    ECS -->|Secrets injected at task start| SM[Secrets Manager]
    ECS -->|awslogs| CW[CloudWatch Logs, metrics, alarms]
    CP[CodePipeline] --> CB[CodeBuild: build and scan image]
    CB --> ECR[ECR: immutable image tags, scan]
    ECR --> ECS
    TF[Terraform] -. creates and updates .-> VPC[VPC, subnet, routes, endpoints, SGs, IAM, data services, ALB, WAF, ECS]
    CT[CloudTrail and GuardDuty] -. audit and findings .-> CW
```

### Request and message flow

1. The browser opens the site over HTTPS to the ALB. The regional WAF evaluates HTTP requests, including the initial Socket.IO polling or WebSocket-upgrade request, before the ALB forwards traffic.
2. The ALB forwards to healthy ECS task IPs on port 3000. ALB WebSocket connections remain associated with the selected target while connected. If a connection drops, the browser reconnects and may reach another task.
3. Express handles auth, pool APIs and message-history HTTP requests. Socket.IO authenticates its handshake with a JWT. Each task runs the same application image.
4. RDS MariaDB stores users, pools, pool members and other relational application data. Message records are queried and written in DynamoDB by `src/services/messageService.js`.
5. Socket.IO Redis adapter publishes events between tasks. The Redis sorted-set limiter is shared by tasks, so each user has one five-message-per-five-second window across the service. Redis is transient infrastructure: message history remains in DynamoDB.
6. A message should be authorized against the pool membership in RDS, checked by the shared rate limiter, written to DynamoDB, and then broadcast to that pool's Socket.IO room. The current code does not yet enforce all of that authorization sequence; see the blockers below.
7. ECS service auto scaling adjusts task count. ALB distributes new connections and requests; it does not create or scale tasks itself.

## 2. Important correction: Fargate and Auto Scaling Groups

For **Fargate**, create an ECS service with a minimum, desired and maximum task count, then configure **ECS Service Auto Scaling** (Application Auto Scaling) using CPU, memory, or ALB requests per target. There is no EC2 Auto Scaling Group to create for Fargate; AWS supplies the compute capacity. An ASG is relevant if the service instead uses the ECS EC2 launch type and you manage EC2 container instances. Do not add an unused ASG to this Fargate design. [ECS target tracking scaling](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/target-tracking-create-policy.html)

The ALB target group should use target type **IP** for Fargate `awsvpc` tasks. The task ENI is registered as the target. Fargate tasks need subnets and security groups of their own. [Fargate task networking](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-task-networking.html)

## 3. Repository review: complete these before a production image

These items are based on the current files in this repository. Treat the blocking and critical items as prerequisites before exposing a production service.

### 3.1 Runtime and image

- `Dockerfile` uses `node:18-alpine`. Node 18 is end-of-life. Upgrade to a currently supported LTS release (at this review, Node 24 is Maintenance LTS and Node 26 is Active LTS), confirm native `bcrypt` and the dependency set on the chosen image, then pin a maintained base image. [Node.js release schedule](https://github.com/nodejs/release)
- Make a production image: use `npm ci --omit=dev`, run as a non-root user, keep the image small, and use `CMD ["node", "src/app.js"]` so ECS termination signals reach the Node process directly. Add a `.dockerignore` that excludes `.env*` (with an explicit allow rule only for a safe `.env.example`), `node_modules`, `.git`, Terraform state/vars, local DynamoDB data, test dumps and local-only files.
- The current Dockerfile uses `COPY . .`, while `.dockerignore` does not currently exclude `.env` or the SQL dump. That can bake secrets or local data into a pushed image. Prefer copying only required production files (`package*.json`, `src/`, `public/`) after deciding whether migration scripts need a separate controlled image/job.
- Use immutable ECR tags such as the Git commit SHA, not `latest` as the deployment identity. Turn on image scanning and retention/lifecycle rules. Review scan findings before promotion.
- Add a health endpoint and container health check. Add graceful `SIGTERM` handling: stop accepting connections, allow Socket.IO clients to reconnect, close Redis clients and the MySQL pool, then exit within the ECS stop timeout. Set a suitable ALB deregistration delay and ECS health-check grace period.

### 3.2 Secrets and repository history

- `docker-compose.yml` contains literal MariaDB, JWT and local Redis/DynamoDB settings. Never copy these values into a production task definition or commit new credentials. Use local `.env` ignored by Git and a sanitized `.env.example`; use Secrets Manager for AWS.
- `db/db.sql` contains a database dump with sample users and pool passwords, including legacy plaintext credentials, along with old message content. Do not publish or import this dump into production. Check Git history too: deleting a secret from the current file does not remove it from prior commits. Rotate any real credentials that were committed.
- `src/controllers/authController.js`, `src/middleware/authMiddleware.js`, `src/middleware/adminMiddleware.js`, and `src/app.js` all have a hard-coded JWT fallback. Remove it. Refuse to start when `JWT_SECRET` is absent; use a high-entropy secret from Secrets Manager. Add token expiration and an explicit issuer/audience policy. Plan secret rotation and user re-authentication.
- `src/config/db.js` reads `DB_*` environment variables; inject them from Secrets Manager as ECS task-definition secrets, use a restricted application DB user, require TLS to RDS, and configure a bounded connection pool. Calculate maximum DB connections as `max DB connections per task × maximum ECS task count` plus admin/migration headroom.
- Configure `src/config/dynamoDb.js` to use the AWS SDK default credential chain in AWS. Do not set static AWS keys in a task. Keep the local endpoint and dummy credentials available only for local DynamoDB Local.
- Configure ElastiCache TLS and authentication/access controls. Use the TLS endpoint (`rediss://` with the Redis client) and verify certificate validation. Do not turn off TLS checks to make a connection succeed.

### 3.3 Authorization and application security

- **Critical:** `src/app.js` accepts `join_pool` and `send_message` pool IDs without verifying that the caller joined that pool. `GET /messages/:poolId` also only checks that the JWT is valid. An authenticated user may try to read or send to another pool. Check pool existence and membership on every REST and Socket.IO operation, and join a Socket.IO room only after authorization. Do not trust a pool ID or username supplied by the browser.
- **Critical:** `src/controllers/adminController.js` executes arbitrary SQL from `/admin/query`. This is an application-level database superpower and a high-impact injection/account-takeover target. Disable this endpoint in production, or replace it with a tightly allow-listed operation API using a separate, audited admin path and least-privilege database roles. Do not give the runtime DB account DDL, grant, or broad administrative rights to support this console.
- `src/controllers/poolController.js` stores and compares pool passwords as plaintext. Hash them (for example, bcrypt/Argon2) and verify with a constant-time password-hash compare. Restrict failed pool-password attempts.
- Login/registration currently have no application-level attempt throttle. Add per-IP and per-account limits and generic login errors. Keep WAF rate rules as an outer layer, not the only control.
- Socket.IO currently uses `cors.origin: "*"`. Restrict HTTP and Socket.IO origins to the real application hostnames. Configure Express `trust proxy` narrowly for the ALB so secure scheme/IP handling works without trusting arbitrary forwarded headers.
- JWTs are currently stored in `localStorage`, which an XSS bug can read. Review the full browser code for unsafe HTML insertion, use safe DOM APIs, apply a Content Security Policy, and decide whether to move to `HttpOnly`, `Secure`, `SameSite` cookies with CSRF protection.
- Validate and cap message length and request body size; validate pool IDs and pagination cursors. Return generic client errors; do not send SQL, AWS SDK, or stack details in production responses. Keep error detail in access-controlled logs.
- `src/controllers/adminDynamoController.js` exposes `ListTables` and an unbounded full-table `Scan`. Remove it from production or restrict to a small admin page size and required table/query operations. The task role should not receive broad DynamoDB scan/table administration if the app only needs `PutItem` and `Query` on the messages table.
- Online user count calls `io.fetchSockets()` across the Socket.IO cluster on every connect/disconnect. This is acceptable only at small scale. For larger populations, build shared presence counters/leases in Redis with expiry and account for a user opening multiple sockets.
- Keep WAF rate-based rules for HTTP endpoints, but note WAF does not inspect arbitrary application message frames after a WebSocket connection has upgraded. Keep the application/Redis message limiter, pool authorization and payload validation in place.

### 3.4 Data migration and deployment model

- `scripts/migratePoolCodes.js`, `scripts/createMessagesTable.js`, and `scripts/importMysqlMessagesToDynamo.js` are operational migration/setup scripts. Review them, run only as an explicit one-off from a trusted operator or pipeline migration stage, and do not run schema mutation from every web task at startup.
- Use versioned SQL migrations for RDS, with backup/snapshot and rollback steps. Confirm that the target RDS MariaDB version supports the schema and SQL in the dump; the committed dump is MariaDB 12.2 while local Compose says MariaDB 10.6, so do not assume they are interchangeable.
- For production, build an explicit process for initial user/pool data import, admin account creation, pool password re-hashing, and message import. Preserve IDs/foreign keys and verify row counts. Keep rollback/restore procedures. Do not carry test users or plaintext pool passwords into production.
- The pool cap transaction in `src/services/poolService.js` locks the user row. Retain and verify the needed InnoDB transaction semantics in RDS; consider database constraints/serialization if pool creation races are observed.
- DynamoDB table design is `PK = POOL#<poolId>`, `SK = MSG#<ISO timestamp>#<UUID>`. Keep the access pattern query-oriented, provision on-demand initially unless measured traffic calls for provisioned capacity, enable PITR, and alert on throttles/system errors. Ensure pool deletion has an explicit DynamoDB message-retention/deletion policy: the current deletion code tries to delete from the old MariaDB `messages` table and does not remove DynamoDB items. If that legacy table is removed, the current delete path will fail until it is updated. Define whether message deletion is immediate (batch deletes, paginated by partition) or retained by policy, and handle partial failure explicitly.

### 3.5 Multi-task Socket.IO behavior

- Keep the Redis adapter enabled in every production task. It distributes Socket.IO room broadcasts between tasks. WebSocket connections are inherently sticky to their selected ALB target while open; ALB cookie stickiness is generally not required just for WebSockets. The Redis adapter remains essential for events reaching clients connected to other tasks. [ALB WebSocket behavior](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/edit-target-group-attributes.html)
- Set and monitor the ALB idle timeout and Socket.IO ping interval/timeout together. On task replacement or reconnect, the client must rejoin its room and load history missed while disconnected. Current `public/js/chat.js` rejoins after connection but does not explicitly fetch messages missed during an already-open chat's disconnection; address this before production.
- Ensure message persistence completes before broadcasting. If DynamoDB writes fail, return a clear error and do not broadcast a message that was not saved. Add idempotency/retry behavior for client timeouts so a retried send does not create duplicates.

## 4. Network design

Choose a Region close to users and supported by all selected services. Use at least two Availability Zones (AZs); three AZs can improve resilience where available and budget allows. One VPC can use a simple CIDR such as `10.20.0.0/16`, split into non-overlapping subnets. Reserve enough IP addresses for Fargate task ENIs, interface endpoints, load balancers and future growth.

| Subnet group | AZ layout | Route/access |
|---|---|---|
| Public ALB subnets | One subnet in each selected AZ | Route to Internet Gateway; only ALB is public |
| Private application subnets | One subnet in each selected AZ | ECS Fargate tasks; no public IP; no inbound route from internet |
| Private database subnets | One subnet in each selected AZ | Isolated route table; RDS and ElastiCache only |

Create an Internet Gateway and public route table. Attach the public route table to public ALB subnets with `0.0.0.0/0 -> IGW`. Keep RDS/cache subnets private and do not assign public IPs. ECS tasks run in private application subnets with `assignPublicIp = DISABLED`.

### Private task egress without a NAT Gateway

The app's ordinary calls use AWS APIs, so provision endpoints for the services it actually needs:

- **Gateway endpoints:** DynamoDB and S3. Associate them with private application route tables. Gateway endpoints have no additional endpoint charge. ECR image layers use S3, so the S3 route is needed for private image pulls.
- **Interface endpoints:** `ecr.api`, `ecr.dkr`, `secretsmanager`, and `logs` (CloudWatch Logs). Add others only when used, such as KMS or Systems Manager endpoints for ECS Exec. Interface endpoints have hourly and data-processing charges. Their endpoint security group must accept TCP 443 from the task security group.
- Fargate does not need an ECS interface endpoint just to run tasks. [ECS VPC endpoint guidance](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/vpc-endpoints.html)

No-NAT is an architecture choice, not a universal cost guarantee. Endpoint charges, AZ count, data transfer, NAT pricing and traffic volume differ by Region. Compare the monthly estimate before choosing. If the application later calls non-AWS public services, it needs a controlled egress path (NAT or another approved proxy) or an endpoint for that service.

### Security group plan

Use security-group references rather than broad VPC CIDRs wherever possible:

| Security group | Inbound | Outbound |
|---|---|---|
| `sg-alb` | TCP 443 from internet; TCP 80 only to redirect to HTTPS if enabled | TCP 3000 to `sg-app` |
| `sg-app` | TCP 3000 only from `sg-alb` | TCP 3306 to `sg-rds`; Redis TLS port (commonly 6379) to `sg-cache`; TCP 443 to endpoint SGs; required DNS |
| `sg-rds` | TCP 3306 only from `sg-app` and controlled migration/admin path | Response traffic; no broad inbound |
| `sg-cache` | Redis TLS port only from `sg-app` | Response traffic |
| `sg-vpce` | TCP 443 from `sg-app` | Response traffic |

Do not expose task, database or cache ports to `0.0.0.0/0`. If administrators need SQL access, use a temporary controlled path such as VPN/SSM-managed tooling, not a public RDS endpoint.

## 5. Terraform project setup

Keep infrastructure in the repository but outside the runtime image. A useful structure is:

```text
infra/terraform/
  versions.tf
  providers.tf
  variables.tf
  locals.tf
  networking.tf
  security-groups.tf
  iam.tf
  endpoints.tf
  rds.tf
  dynamodb.tf
  elasticache.tf
  ecr.tf
  alb-waf-dns.tf
  ecs.tf
  autoscaling.tf
  observability.tf
  pipeline.tf
  outputs.tf
  envs/dev.tfvars.example
```

Use a remote Terraform state backend with encryption, versioning and locking supported by the chosen Terraform/backend versions. Never commit `.tfstate`, plan files containing secrets, or real `*.tfvars`. Protect production state and require review for production applies. Pin Terraform/provider versions and review plans.

From PowerShell, after installing Terraform and configuring an AWS CLI profile with an IAM Identity Center or other short-lived credential session:

```powershell
aws sts get-caller-identity --profile weconnect-dev
terraform -chdir=infra/terraform init
terraform -chdir=infra/terraform fmt -check -recursive
terraform -chdir=infra/terraform validate
terraform -chdir=infra/terraform plan -var-file=envs/dev.tfvars
terraform -chdir=infra/terraform apply -var-file=envs/dev.tfvars
```

Use separate AWS accounts or at least separate state and variables for development, staging and production. Keep account IDs, domain names, CIDRs, sizes and secret ARNs as variables/outputs. Never put passwords or JWT values in Terraform variables/state; create secret values through a controlled secret bootstrap process. Terraform state itself can contain sensitive values and must be protected.

## 6. Provision services in a safe order

### Step 1 — IAM foundation and VPC

1. Select the AWS account, Region, domain, AZ count, CIDR plan and expected initial/max traffic.
2. Create a Terraform state backend and CI deployment role with OIDC/CodePipeline trust and narrowly scoped permissions.
3. Create VPC, public ALB subnets, private app subnets, isolated DB subnets, route tables, IGW and VPC Flow Logs.
4. Create security groups from the matrix above. Create VPC endpoints required for private image pull, Secrets Manager, logs, DynamoDB and S3.
5. Verify DNS resolution and endpoint connectivity from a temporary diagnostic task before adding databases.

### Step 2 — Data services and secrets

1. Create RDS MariaDB in a DB subnet group, with public access disabled, encryption with KMS, automated backups, retention, deletion protection in production, and Multi-AZ. Enable and require TLS. [RDS MariaDB Multi-AZ and TLS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/CHAP_MariaDB.html) · [RDS TLS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/MariaDB.Concepts.SSLSupport.html)
2. Create an ElastiCache Redis OSS or Valkey replication group in private subnets, with at least one replica in another AZ, Multi-AZ automatic failover, encryption at rest, TLS in transit, and authentication/access controls. Use the primary/configuration endpoint appropriate for the selected mode. [ElastiCache Multi-AZ](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/AutoFailover.html) · [ElastiCache TLS](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/in-transit-encryption.html)
3. Create the DynamoDB messages table with `PK` and `SK` string keys matching `messageService.js`. Enable PITR and KMS encryption. Start with on-demand capacity and review consumption before choosing provisioned capacity. [DynamoDB PITR](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/PointInTimeRecovery.Tutorial.html)
4. Create Secrets Manager secrets for DB username/password, Redis authentication material (if used), and JWT signing secret. Avoid duplicating values in Terraform state when possible; restrict secret read access.
5. Apply schema using a one-off migration process and a least-privilege migration DB user. Create an initial admin securely, not from a committed SQL seed.

### Step 3 — ECR and IAM roles

1. Create a private ECR repository with tag immutability, KMS encryption where required, image scanning, lifecycle policy and repository policy.
2. Create the **task execution role**: ECR image pull, CloudWatch log stream/write, and `secretsmanager:GetSecretValue` for only the exact secret ARNs needed at container startup (plus `kms:Decrypt` for a customer-managed KMS key).
3. Create the **task role** for application AWS SDK calls. Grant only required DynamoDB actions (`PutItem`, `Query`, and any explicitly needed describe action) on the exact messages table/index ARNs. Add no static keys. Runtime calls to Secrets Manager should be avoided when ECS secret injection is sufficient.
4. Keep CodePipeline, CodeBuild and Terraform deployment roles separate. Build role pushes to the one ECR repository. Deploy role updates the intended ECS service/task definition, not account-wide resources.

### Step 4 — Image, ALB, domain and one Fargate task

1. Upgrade the app runtime and Dockerfile, resolve the blockers in section 3, and create the production ECS task definition (`awsvpc`, CPU/memory, port 3000, task role, execution role, `awslogs`, secrets, health check, read-only filesystem where compatible, and non-root user).
2. Build and push one immutable image to ECR. Do not deploy `latest`.
3. Create an ALB in public subnets, target group with target type `ip`, port 3000, and a lightweight `/healthz` health check. Create an HTTPS listener with an ACM certificate; optionally redirect HTTP 80 to HTTPS.
4. Create an ECS cluster and service with Fargate launch type, private subnets in at least two AZs, `assignPublicIp=DISABLED`, `sg-app`, desired count 1 for the first smoke test, and ALB target group registration.
5. Set `REDIS_URL`, `DB_*`, `DYNAMODB_MESSAGES_TABLE`, `AWS_REGION`, `NODE_ENV=production`, and `JWT_SECRET` via environment configuration/secrets. `DYNAMODB_ENDPOINT` must be unset in AWS so the SDK uses the regional DynamoDB endpoint and task role.
6. Add a domain Route 53 alias to the ALB. Set the browser origin allow-list to the exact HTTPS hostname.
7. Verify `/healthz`, login, pool authorization, message send/history, sockets, logs, database connections and task replacement before adding WAF.

Fargate task networking and target registration are documented in [ECS Fargate networking](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-task-networking.html) and [ECS load balancing](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service-load-balancing.html).

### Step 5 — Prove multi-task operation

1. Raise desired count to 2, with tasks placed across separate AZ subnets.
2. Open simultaneous Socket.IO clients that connect to different tasks. Verify room messages cross tasks using the Redis adapter, online counts behave as intended, and reconnecting clients rejoin rooms and recover missed history.
3. Stop one task and verify ALB health checks remove it, clients reconnect to a healthy task, and ECS replaces the task. Verify active messages survive in DynamoDB and limiter behavior remains shared across tasks.
4. Exercise Redis failover and understand expected behavior. This app currently fails message sends closed when Redis is unavailable because Redis enforces the rate limit; show a user-friendly retry response and monitor the outage.
5. Load-test connection count, message rate, history pagination, database pool usage, task memory/CPU, Redis connections and DynamoDB capacity before setting production limits.

### Step 6 — WAF, logging and alarms

1. Create a **regional** WAF web ACL in the ALB's Region and associate it to the ALB. Start managed rule groups in count mode in staging; tune false positives before blocking. Add rate-based rules for auth and expensive HTTP endpoints. [Associate WAF with ALB](https://docs.aws.amazon.com/waf/latest/developerguide/web-acl-associating-aws-resource.html)
2. Remember WAF protects HTTP requests and the WebSocket handshake. Application-level authorization/rate limits are still required for frames after upgrade.
3. Send structured application logs to CloudWatch Logs with retention and encryption. Include request/correlation ID, task ID, route/event, latency and error class. Never log passwords, tokens, full message bodies or raw secret values.
4. Create alarms and dashboards for:
   - ECS running task count below desired, deployment failures, CPU/memory, restarts and task stops.
   - ALB unhealthy targets, HTTP 5xx, rejected connections and target response time.
   - RDS CPU, free storage, connections, read/write latency, failover and backup status.
   - DynamoDB throttled requests, system errors, consumed capacity and latency.
   - ElastiCache engine CPU/memory, connections, evictions, replication lag and failovers.
   - WAF block/count metrics, CloudWatch log errors, and CodePipeline failures.
5. Enable CloudTrail management-event audit logging to a protected log bucket/account. Decide whether DynamoDB data-event logging is required; it adds cost and must be explicitly configured. Enable GuardDuty and route findings to an operator notification path. These services detect/audit activity; they do not replace app authorization.
6. Create a billing budget and cost alerts. NAT gateways, interface endpoints, ALB LCU usage, logs, WAF, Multi-AZ data stores and cross-AZ traffic all affect cost.

### Step 7 — ECS autoscaling and deployment safety

1. Register ECS desired task count as a scalable target. Set minimum capacity to 2 for production availability and a reviewed maximum that fits subnet IPs, DB connections, Redis connection limits and budget.
2. Add target tracking for CPU/memory and/or ALB requests per target. Tune scale-out and scale-in cooldowns from load tests. Scaling too slowly can create latency; scaling too aggressively can exhaust RDS connections.
3. Enable ECS deployment circuit breaker and rollback, configure health-check grace period, and use rolling deployments with capacity to keep healthy tasks during replacement. [ECS deployment rollback](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-circuit-breaker.html)
4. Configure ALB idle timeout and Socket.IO heartbeats together; test long-lived connections during deploys and idle periods.

### Step 8 — Native AWS CI/CD using CodePipeline and CodeBuild

CodeBuild builds; CodePipeline orchestrates the path from source to deployment. Use a GitHub CodeStar Connection (or a supported AWS source provider) rather than a long-lived personal access token where possible.

1. Add `buildspec.yml` to install from lockfile, run static/security checks and application tests, build the Docker image, tag it with the commit SHA, authenticate and push to ECR, and produce the image-definition artifact for the ECS deploy action.
2. Create CodePipeline stages: **Source → Build/scan → optional manual approval → Deploy to ECS**. Use separate staging and production pipelines/accounts where possible.
3. Configure ECR enhanced scanning or scan-on-push and define a finding threshold that blocks release. Pin dependencies and review `npm audit` and image findings; scanning is not a substitute for maintenance.
4. Use the ECS standard deploy action for a rolling deployment, or deliberately implement a supported blue/green deployment with test/production listeners and rollback criteria.
5. Keep build and deployment roles least-privileged. Never print secrets in build logs. Do not store database passwords or JWT secrets in CodeBuild environment variables as plaintext.
6. Add a production approval stage if a human should review the exact image digest and change before release.

See [CodePipeline ECR build and publish](https://docs.aws.amazon.com/codepipeline/latest/userguide/tutorials-ecr-build-publish.html), [ECS deploy action](https://docs.aws.amazon.com/codepipeline/latest/userguide/action-reference-ECS.html), and [ECR enhanced image scanning](https://docs.aws.amazon.com/AmazonECR/latest/userguide/image-scanning-enhanced.html).

## 7. Encryption and IAM checklist

- **At rest:** KMS encryption for RDS storage/snapshots, DynamoDB, ElastiCache, ECR, CloudWatch log groups, S3 pipeline artifacts and Terraform state where supported. Set key policies and recovery/rotation ownership deliberately.
- **In transit:** HTTPS on ALB, TLS from app to RDS, TLS to ElastiCache, HTTPS to AWS APIs. Keep certificate validation enabled.
- **Task execution role:** image pull, logs, and task-definition secret injection only.
- **Task role:** application DynamoDB table operations only. No `AdministratorAccess`, no `iam:*`, no broad `dynamodb:*`, no ability to change its own role.
- **CodeBuild role:** source artifact access, logs, ECR push to one repository, and narrowly scoped KMS access.
- **CodePipeline/deploy role:** update the named ECS service/task definition and pass only the task/execution roles required by that service.
- **Terraform role:** infrastructure deployment rights only in deployment accounts; keep interactive developer access separate and use short-lived credentials.
- **RDS credentials:** one runtime account with minimum CRUD rights needed by the app and a separate migration/admin account. Keep public access off.
- **DynamoDB endpoints:** use an endpoint policy to restrict access to the intended table where practical; the task role remains the primary authorization boundary.

## 8. Local-to-AWS environment mapping

| Local Compose | AWS target | Required application setting/change |
|---|---|---|
| `db` MariaDB container | RDS MariaDB | `DB_HOST` = RDS DNS endpoint; use secret credentials, TLS, bounded pool |
| `redis` container | ElastiCache Redis OSS/Valkey | `REDIS_URL=rediss://...`; TLS/auth and reconnect behavior |
| `dynamodb-local` | DynamoDB regional endpoint | Unset `DYNAMODB_ENDPOINT`; use `AWS_REGION`, task role, production table name |
| `app` container | ECS Fargate service | `NODE_ENV=production`, `PORT=3000`, health route, graceful SIGTERM |
| Docker Compose env literals | Secrets Manager + non-secret task env | Remove hardcoded defaults/fallbacks and never copy local values |
| Local port mapping 3000 | ALB HTTPS listener → task port 3000 | Tasks private; only `sg-alb` can reach `sg-app` |
| One Node process/Socket.IO | Multiple Fargate tasks + Redis adapter | Enforce Redis adapter in production, room auth and reconnect history recovery |
| Manual local run | CodePipeline + CodeBuild + ECR | Build immutable commit SHA image and deploy through controlled pipeline |

## 9. Migration sequence and go-live checklist

### Before AWS deployment

- [ ] Resolve every Critical/Alert item in `SECURITY_RISKS.md`, especially pool authorization, hard-coded JWT fallback, plaintext pool passwords, SQL admin endpoint, and committed data/secrets.
- [ ] Upgrade Node 18 to a supported LTS and rebuild/test native dependencies.
- [ ] Add `/healthz`, startup/readiness behavior, graceful shutdown, structured logs and request IDs.
- [ ] Restrict CORS, validate requests, cap messages, add auth throttling and audit logs.
- [ ] Confirm Redis TLS works and rate limiter remains shared across multiple app tasks.
- [ ] Add a reconnection/history catch-up strategy for missed Socket.IO messages.
- [ ] Prepare versioned schema/data migrations, sanitized production data, backups and a tested rollback plan.
- [ ] Scan Git history for secrets; rotate exposed credentials and sanitize the SQL dump before publishing.
- [ ] Build the image locally and inspect its file list for `.env`, dumps, `node_modules`, local DynamoDB files and credentials.

### Staged migration

1. Build VPC, IAM, endpoints and empty data services in a dev account with Terraform.
2. Create ECR and push a scanned image. Launch one Fargate task behind an HTTPS ALB.
3. Apply schema and import sanitized users/pools; test data and message access with least-privilege roles.
4. Run two tasks; validate sockets, Redis adapter, limiter, disconnects, rolling deployment and reconnect recovery.
5. Add WAF in count mode, logs and alarms; tune rules and alert thresholds.
6. Load test, fix bottlenecks and establish minimum/maximum autoscaling bounds.
7. Rehearse restore: RDS point-in-time restore, DynamoDB PITR restore, and ElastiCache failover. Ensure restore/runbook permissions work.
8. Deploy production through CodePipeline with an approval gate and a known rollback image.

## 10. Troubleshooting runbook

Run AWS CLI commands with the right profile and Region. Replace bracketed placeholders; do not paste secret values into shell history or support tickets.

### ECS tasks keep stopping or never become healthy

```powershell
aws ecs describe-services --cluster <cluster> --services <service> --region <region>
aws ecs list-tasks --cluster <cluster> --service-name <service> --desired-status STOPPED --region <region>
aws ecs describe-tasks --cluster <cluster> --tasks <task-arn> --region <region>
aws logs tail <log-group> --since 30m --follow --region <region>
```

Check stopped reason and container exit code; then check image architecture/tag, missing secrets, Redis/RDS DNS and security groups, wrong container port, health path/status, startup dependency timeout, task memory/OOM and VPC endpoint routes. ALB targets must be IP type and task port must match.

### ALB returns 502/503 or targets are unhealthy

```powershell
aws elbv2 describe-target-health --target-group-arn <target-group-arn> --region <region>
aws elbv2 describe-load-balancers --names <alb-name> --region <region>
```

Check `sg-alb → sg-app:3000`, health check path and expected status, app binding/listen port, health-check grace period, task logs, WAF logs/metrics and whether tasks have private IPs in registered targets. A 503 often means no healthy targets; a 502 can mean target connection reset or protocol/port mismatch.

### `AccessDenied` for DynamoDB or secret retrieval

```powershell
aws ecs describe-task-definition --task-definition <task-definition> --region <region>
aws iam simulate-principal-policy --policy-source-arn <task-role-arn> --action-names dynamodb:Query dynamodb:PutItem --resource-arns <table-arn>
```

Verify task **role** versus execution role, exact table ARN/Region/name, endpoint policy, KMS key policy and VPC endpoint DNS/route. `DYNAMODB_ENDPOINT` must not point to DynamoDB Local in AWS. For ECS-injected secrets, inspect the **execution role** permissions and secret ARN/version, not only the application task role.

### RDS connection timeout or `Too many connections`

Check RDS status/endpoint, DB subnet route, `sg-rds` inbound from `sg-app`, TLS settings, secret rotation, and maximum pool size × maximum task count. Do not open port 3306 publicly as a quick fix. A database failover changes DNS resolution; use a client/pool that reconnects and refreshes DNS as appropriate.

### Redis errors, limiter 503s, or messages fail during failover

Check ElastiCache primary endpoint, security-group source, TLS scheme/certificate, auth token, subnet group, failover status, memory/connection alarms and app client reconnect logs. The current limiter intentionally fails closed when configured Redis is unavailable. Do not silently fall back to per-task memory in production: each task would then enforce a different limit.

### Socket.IO connects but users on other tasks do not see messages

Confirm every task has Redis adapter enabled, pub/sub clients are connected, all tasks use the same ElastiCache endpoint/credentials, room names are consistent, and WAF/ALB permits the Socket.IO polling and upgrade path. Confirm membership authorization succeeds before room join. Test with clients connected to different task IPs. Redis adapter is for cross-task event delivery; it is not message history storage.

### DynamoDB throttling or unexpectedly high reads

Check CloudWatch table metrics, query key conditions and page limit. History should use `Query` for one `POOL#...` partition with 50 items per page, not table scans. Examine whether admin tooling or migration scripts issue unbounded `Scan`; disable or paginate them. Review hot-pool traffic and capacity mode.

### Pipeline fails to deploy

Check CodeBuild logs for Docker build, ECR auth/push, architecture, image digest and scan gate. Check the CodePipeline ECS deploy action artifact/container name, task-definition render, `iam:PassRole` scope, ECS service events and deployment circuit-breaker reason. Keep the prior image digest available for rollback.

## 11. Day-to-day operational commands

```powershell
aws sts get-caller-identity --profile <profile>
aws ecs describe-services --cluster <cluster> --services <service> --region <region>
aws ecs update-service --cluster <cluster> --service <service> --force-new-deployment --region <region>
aws ecs describe-task-definition --task-definition <task-definition> --region <region>
aws elbv2 describe-target-health --target-group-arn <target-group-arn> --region <region>
aws rds describe-db-instances --db-instance-identifier <db-id> --region <region>
aws elasticache describe-replication-groups --replication-group-id <group-id> --region <region>
aws dynamodb describe-table --table-name <messages-table> --region <region>
aws codepipeline get-pipeline-state --name <pipeline> --region <region>
```

Use `terraform plan` before infrastructure changes and review every production diff. Avoid manual console edits that drift from Terraform; if an emergency console change is required, record it and bring Terraform state/configuration back into agreement.

## 12. Official AWS references

- [Fargate task networking](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-task-networking.html)
- [ECS service auto scaling](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/target-tracking-create-policy.html)
- [ECS VPC endpoints](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/vpc-endpoints.html)
- [S3 and DynamoDB gateway endpoints and pricing](https://docs.aws.amazon.com/vpc/latest/privatelink/gateway-endpoints.html)
- [ECS deployment circuit breaker and rollback](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-circuit-breaker.html)
- [ECR enhanced image scanning](https://docs.aws.amazon.com/AmazonECR/latest/userguide/image-scanning-enhanced.html)
- [RDS for MariaDB](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/CHAP_MariaDB.html)
- [ElastiCache Multi-AZ failover](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/AutoFailover.html)
- [DynamoDB point-in-time recovery](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/PointInTimeRecovery.Tutorial.html)
- [AWS WAF association with regional resources](https://docs.aws.amazon.com/waf/latest/developerguide/web-acl-associating-aws-resource.html)
- [CodePipeline ECR build and publish](https://docs.aws.amazon.com/codepipeline/latest/userguide/tutorials-ecr-build-publish.html)
