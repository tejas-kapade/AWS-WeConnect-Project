# WeConnect AWS production deployment runbook

This runbook takes WeConnect from the repository to a production ECS Fargate service. It assumes a single AWS account and Region, an HTTPS domain, and that RDS MariaDB, ElastiCache, and DynamoDB are separate managed services. It does not create Redis, RDS, or DynamoDB containers.

> **Do not send live customer traffic until the application release gates in Step 0 are complete.** The current repository has known production gaps (including no dedicated health endpoint and no explicit MariaDB TLS client configuration). Infrastructure cannot fix those in the task definition.

## Architecture and deployment order

`Browser → Route 53 → HTTPS ALB (ACM certificate, optional WAF) → private ECS Fargate service → RDS MariaDB + ElastiCache + DynamoDB`

Build and push the image first, then prepare networking, data stores, IAM and secrets, register the task definition, and create the ECS service behind the ALB. Use at least two Availability Zones for the production service and database/cache subnet groups where supported by the selected service configuration.

## 0. Close application release gates

Complete and review these code/product changes before production traffic:

1. Add `/healthz` (or another stable health route) that returns a fast success response only when the process is ready. Configure the ALB health check to that route. Avoid a check that creates a DB write on every probe.
2. Configure `mysql2` with RDS CA certificate validation and TLS. Then require TLS at RDS using an appropriate MariaDB parameter group. Do not use an insecure “skip certificate verification” option. [RDS MariaDB TLS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/MariaDB.Concepts.SSLSupport.html)
3. Hash pool passwords and plan migration/reset for existing plaintext pool passwords.
4. Add login and registration rate limits, request/message size limits, and generic login errors. Review XSS protections and the browser’s `localStorage` JWT handling.
5. Remove or restrict production admin read surfaces. The current DynamoDB admin controller calls `ListTables` and `Scan`, and the SQL admin controller browses whole tables. Either disable these routes in production or explicitly grant and accept the broader data exposure. The least-privilege task role below assumes they are disabled.
6. Fix and verify pool deletion: current code deletes legacy `messages` rows in MariaDB although message history is stored in DynamoDB. Define and implement DynamoDB cleanup/retention behavior.
7. Configure `trust proxy` narrowly for the ALB if the app relies on proxy-derived scheme or client IP. Keep `SOCKET_ALLOWED_ORIGINS` restricted to the real site origins.
8. Confirm startup requires `PORT`, `SHUTDOWN_TIMEOUT_MS`, DB variables, `JWT_SECRET`, `JWT_EXPIRES_IN`, `REDIS_URL`, `AWS_REGION`, and `DYNAMODB_MESSAGES_TABLE`. Keep the task stop timeout greater than the graceful shutdown timeout.

Build the image after the code is release-ready. If you need to exercise the current code before these changes, do so only in an isolated staging environment with synthetic data.

## 1. Set deployment values and AWS CLI identity

Choose one Region and record these values in a private deployment worksheet (do not commit it):

- AWS account ID and Region
- ECR repository and immutable image tag (Git commit SHA)
- VPC ID, two or more private app subnet IDs, and public ALB subnet IDs
- ECS cluster and service names
- RDS endpoint, database name, runtime DB user
- ElastiCache primary endpoint, TLS port, and auth configuration
- DynamoDB messages table name
- Domain name and ACM certificate ARN

Install Docker and a current AWS CLI. Configure a named AWS profile with only the deployment permissions needed by the operator. Verify the identity and explicitly set the Region in PowerShell:

```powershell
$env:AWS_PROFILE = "<profile>"
$env:AWS_REGION = "<region>"
$env:AWS_ACCOUNT_ID = (aws sts get-caller-identity --query Account --output text)
aws sts get-caller-identity
aws configure get region
```

Do not use root credentials for deployment. Use MFA and short-lived credentials where available.

## 2. Create ECR and build/push the image

Create the ECR repository in the deployment Region. Enable image scanning on push and immutable tags (console: **ECR → Private registry → Repositories → Create repository**). Configure lifecycle rules to retain the currently deployed images and a reviewed rollback window.

CLI alternative:

```powershell
$repo = "weconnect"
aws ecr create-repository `
  --repository-name $repo `
  --image-tag-mutability IMMUTABLE `
  --image-scanning-configuration scanOnPush=true `
  --encryption-configuration encryptionType=AES256
```

Use a commit SHA tag and build for the architecture chosen for the ECS task. The task definition shown in this folder has no `runtimePlatform`, so Fargate defaults to Linux x86_64; build `linux/amd64` unless you deliberately set the task to ARM64 and verify native dependencies there.

```powershell
$tag = (git rev-parse --short=12 HEAD)
$image = "$env:AWS_ACCOUNT_ID.dkr.ecr.$env:AWS_REGION.amazonaws.com/$repo`:$tag"
aws ecr get-login-password --region $env:AWS_REGION |
  docker login --username AWS --password-stdin "$env:AWS_ACCOUNT_ID.dkr.ecr.$env:AWS_REGION.amazonaws.com"
docker build --platform linux/amd64 --tag $image .
docker push $image
aws ecr describe-images --repository-name $repo --image-ids imageTag=$tag
```

Review the scan results and image digest. Never use `.env` as a Docker build argument or copy it into the image. The repository Dockerfile copies only `package*.json`, `src/`, and `public/`, and runs as the non-root `node` user.

## 3. Create VPC networking

Use an existing approved VPC if one is available. Otherwise, create a VPC with DNS resolution and DNS hostnames enabled, at least two public subnets for the ALB across AZs, and at least two private application subnets across AZs. Use private database subnets for RDS and ElastiCache subnet groups. Do not assign public IPs to ECS tasks, RDS, or ElastiCache.

Create route tables and routes:

- Public ALB subnets route internet traffic through an Internet Gateway.
- Private app subnets use NAT for outbound internet access, or use VPC endpoints for required AWS services. A private-subnet design without NAT needs ECR API and Docker endpoints, S3 gateway endpoint (ECR layers), Secrets Manager interface endpoint, CloudWatch Logs interface endpoint, and DynamoDB gateway endpoint. Enable private DNS for interface endpoints and allow task security group to reach endpoint security groups on TCP 443.
- Do not route database/cache subnets to the public internet.

Create security groups with references between groups:

| Group | Inbound | Outbound / destination |
|---|---|---|
| ALB | TCP 443 from internet; optionally TCP 80 for redirect | TCP 3000 to ECS task group |
| ECS task | TCP 3000 from ALB group only | RDS TCP 3306 to RDS group; ElastiCache TLS port to cache group; HTTPS 443 to endpoints or approved NAT egress |
| RDS | TCP 3306 from ECS task group only | Stateful return traffic |
| ElastiCache | TLS port (typically TCP 6379) from ECS task group only | Stateful return traffic |
| Interface endpoint | TCP 443 from ECS task group | Stateful return traffic |

For the actual ElastiCache port and authentication mode, use the values configured on the cache. Never open task, database, or cache ports to `0.0.0.0/0`.

## 4. Provision data services

Create each service in the same VPC/Region arrangement as the task:

### RDS for MariaDB

1. Create a DB subnet group from private database subnets across at least two AZs.
2. Create a private RDS MariaDB instance with public access disabled, storage encryption enabled, backups/PITR configured, deletion protection for production, and a DB security group allowing port 3306 only from the ECS task group.
3. Create an application database/schema and a dedicated runtime user with only the CRUD/transaction grants the app needs. Keep the master/admin user for migrations and operations; do not put it in ECS.
4. Apply the checked-in schema file `db/schema.sql` using a trusted migration/admin path. Do not import `db/db.sql` or a local dump. Verify table names and required columns against the app before rollout.
5. Require TLS with a supported MariaDB parameter group after the application TLS client configuration in Step 0 is in place. [RDS `require_secure_transport`](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/mariadb-ssl-connections.require-ssl.html)

### ElastiCache Redis/Valkey

1. Create a cache subnet group from private database subnets (or dedicated private cache subnets) and a cache security group accepting only the ECS task security group.
2. Create a production-appropriate replication group/deployment with Multi-AZ/failover as required, encryption at rest, and in-transit TLS enabled. Configure AUTH/access controls supported by the selected engine/deployment and store credentials securely.
3. Use the primary endpoint and TLS port. The application expects `REDIS_URL`; use the TLS scheme (`rediss://`) and ensure the installed `redis` client works with the selected TLS/auth format. TLS must remain certificate-validated. [ElastiCache in-transit encryption](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/in-transit-encryption.html)

### DynamoDB

1. Create the messages table using the key schema already used by the message service: partition key `PK` (string) and sort key `SK` (string), with the application's `POOL#...` and `MSG#...` values.
2. Enable point-in-time recovery, encryption, and an appropriate capacity mode (on-demand is a reasonable initial choice absent measured traffic).
3. Confirm the Region and exact table name. The production app must not set `DYNAMODB_ENDPOINT` and must not use the local dummy AWS credentials.

## 5. Create IAM roles and secrets

### Task execution role

Create an IAM role with trust principal `ecs-tasks.amazonaws.com`. Attach `AmazonECSTaskExecutionRolePolicy` for ECR image pulls and CloudWatch log delivery. Add a policy scoped to the three Secrets Manager secret ARNs for `secretsmanager:GetSecretValue`. If a customer-managed KMS key encrypts those secrets, add `kms:Decrypt` scoped to that key. This role is used by ECS to pull the image, deliver logs, and inject secrets; it is not the role used by application SDK requests. [ECS IAM roles](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ecs-iam-role-overview.html)

### Application task role

Create a separate role with the same ECS tasks trust principal. If admin scan/list routes are disabled, scope a policy to the one messages table ARN with only the actions exercised by the message paths, normally `dynamodb:PutItem`, `dynamodb:Query`, and any required batch delete actions. Inspect the actual service/controller code before finalizing. Do not attach broad `dynamodb:*` or administrator policies. ECS task roles supply credentials through the AWS SDK default credential chain; never inject AWS access keys.

### Secrets Manager

Create three Secrets Manager secrets in the task Region. Store JSON objects, not plain strings, because the task definition selects JSON keys:

```json
{"password":"<runtime-db-password>"}
{"jwt_secret":"<random-value-at-least-32-bytes>"}
{"redis_url":"rediss://:<cache-auth-token>@<cache-primary-endpoint>:6379"}
```

Use strong independent values and restrict read permissions. Copy the full secret ARNs including their generated suffixes for Step 7. Avoid putting secret values in shell command arguments, source control, task-definition plain environment values, or logs.

## 6. Create observability and edge resources

1. Create CloudWatch log group `/ecs/weconnect` in the deployment Region and configure retention, encryption, and access policy. The task definition currently expects this exact name.
2. Request/import an ACM public certificate in the ALB Region for the application domain and validate DNS ownership.
3. Create an internet-facing ALB in the public subnets, with the ALB security group. Create an HTTP target group with target type `ip`, port `3000`, VPC set correctly, and health check path from Step 0. Fargate `awsvpc` targets must use IP target type. [ECS load balancer target type](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/alb.html)
4. Add an HTTPS listener on 443 with the ACM certificate and forward to the target group. Add an HTTP 80 listener that redirects to HTTPS if desired. Set ALB idle timeout and app Socket.IO ping values together; verify long-lived sockets through deploys.
5. Create a Route 53 alias (or the chosen DNS provider equivalent) to the ALB after the service is healthy.
6. Attach a regional WAF web ACL if required. Start managed rules in count mode in staging, inspect sampled requests/logs, tune, then enable blocking. Add rate rules for HTTP endpoints; WAF does not replace authorization and rate limiting for Socket.IO frames after upgrade.
7. Create alarms for ECS task count/deploy failures, ALB unhealthy targets/5xx, RDS connections/storage/failover, DynamoDB throttles/errors, ElastiCache CPU/memory/connections/failover, and log errors. Configure a real operator notification destination and test it.

## 7. Edit and register the ECS task definition

Edit [`weconnect-task-definition.json`](weconnect-task-definition.json) and replace every `<...>` placeholder:

- `executionRoleArn` and `taskRoleArn` with the role ARNs from Step 5.
- `image` with the pushed ECR URI and immutable tag from Step 2.
- `DB_HOST`, `DB_USER`, and `DB_NAME` with the RDS endpoint, restricted runtime user, and schema name; retain `DB_PORT=3306` unless the DB uses a deliberate alternative.
- `DYNAMODB_MESSAGES_TABLE` and `AWS_REGION` with the real table name and Region.
- `SOCKET_ALLOWED_ORIGINS` with exact browser origins, comma-separated and without wildcards or trailing slashes.
- The three `secrets[].valueFrom` strings with full secret ARNs and JSON key selectors as documented in `aws/README.md`.
- `awslogs-region` with the log group Region.

Keep `PORT=3000`, `NODE_ENV=production`, and `SHUTDOWN_TIMEOUT_MS=25000` only if that shutdown period remains appropriate. The `stopTimeout` is 30 seconds, which is greater than the configured 25-second application timeout. Check that the chosen Fargate CPU/memory pair remains valid if you change `512`/`1024`.

Validate JSON and register from the repository root:

```powershell
Get-Content aws/weconnect-task-definition.json -Raw | ConvertFrom-Json | Out-Null
aws ecs register-task-definition --cli-input-json file://aws/weconnect-task-definition.json --region $env:AWS_REGION
```

Save the returned task definition family/revision or ARN. Do not include plaintext secret values in the JSON.

## 8. Create the ECS cluster and service

Create an ECS cluster with Container Insights enabled if its cost is acceptable. Then create a Fargate service with:

- At least two desired tasks across private subnets in at least two AZs for production availability.
- The task security group, `assignPublicIp=DISABLED`, and the registered task definition revision.
- The ALB target group, container name `weconnect-app`, and container port `3000`.
- A suitable health-check grace period and rolling deployment settings. Enable the ECS deployment circuit breaker with rollback.
- Service autoscaling minimum, desired, and maximum counts based on load tests, available subnet IPs, RDS connection budget, ElastiCache connection capacity, and cost. Start with CPU and/or memory target tracking and tune from real metrics. [ECS target tracking](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service-autoscaling-targettracking.html)

Example skeleton (requires the actual target group ARN and network IDs):

```powershell
aws ecs create-cluster --cluster-name weconnect-prod --settings name=containerInsights,value=enabled --region $env:AWS_REGION
aws ecs create-service `
  --cluster weconnect-prod `
  --service-name weconnect-app `
  --task-definition weconnect:<revision> `
  --desired-count 2 `
  --launch-type FARGATE `
  --deployment-controller type=ECS `
  --deployment-configuration 'deploymentCircuitBreaker={enable=true,rollback=true},maximumPercent=200,minimumHealthyPercent=100' `
  --network-configuration 'awsvpcConfiguration={subnets=[<private-subnet-a>,<private-subnet-b>],securityGroups=[<task-security-group>],assignPublicIp=DISABLED}' `
  --load-balancers 'targetGroupArn=<target-group-arn>,containerName=weconnect-app,containerPort=3000' `
  --health-check-grace-period-seconds 90 `
  --region $env:AWS_REGION
```

If creating the service through the console, select the same settings. A service—not `run-task`—keeps the web application running and replaces stopped tasks.

## 9. Stage, verify, and promote

Deploy first to a staging hostname and use synthetic accounts/data. Check:

1. ECS reports all desired tasks `RUNNING`; service events show no repeated replacements.
2. Target group reports healthy IP targets and the HTTPS domain serves the app.
3. Logs show successful startup and connections to Redis; no secret values or tokens appear in logs.
4. Login, registration, pool create/join, message send/history, and denied cross-pool access work.
5. DynamoDB receives and queries the expected message keys; the task role cannot access unrelated tables.
6. Redis-backed rate limiting is shared across two tasks; Socket.IO messages reach clients connected to different tasks.
7. RDS uses TLS, the runtime user lacks admin/schema rights, backups work, and restore procedures are documented/tested.
8. ALB/Socket.IO reconnect behavior works during task replacement and deployment. Confirm the health check does not flap under normal startup.
9. WAF false positives, alarms, notification delivery, log retention, image scan findings, and rollback to the previous image are reviewed.
10. Load and failure tests establish autoscaling limits, task memory/CPU, database pool maximum, Redis connections, and subnet IP headroom.

After staging passes, deploy the exact reviewed image digest to production. Prefer immutable tags/digests, a controlled deployment approval, and the ECS deployment circuit breaker. Keep the previous known-good image and task revision available for rollback. Complete a backup/restore rehearsal and record who owns incident response and secret rotation.

## 10. Operate and update

For each release, build a new image tag, scan it, push it, update the task definition image to the new immutable tag, register a new revision, and update the ECS service. Watch ECS events, target health, logs, and alarms until deployment is stable. Roll back by updating the service to the last known-good task definition revision.

Useful checks:

```powershell
aws ecs describe-services --cluster weconnect-prod --services weconnect-app --region $env:AWS_REGION
aws ecs list-tasks --cluster weconnect-prod --service-name weconnect-app --region $env:AWS_REGION
aws logs tail /ecs/weconnect --since 30m --follow --region $env:AWS_REGION
aws elbv2 describe-target-health --target-group-arn <target-group-arn> --region $env:AWS_REGION
```

Never put live `.env` files, secret payloads, Terraform state, DB dumps, or generated credentials in Git. Keep the local `.env` out of image builds and deployment artifacts. Do not push this repository's Git history to a public remote until the previously committed SQL dump history has been cleaned and any exposed credentials have been rotated; this is separate from pushing a Docker image to ECR.

## References

- [ECS Fargate CLI deployment](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ECS_AWSCLI_Fargate.html)
- [ECS task IAM roles](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ecs-iam-role-overview.html)
- [ECS Secrets Manager environment injection](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-secrets-manager.html)
- [Fargate private networking](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-task-networking.html)
- [ALB with ECS](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/alb.html)
- [RDS MariaDB TLS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/MariaDB.Concepts.SSLSupport.html)
- [ElastiCache in-transit encryption](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/in-transit-encryption.html)
- [ECS service autoscaling](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service-autoscaling-targettracking.html)
