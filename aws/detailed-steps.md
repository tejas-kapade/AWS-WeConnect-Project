# WeConnect on AWS — Test Deployment Runbook (ECS Fargate + ALB + RDS + ElastiCache + DynamoDB)

**Goal:** get the whole infrastructure running end to end so you can confirm every piece talks to every other piece.
**Not the goal:** security hardening. We deliberately skip HTTPS, WAF, TLS to RDS/Redis, NAT gateways, etc. A checklist for adding them later is in Part 3.

All commands are **PowerShell** (Windows). Run them in **one PowerShell window** so variables stay alive. If you close the window, use *Appendix A – Reload variables*.

---

## 0. What you are building

```
Browser
   │  http://<alb-dns-name>
   ▼
Application Load Balancer (public subnets, 2 AZs)
   │  port 3000
   ▼
ECS Fargate service — 2 tasks (public subnets, locked to ALB only)
   ├──► RDS MariaDB        (private subnets)  users, pools, etc.
   ├──► ElastiCache Redis  (private subnets)  Socket.IO adapter / rate limit
   └──► DynamoDB           (AWS managed)      chat messages
```

### Simplifications vs. the Codex runbook (on purpose, for testing)

| Codex runbook | This test runbook | Why |
|---|---|---|
| Tasks in private subnets + NAT or 7 VPC endpoints | Tasks in **public subnets** with a public IP, but their security group only accepts traffic from the ALB | NAT gateway costs ~$1/day and endpoints add complexity |
| HTTPS + ACM + Route 53 | **HTTP on the ALB DNS name** | No domain needed |
| TLS-only RDS and Redis, Redis AUTH | Plain connections inside the VPC | The app has no TLS client code yet |
| Dedicated least-privilege DB user | RDS master user | Fewer steps |
| `/healthz` endpoint | ALB health check on `/` | Skips code changes |
| WAF, alarms | Skipped | Later |

### Rough cost
Roughly **US$3–5 per day** while everything is running (ALB + 2 Fargate tasks + RDS + Redis). **Do Part 2 – Cleanup when you finish testing.**

### Order of work (and why)
1. ECR + image (so there is something to run)
2. Network + security groups
3. DynamoDB, RDS, Redis (RDS/Redis take ~5–10 min, so start them early)
4. Load RDS schema through a temporary EC2 helper
5. Secrets + IAM roles + log group
6. ALB (we need its DNS name for `SOCKET_ALLOWED_ORIGINS`)
7. Task definition → ECS cluster → service
8. Test

---

## 1. Prerequisites (one-time)

- AWS account, and an IAM user/role with admin-like rights for this test (**not root**).
- **AWS CLI v2** installed: `aws --version`
- **Docker Desktop** running: `docker --version`
- Your WeConnect repo on disk. Open PowerShell **in the repo root** (the folder that has the `Dockerfile`).
- Git installed.

---

## Part 1 — Build everything

### Step 1 — Set variables and verify your identity

Pick one region and stay in it for everything (the AWS console top-right region dropdown must match!). `ap-south-1` is Mumbai.

```powershell
$REGION     = "ap-south-1"
$env:AWS_REGION = $REGION
$env:AWS_DEFAULT_REGION = $REGION
$ACCOUNT_ID = (aws sts get-caller-identity --query Account --output text)
aws sts get-caller-identity

# Names used throughout the runbook
$REPO     = "weconnect"
$TAG      = "v1"
$CLUSTER  = "weconnect-test"
$SERVICE  = "weconnect-app"
$TABLE    = "weconnect-messages"
```

If you use a named profile: `$env:AWS_PROFILE = "<profile>"` first.

✅ **Checkpoint:** `$ACCOUNT_ID` prints a 12-digit number (`echo $ACCOUNT_ID`).

---

### Step 2 — Create the ECR repository and push the image

```powershell
aws ecr create-repository --repository-name $REPO --image-scanning-configuration scanOnPush=true

$ECR_HOST = "$ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com"
$IMAGE    = "${ECR_HOST}/${REPO}:${TAG}"

aws ecr get-login-password --region $REGION | docker login --username AWS --password-stdin $ECR_HOST

# From the repo root (where the Dockerfile is):
docker build --platform linux/amd64 -t $IMAGE .
docker push $IMAGE

aws ecr describe-images --repository-name $REPO --image-ids imageTag=$TAG
```

Notes:
- `--platform linux/amd64` matters if you are on an ARM laptop (Apple Silicon / Windows ARM). Fargate in this runbook runs x86_64.
- Since this is a test, we ignore the "Step 0" code fixes and use the code as it is.

✅ **Checkpoint:** `describe-images` shows your tag `v1`.

---

### Step 3 — Create the VPC (console wizard, easiest)

1. AWS Console → **VPC** → **Create VPC** → choose **VPC and more**.
2. Fill in exactly:
   - **Name tag auto-generation:** ✔ `weconnect`
   - **IPv4 CIDR block:** `10.0.0.0/16`
   - **Number of Availability Zones:** `2`
   - **Number of public subnets:** `2`
   - **Number of private subnets:** `2`
   - **NAT gateways:** **None** ← important, saves money
   - **VPC endpoints:** **None**
   - **DNS options:** ✔ Enable DNS hostnames, ✔ Enable DNS resolution
3. Click **Create VPC** and wait until it finishes.

Now fetch the IDs into variables:

```powershell
$VPC_ID = (aws ec2 describe-vpcs --filters "Name=tag:Name,Values=weconnect-vpc" --query "Vpcs[0].VpcId" --output text)

$PUB  = (aws ec2 describe-subnets --filters "Name=vpc-id,Values=$VPC_ID" "Name=tag:Name,Values=*public*"  --query "sort_by(Subnets,&AvailabilityZone)[].SubnetId" --output text) -split "\s+"
$PRIV = (aws ec2 describe-subnets --filters "Name=vpc-id,Values=$VPC_ID" "Name=tag:Name,Values=*private*" --query "sort_by(Subnets,&AvailabilityZone)[].SubnetId" --output text) -split "\s+"

$PUB1=$PUB[0];   $PUB2=$PUB[1]
$PRIV1=$PRIV[0]; $PRIV2=$PRIV[1]

"VPC=$VPC_ID  PUB=$PUB1,$PUB2  PRIV=$PRIV1,$PRIV2"
```

✅ **Checkpoint:** one `vpc-…` ID and four different `subnet-…` IDs are printed. If any are empty, check the VPC Name tag in the console and adjust the `Values=` filter.

---

### Step 4 — Security groups

Think of these as "who may talk to whom":

| Group | Allows inbound | From |
|---|---|---|
| `weconnect-alb-sg` | TCP 80 | Internet |
| `weconnect-task-sg` | TCP 3000 | ALB group only |
| `weconnect-db-sg` | TCP 3306 | Task group + helper (bastion) group |
| `weconnect-cache-sg` | TCP 6379 | Task group only |
| `weconnect-bastion-sg` | TCP 22 | Internet (temporary helper, deleted later) |

```powershell
function New-SG($name, $desc) {
  aws ec2 create-security-group --group-name $name --description $desc --vpc-id $VPC_ID --query GroupId --output text
}

$ALB_SG     = New-SG "weconnect-alb-sg"     "WeConnect ALB"
$TASK_SG    = New-SG "weconnect-task-sg"    "WeConnect ECS tasks"
$DB_SG      = New-SG "weconnect-db-sg"      "WeConnect RDS"
$CACHE_SG   = New-SG "weconnect-cache-sg"   "WeConnect Redis"
$BASTION_SG = New-SG "weconnect-bastion-sg" "Temporary helper EC2"

# ALB: HTTP from anywhere
aws ec2 authorize-security-group-ingress --group-id $ALB_SG --protocol tcp --port 80 --cidr 0.0.0.0/0 | Out-Null

# Tasks: 3000 only from the ALB
aws ec2 authorize-security-group-ingress --group-id $TASK_SG --protocol tcp --port 3000 --source-group $ALB_SG | Out-Null

# RDS: 3306 from tasks and from the temporary helper
aws ec2 authorize-security-group-ingress --group-id $DB_SG --protocol tcp --port 3306 --source-group $TASK_SG    | Out-Null
aws ec2 authorize-security-group-ingress --group-id $DB_SG --protocol tcp --port 3306 --source-group $BASTION_SG | Out-Null

# Redis: 6379 from tasks
aws ec2 authorize-security-group-ingress --group-id $CACHE_SG --protocol tcp --port 6379 --source-group $TASK_SG | Out-Null

# Temporary helper: SSH (used through the browser-based "EC2 Instance Connect"; deleted at the end)
aws ec2 authorize-security-group-ingress --group-id $BASTION_SG --protocol tcp --port 22 --cidr 0.0.0.0/0 | Out-Null
```

✅ **Checkpoint:** five `sg-…` IDs exist (`echo $ALB_SG $TASK_SG $DB_SG $CACHE_SG $BASTION_SG`).

---

### Step 5 — DynamoDB messages table

```powershell
aws dynamodb create-table `
  --table-name $TABLE `
  --attribute-definitions AttributeName=PK,AttributeType=S AttributeName=SK,AttributeType=S `
  --key-schema AttributeName=PK,KeyType=HASH AttributeName=SK,KeyType=RANGE `
  --billing-mode PAY_PER_REQUEST | Out-Null

aws dynamodb wait table-exists --table-name $TABLE
aws dynamodb describe-table --table-name $TABLE --query "Table.TableStatus"
```

✅ **Checkpoint:** prints `"ACTIVE"`.

---

### Step 6 — Start RDS MariaDB and ElastiCache Redis (they take a few minutes)

#### 6a. Generate and keep the DB password

```powershell
$DB_PASS = -join ((48..57)+(65..90)+(97..122) | Get-Random -Count 24 | ForEach-Object {[char]$_})
$DB_USER = "admin"
$DB_NAME = "weconnect"
$DB_PASS    # <-- copy this into a safe note now; you need it for the schema step
```

#### 6b. RDS

```powershell
aws rds create-db-subnet-group `
  --db-subnet-group-name weconnect-db-subnets `
  --db-subnet-group-description "WeConnect DB subnets" `
  --subnet-ids $PRIV1 $PRIV2 | Out-Null

aws rds create-db-instance `
  --db-instance-identifier weconnect-db `
  --engine mariadb `
  --db-instance-class db.t3.micro `
  --allocated-storage 20 `
  --master-username $DB_USER `
  --master-user-password $DB_PASS `
  --db-name $DB_NAME `
  --db-subnet-group-name weconnect-db-subnets `
  --vpc-security-group-ids $DB_SG `
  --no-publicly-accessible `
  --storage-encrypted `
  --backup-retention-period 0 `
  --no-multi-az | Out-Null
```

> Open `db/schema.sql` in your repo. If it contains `CREATE DATABASE` / `USE <name>`, make `$DB_NAME` match that name (or just remove the `CREATE DATABASE`/`USE` lines when loading).

#### 6c. ElastiCache Redis (single node, no TLS, no password — test only)

```powershell
aws elasticache create-cache-subnet-group `
  --cache-subnet-group-name weconnect-cache-subnets `
  --cache-subnet-group-description "WeConnect cache subnets" `
  --subnet-ids $PRIV1 $PRIV2 | Out-Null

aws elasticache create-cache-cluster `
  --cache-cluster-id weconnect-redis `
  --engine redis `
  --cache-node-type cache.t3.micro `
  --num-cache-nodes 1 `
  --cache-subnet-group-name weconnect-cache-subnets `
  --security-group-ids $CACHE_SG | Out-Null
```

#### 6d. Wait for both, then read their endpoints

(The waits block your terminal ~5–15 min. You can instead continue with Step 7 and Step 8 in the console while waiting, then come back.)

```powershell
aws rds wait db-instance-available --db-instance-identifier weconnect-db
aws elasticache wait cache-cluster-available --cache-cluster-id weconnect-redis

$DB_HOST = (aws rds describe-db-instances --db-instance-identifier weconnect-db --query "DBInstances[0].Endpoint.Address" --output text)
$REDIS_HOST = (aws elasticache describe-cache-clusters --cache-cluster-id weconnect-redis --show-cache-node-info --query "CacheClusters[0].CacheNodes[0].Endpoint.Address" --output text)
$REDIS_URL = "redis://${REDIS_HOST}:6379"

"DB_HOST=$DB_HOST"
"REDIS_URL=$REDIS_URL"
```

✅ **Checkpoint:** a `…rds.amazonaws.com` host and a `…cache.amazonaws.com` host are printed.

---

### Step 7 — Load the database schema (temporary helper EC2)

RDS is private, so your laptop cannot reach it. We launch a tiny EC2 in a public subnet, connect through the browser, and run the schema. We delete it afterwards.

1. Console → **EC2** → **Launch instance**:
   - **Name:** `weconnect-bastion`
   - **AMI:** Amazon Linux 2023
   - **Instance type:** `t3.micro`
   - **Key pair:** *Proceed without a key pair*
   - **Network settings → Edit:** VPC `weconnect-vpc`, **Subnet:** one of the **public** subnets, **Auto-assign public IP: Enable**, **Select existing security group:** `weconnect-bastion-sg`
2. Launch → select the instance → **Connect** → tab **EC2 Instance Connect** → **Connect**. A browser terminal opens.
3. In that terminal (replace the placeholders):

```bash
sudo dnf install -y mariadb105 git

# Option A: public repo
git clone <your-repo-url> weconnect && cd weconnect

# Option B: private repo or no git -> create the file and paste the contents of db/schema.sql
#   nano schema.sql     (paste, then Ctrl+O, Enter, Ctrl+X)

mysql -h <DB_HOST> -u admin -p <DB_NAME> < db/schema.sql      # use ./schema.sql for Option B
# it asks for the password -> paste $DB_PASS

mysql -h <DB_HOST> -u admin -p <DB_NAME> -e "SHOW TABLES;"
```

✅ **Checkpoint:** `SHOW TABLES;` lists the app's tables (users, pools, etc.).
Do **not** import `db/db.sql` (a local dump) — only `db/schema.sql`.

You can leave the EC2 running for now (useful for debugging) and terminate it in cleanup.

---

### Step 8 — Secrets Manager (DB password + JWT secret)

The task definition reads these as JSON keys, so store JSON objects.

```powershell
# DB password
Set-Content -Path db-secret.json -Value (@{ password = $DB_PASS } | ConvertTo-Json -Compress) -Encoding ascii
$DB_SECRET_ARN = (aws secretsmanager create-secret --name weconnect/db --secret-string file://db-secret.json --query ARN --output text)
Remove-Item db-secret.json

# JWT secret
$JWT = -join ((48..57)+(65..90)+(97..122) | Get-Random -Count 48 | ForEach-Object {[char]$_})
Set-Content -Path jwt-secret.json -Value (@{ jwt_secret = $JWT } | ConvertTo-Json -Compress) -Encoding ascii
$JWT_SECRET_ARN = (aws secretsmanager create-secret --name weconnect/jwt --secret-string file://jwt-secret.json --query ARN --output text)
Remove-Item jwt-secret.json

"$DB_SECRET_ARN"
"$JWT_SECRET_ARN"
```

✅ **Checkpoint:** two ARNs ending in `-AbCdEf` style suffixes. (We keep Redis URL as a normal env var in the test setup because it has no password.)

---

### Step 9 — IAM roles

You need **two** roles. Don't mix them up:

- **Execution role** → used by *ECS itself* to pull the image, write logs, read secrets.
- **Task role** → used by *your app code* to call DynamoDB.

```powershell
# Trust policy shared by both roles
@'
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Service": "ecs-tasks.amazonaws.com" },
    "Action": "sts:AssumeRole"
  }]
}
'@ | Set-Content -Path trust.json -Encoding ascii

# ---- Execution role ----
$EXEC_ROLE_ARN = (aws iam create-role --role-name weconnect-ecs-execution-role `
  --assume-role-policy-document file://trust.json --query Role.Arn --output text)

aws iam attach-role-policy --role-name weconnect-ecs-execution-role `
  --policy-arn arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy

@"
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": "secretsmanager:GetSecretValue",
    "Resource": ["$DB_SECRET_ARN", "$JWT_SECRET_ARN"]
  }]
}
"@ | Set-Content -Path exec-secrets.json -Encoding ascii

aws iam put-role-policy --role-name weconnect-ecs-execution-role `
  --policy-name read-weconnect-secrets --policy-document file://exec-secrets.json

# ---- Task role (app -> DynamoDB, only our table) ----
$TASK_ROLE_ARN = (aws iam create-role --role-name weconnect-ecs-task-role `
  --assume-role-policy-document file://trust.json --query Role.Arn --output text)

@"
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": [
      "dynamodb:PutItem", "dynamodb:GetItem", "dynamodb:UpdateItem",
      "dynamodb:DeleteItem", "dynamodb:Query", "dynamodb:BatchWriteItem"
    ],
    "Resource": "arn:aws:dynamodb:${REGION}:${ACCOUNT_ID}:table/${TABLE}"
  }]
}
"@ | Set-Content -Path task-dynamo.json -Encoding ascii

aws iam put-role-policy --role-name weconnect-ecs-task-role `
  --policy-name weconnect-dynamodb --policy-document file://task-dynamo.json

Remove-Item trust.json, exec-secrets.json, task-dynamo.json
"$EXEC_ROLE_ARN"
"$TASK_ROLE_ARN"
```

> Test-only shortcut: the **admin** pages of the app call `Scan`/`ListTables`, which this policy does **not** allow. That's fine for this test — those pages will error. If you want to use them temporarily, add `dynamodb:Scan` (on the table) and `dynamodb:ListTables` (resource `*`) to the task role.

✅ **Checkpoint:** two role ARNs printed. Wait ~15 seconds before Step 12 (IAM needs a moment to propagate).

---

### Step 10 — CloudWatch log group

```powershell
aws logs create-log-group --log-group-name /ecs/weconnect
aws logs put-retention-policy --log-group-name /ecs/weconnect --retention-in-days 7
```

---

### Step 11 — Application Load Balancer

We create the ALB **before** the task definition because we need its DNS name for `SOCKET_ALLOWED_ORIGINS`.

```powershell
# ALB
$ALB_ARN = (aws elbv2 create-load-balancer --name weconnect-alb --type application --scheme internet-facing `
  --subnets $PUB1 $PUB2 --security-groups $ALB_SG --query "LoadBalancers[0].LoadBalancerArn" --output text)

$ALB_DNS = (aws elbv2 describe-load-balancers --load-balancer-arns $ALB_ARN --query "LoadBalancers[0].DNSName" --output text)

# Longer idle timeout so quiet WebSocket connections are not cut
aws elbv2 modify-load-balancer-attributes --load-balancer-arn $ALB_ARN `
  --attributes Key=idle_timeout.timeout_seconds,Value=120 | Out-Null

# Target group (type IP is REQUIRED for Fargate)
$TG_ARN = (aws elbv2 create-target-group --name weconnect-tg --protocol HTTP --port 3000 `
  --vpc-id $VPC_ID --target-type ip `
  --health-check-path "/" --health-check-interval-seconds 30 `
  --healthy-threshold-count 2 --unhealthy-threshold-count 3 `
  --matcher HttpCode=200-399 `
  --query "TargetGroups[0].TargetGroupArn" --output text)

# Sticky sessions (Socket.IO long-polling needs the same task per client) + faster deploys
aws elbv2 modify-target-group-attributes --target-group-arn $TG_ARN --attributes `
  Key=stickiness.enabled,Value=true `
  Key=stickiness.type,Value=lb_cookie `
  Key=stickiness.lb_cookie.duration_seconds,Value=86400 `
  Key=deregistration_delay.timeout_seconds,Value=30 | Out-Null

# Listener: HTTP 80 -> target group
aws elbv2 create-listener --load-balancer-arn $ALB_ARN --protocol HTTP --port 80 `
  --default-actions Type=forward,TargetGroupArn=$TG_ARN | Out-Null

"App URL will be: http://$ALB_DNS"
```

✅ **Checkpoint:** the URL is printed. It won't work yet (no tasks).

---

### Step 12 — ECS task definition

This file tells ECS *what* to run. The variables you created earlier are substituted automatically.

> **Variable names:** the env/secret names below (`DB_PASSWORD`, `JWT_SECRET`, `REDIS_URL`, …) come from the Codex document. Quickly search your code for `process.env.` and make sure every variable the app reads is listed here.

```powershell
@"
{
  "family": "weconnect",
  "networkMode": "awsvpc",
  "requiresCompatibilities": ["FARGATE"],
  "cpu": "512",
  "memory": "1024",
  "executionRoleArn": "$EXEC_ROLE_ARN",
  "taskRoleArn": "$TASK_ROLE_ARN",
  "runtimePlatform": { "cpuArchitecture": "X86_64", "operatingSystemFamily": "LINUX" },
  "containerDefinitions": [
    {
      "name": "weconnect-app",
      "image": "$IMAGE",
      "essential": true,
      "stopTimeout": 30,
      "portMappings": [ { "containerPort": 3000, "protocol": "tcp" } ],
      "environment": [
        { "name": "NODE_ENV", "value": "production" },
        { "name": "PORT", "value": "3000" },
        { "name": "SHUTDOWN_TIMEOUT_MS", "value": "25000" },
        { "name": "DB_HOST", "value": "$DB_HOST" },
        { "name": "DB_PORT", "value": "3306" },
        { "name": "DB_USER", "value": "$DB_USER" },
        { "name": "DB_NAME", "value": "$DB_NAME" },
        { "name": "JWT_EXPIRES_IN", "value": "1h" },
        { "name": "REDIS_URL", "value": "$REDIS_URL" },
        { "name": "AWS_REGION", "value": "$REGION" },
        { "name": "DYNAMODB_MESSAGES_TABLE", "value": "$TABLE" },
        { "name": "SOCKET_ALLOWED_ORIGINS", "value": "http://$ALB_DNS" }
      ],
      "secrets": [
        { "name": "DB_PASSWORD", "valueFrom": "${DB_SECRET_ARN}:password::" },
        { "name": "JWT_SECRET",  "valueFrom": "${JWT_SECRET_ARN}:jwt_secret::" }
      ],
      "logConfiguration": {
        "logDriver": "awslogs",
        "options": {
          "awslogs-group": "/ecs/weconnect",
          "awslogs-region": "$REGION",
          "awslogs-stream-prefix": "app"
        }
      }
    }
  ]
}
"@ | Set-Content -Path weconnect-task-definition.json -Encoding ascii

# Validate JSON, then register
Get-Content weconnect-task-definition.json -Raw | ConvertFrom-Json | Out-Null
aws ecs register-task-definition --cli-input-json file://weconnect-task-definition.json --query "taskDefinition.taskDefinitionArn" --output text
```

✅ **Checkpoint:** prints `arn:aws:ecs:…:task-definition/weconnect:1`.

Do not commit `weconnect-task-definition.json` to Git if you ever put real values in it that you care about (here only secret *ARNs* are inside, no secret values, but keep the habit).

---

### Step 13 — ECS cluster and service

```powershell
aws ecs create-cluster --cluster-name $CLUSTER --settings name=containerInsights,value=enabled | Out-Null

aws ecs create-service `
  --cluster $CLUSTER `
  --service-name $SERVICE `
  --task-definition weconnect `
  --desired-count 2 `
  --launch-type FARGATE `
  --deployment-configuration "deploymentCircuitBreaker={enable=true,rollback=true},maximumPercent=200,minimumHealthyPercent=100" `
  --network-configuration "awsvpcConfiguration={subnets=[$PUB1,$PUB2],securityGroups=[$TASK_SG],assignPublicIp=ENABLED}" `
  --load-balancers "targetGroupArn=$TG_ARN,containerName=weconnect-app,containerPort=3000" `
  --health-check-grace-period-seconds 90 | Out-Null

# Wait until the service is stable (up to ~10 min)
aws ecs wait services-stable --cluster $CLUSTER --services $SERVICE
```

(Using `--task-definition weconnect` without a number means "latest ACTIVE revision".)

Why `assignPublicIp=ENABLED`? The tasks sit in public subnets so they can reach ECR, Secrets Manager, CloudWatch and DynamoDB over the internet **without** a NAT gateway. The task security group still only accepts port 3000 from the ALB, so nobody can reach the containers directly.

✅ **Checkpoint:**

```powershell
aws ecs describe-services --cluster $CLUSTER --services $SERVICE --query "services[0].{desired:desiredCount,running:runningCount,status:status}"
aws elbv2 describe-target-health --target-group-arn $TG_ARN --query "TargetHealthDescriptions[].{ip:Target.Id,state:TargetHealth.State}"
```

You want `running: 2` and both targets `healthy`.

---

### Step 14 — Test the application

Open in a browser:

```powershell
Start-Process "http://$ALB_DNS"
```

Test checklist (tick each one):

- [ ] Home page loads over HTTP
- [ ] Register a new user, then log in
- [ ] Create a pool (chat room)
- [ ] Send a message → it appears instantly
- [ ] Refresh the page → message history loads (**proves DynamoDB read**)
- [ ] Verify data: `aws dynamodb scan --table-name $TABLE --max-items 5` shows `POOL#…` / `MSG#…` items
- [ ] Open the app in two browsers (one normal, one incognito) as two users in the same pool → messages arrive live (**proves Socket.IO + Redis + sticky sessions**)
- [ ] Check logs: `aws logs tail /ecs/weconnect --since 15m --follow`
- [ ] Kill one task and confirm ECS replaces it:
  ```powershell
  $T = (aws ecs list-tasks --cluster $CLUSTER --service-name $SERVICE --query "taskArns[0]" --output text)
  aws ecs stop-task --cluster $CLUSTER --task $T | Out-Null
  ```
  The app should stay up on the other task while a new one starts.

🎉 If all boxes are ticked, your infrastructure works end to end.

---

### Step 15 (optional) — ECS auto scaling (the "ASG" part)

For Fargate, scaling is done by **Application Auto Scaling on the ECS service** (there are no EC2 instances, so no EC2 Auto Scaling Group).

```powershell
$RES = "service/$CLUSTER/$SERVICE"

aws application-autoscaling register-scalable-target `
  --service-namespace ecs --resource-id $RES `
  --scalable-dimension ecs:service:DesiredCount `
  --min-capacity 2 --max-capacity 4

@'
{
  "TargetValue": 60.0,
  "PredefinedMetricSpecification": { "PredefinedMetricType": "ECSServiceAverageCPUUtilization" },
  "ScaleOutCooldown": 60,
  "ScaleInCooldown": 120
}
'@ | Set-Content -Path scaling.json -Encoding ascii

aws application-autoscaling put-scaling-policy `
  --policy-name weconnect-cpu-60 `
  --service-namespace ecs --resource-id $RES `
  --scalable-dimension ecs:service:DesiredCount `
  --policy-type TargetTrackingScaling `
  --target-tracking-scaling-policy-configuration file://scaling.json

Remove-Item scaling.json
```

Rule of thumb: when the service averages above 60% CPU it adds tasks (max 4), and removes them when it drops (min 2).

---

### Step 16 — Deploying a new version of the app

```powershell
$TAG = "v2"                       # always use a NEW tag
$IMAGE = "${ECR_HOST}/${REPO}:${TAG}"

docker build --platform linux/amd64 -t $IMAGE .
docker push $IMAGE

# Edit the image line in weconnect-task-definition.json (or regenerate it by re-running Step 12 with the new $IMAGE)
aws ecs register-task-definition --cli-input-json file://weconnect-task-definition.json | Out-Null

aws ecs update-service --cluster $CLUSTER --service $SERVICE --task-definition weconnect | Out-Null
aws ecs wait services-stable --cluster $CLUSTER --services $SERVICE
```

Rollback: `aws ecs update-service --cluster $CLUSTER --service $SERVICE --task-definition weconnect:<previous-revision>`.

---

## Part 2 — Troubleshooting (look here first when something fails)

**Always start with these two commands:**

```powershell
# Why did the task stop?
$STOPPED = (aws ecs list-tasks --cluster $CLUSTER --service-name $SERVICE --desired-status STOPPED --query "taskArns[0]" --output text)
aws ecs describe-tasks --cluster $CLUSTER --tasks $STOPPED --query "tasks[0].{stopped:stoppedReason,container:containers[0].reason,exit:containers[0].exitCode}"

# App logs
aws logs tail /ecs/weconnect --since 30m
```

| Symptom | Likely cause | Fix |
|---|---|---|
| `CannotPullContainerError` | Image tag wrong, or tasks have no internet | Check `$IMAGE` value; make sure service uses **public subnets + `assignPublicIp=ENABLED`** |
| `exec format error` in logs | Image built for ARM | Rebuild with `--platform linux/amd64` and push a new tag |
| `ResourceInitializationError … secretsmanager` | Execution role lacks secret access, or secret ARN wrong | Re-check Step 8 ARNs and the `read-weconnect-secrets` policy; the `valueFrom` must end with `:password::` / `:jwt_secret::` |
| Task starts then exits immediately | A required env var is missing or app can't connect to DB/Redis | Read the logs; compare `process.env.*` in code with Step 12 |
| Logs: DB `ETIMEDOUT` / `ECONNREFUSED` | DB SG doesn't allow task SG, wrong host | Check Step 4 rule for `$DB_SG` from `$TASK_SG`; re-print `$DB_HOST` |
| Logs: DB `Access denied` | Wrong password or user | Password in secret must equal the one used in `create-db-instance` |
| Logs: Redis `ECONNREFUSED` / timeout | Cache SG, wrong URL, or TLS expected | Must be `redis://` (no TLS in this test); check `$CACHE_SG` allows `$TASK_SG` |
| Targets `unhealthy` | `/` doesn't return 200–399, wrong port, or SG | Run `describe-target-health` to see the reason; check `$TASK_SG` allows 3000 from `$ALB_SG`; confirm app listens on `PORT=3000` |
| Page loads but chat doesn't connect / CORS error in browser console | `SOCKET_ALLOWED_ORIGINS` doesn't exactly match the URL | Must be exactly `http://<alb-dns>` (no trailing slash). Fix in the task def, register a new revision, update the service |
| Messages don't persist after refresh | DynamoDB table name/region wrong, or task role missing | Check `DYNAMODB_MESSAGES_TABLE`, `AWS_REGION`, task role policy; look for `AccessDeniedException` in logs |
| App behaves oddly only with `NODE_ENV=production` (e.g., secure cookies, forced HTTPS) | Production-only code paths expecting HTTPS | For this HTTP test, temporarily set `NODE_ENV` to `development` in the task definition |
| `aws ecs wait services-stable` times out | Tasks keep failing | See "Why did the task stop?" above; circuit breaker will roll back automatically |

---

## Part 2b — Cleanup (do this when finished, to stop the bill)

Run in this order. Replace/skip anything you didn't create.

```powershell
# 1. ECS
aws ecs update-service --cluster $CLUSTER --service $SERVICE --desired-count 0 | Out-Null
aws ecs delete-service --cluster $CLUSTER --service $SERVICE --force | Out-Null
aws application-autoscaling deregister-scalable-target --service-namespace ecs --resource-id "service/$CLUSTER/$SERVICE" --scalable-dimension ecs:service:DesiredCount 2>$null
aws ecs delete-cluster --cluster $CLUSTER | Out-Null

# 2. Load balancer
aws elbv2 delete-load-balancer --load-balancer-arn $ALB_ARN
Start-Sleep -Seconds 60
aws elbv2 delete-target-group --target-group-arn $TG_ARN

# 3. Databases (these take a few minutes)
aws rds delete-db-instance --db-instance-identifier weconnect-db --skip-final-snapshot --delete-automated-backups | Out-Null
aws elasticache delete-cache-cluster --cache-cluster-id weconnect-redis | Out-Null
aws rds wait db-instance-deleted --db-instance-identifier weconnect-db
aws elasticache wait cache-cluster-deleted --cache-cluster-id weconnect-redis
aws rds delete-db-subnet-group --db-subnet-group-name weconnect-db-subnets
aws elasticache delete-cache-subnet-group --cache-subnet-group-name weconnect-cache-subnets

# 4. DynamoDB, secrets, logs, image repo
aws dynamodb delete-table --table-name $TABLE | Out-Null
aws secretsmanager delete-secret --secret-id weconnect/db  --force-delete-without-recovery | Out-Null
aws secretsmanager delete-secret --secret-id weconnect/jwt --force-delete-without-recovery | Out-Null
aws logs delete-log-group --log-group-name /ecs/weconnect
aws ecr delete-repository --repository-name $REPO --force | Out-Null

# 5. IAM roles
aws iam delete-role-policy --role-name weconnect-ecs-execution-role --policy-name read-weconnect-secrets
aws iam detach-role-policy --role-name weconnect-ecs-execution-role --policy-arn arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy
aws iam delete-role --role-name weconnect-ecs-execution-role
aws iam delete-role-policy --role-name weconnect-ecs-task-role --policy-name weconnect-dynamodb
aws iam delete-role --role-name weconnect-ecs-task-role
```

Then **manually in the console**:
1. **EC2 → Instances →** terminate `weconnect-bastion`.
2. After it is terminated, delete the 5 security groups (EC2 → Security Groups; delete `task`, `db`, `cache`, `bastion`, `alb` — if one refuses, wait a minute and retry, or delete in that order).
3. **VPC →** select `weconnect-vpc` → **Actions → Delete VPC** (this also removes subnets, route tables and the internet gateway).
4. ECS → Task definitions → deregister `weconnect` revisions (optional; no cost).

Finally check **Billing → Cost Explorer** / **EC2 → Load Balancers / Elastic IPs** the next day to be sure nothing is left running.

---

## Part 3 — Later: hardening checklist (after the test works)

Do these one at a time, re-testing after each:

1. **HTTPS:** request an ACM certificate, add an HTTPS:443 listener, redirect 80→443, point a Route 53 record at the ALB, update `SOCKET_ALLOWED_ORIGINS` to `https://your-domain`.
2. **Private tasks:** move the ECS service into the private subnets (`assignPublicIp=DISABLED`) and add either a NAT gateway or VPC endpoints (ECR api + dkr, S3 gateway, Secrets Manager, CloudWatch Logs, DynamoDB gateway).
3. **Health endpoint:** add `/healthz` to the app; switch the target group health check to it.
4. **RDS TLS:** configure `mysql2` with the RDS CA bundle, then set `require_secure_transport=1` in a parameter group.
5. **Redis TLS + AUTH:** recreate the cache with in-transit encryption and an auth token; use a `rediss://` URL stored in Secrets Manager.
6. **Least-privilege DB user** instead of the master user; keep the master credentials out of ECS.
7. **App fixes (Codex "Step 0"):** hash pool passwords, add rate limits, disable admin Scan/browse routes in production, fix pool deletion (DynamoDB cleanup), `trust proxy`.
8. **WAF** (start in count mode), CloudWatch alarms with a real SNS notification target, RDS backups/Multi-AZ, DynamoDB point-in-time recovery.
9. **Infrastructure as Code:** convert these steps into CloudFormation templates (VPC → data stores → IAM → ALB → ECS) once you know the manual flow works.

---

## Appendix A — Reload variables (if you closed PowerShell)

Re-run Step 1, then:

```powershell
$VPC_ID = (aws ec2 describe-vpcs --filters "Name=tag:Name,Values=weconnect-vpc" --query "Vpcs[0].VpcId" --output text)
$PUB  = (aws ec2 describe-subnets --filters "Name=vpc-id,Values=$VPC_ID" "Name=tag:Name,Values=*public*"  --query "sort_by(Subnets,&AvailabilityZone)[].SubnetId" --output text) -split "\s+"
$PRIV = (aws ec2 describe-subnets --filters "Name=vpc-id,Values=$VPC_ID" "Name=tag:Name,Values=*private*" --query "sort_by(Subnets,&AvailabilityZone)[].SubnetId" --output text) -split "\s+"
$PUB1=$PUB[0]; $PUB2=$PUB[1]; $PRIV1=$PRIV[0]; $PRIV2=$PRIV[1]

function Get-SG($name) { aws ec2 describe-security-groups --filters "Name=vpc-id,Values=$VPC_ID" "Name=group-name,Values=$name" --query "SecurityGroups[0].GroupId" --output text }
$ALB_SG=Get-SG weconnect-alb-sg; $TASK_SG=Get-SG weconnect-task-sg; $DB_SG=Get-SG weconnect-db-sg; $CACHE_SG=Get-SG weconnect-cache-sg; $BASTION_SG=Get-SG weconnect-bastion-sg

$ECR_HOST = "$ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com"
$IMAGE    = "${ECR_HOST}/${REPO}:${TAG}"

$DB_USER="admin"; $DB_NAME="weconnect"
$DB_HOST    = (aws rds describe-db-instances --db-instance-identifier weconnect-db --query "DBInstances[0].Endpoint.Address" --output text)
$REDIS_HOST = (aws elasticache describe-cache-clusters --cache-cluster-id weconnect-redis --show-cache-node-info --query "CacheClusters[0].CacheNodes[0].Endpoint.Address" --output text)
$REDIS_URL  = "redis://${REDIS_HOST}:6379"

$DB_SECRET_ARN  = (aws secretsmanager describe-secret --secret-id weconnect/db  --query ARN --output text)
$JWT_SECRET_ARN = (aws secretsmanager describe-secret --secret-id weconnect/jwt --query ARN --output text)
$EXEC_ROLE_ARN  = (aws iam get-role --role-name weconnect-ecs-execution-role --query Role.Arn --output text)
$TASK_ROLE_ARN  = (aws iam get-role --role-name weconnect-ecs-task-role --query Role.Arn --output text)

$ALB_ARN = (aws elbv2 describe-load-balancers --names weconnect-alb --query "LoadBalancers[0].LoadBalancerArn" --output text)
$ALB_DNS = (aws elbv2 describe-load-balancers --names weconnect-alb --query "LoadBalancers[0].DNSName" --output text)
$TG_ARN  = (aws elbv2 describe-target-groups --names weconnect-tg --query "TargetGroups[0].TargetGroupArn" --output text)
```

(`$DB_PASS` cannot be re-read from the console; it is stored in the `weconnect/db` secret — `aws secretsmanager get-secret-value --secret-id weconnect/db --query SecretString --output text`.)

## Appendix B — Quick reference: what each service does for WeConnect

| Service | Role in the app | Test setting |
|---|---|---|
| ECR | Stores your Docker image | Mutable tags, scan on push |
| VPC | Private network for everything | 2 AZs, no NAT |
| ALB | Public entry point, spreads traffic, supports WebSockets | HTTP:80, sticky sessions |
| ECS Fargate | Runs the Node container without managing servers | 2 tasks, 0.5 vCPU / 1 GB |
| Application Auto Scaling | Adds/removes tasks by CPU (the "ASG" for Fargate) | min 2 / max 4 |
| RDS MariaDB | Users, pools, relational data | db.t3.micro, single AZ, encrypted at rest |
| ElastiCache Redis | Shared state across tasks (Socket.IO, rate limit) | 1 node, no TLS |
| DynamoDB | Chat message history | On-demand, PK/SK strings |
| Secrets Manager | DB password, JWT secret | 2 secrets |
| IAM | Execution role (ECS plumbing) + task role (DynamoDB access) | Scoped to this table |
| CloudWatch Logs | Container logs | `/ecs/weconnect`, 7 days |