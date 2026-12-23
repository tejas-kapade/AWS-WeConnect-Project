# Run the WeConnect task on ECS Fargate

This guide explains the values in [`weconnect-task-definition.json`](weconnect-task-definition.json), the AWS resources and permissions needed before registration, and the commands to register and launch it.

## 1. Prepare AWS resources

Create or identify these resources in one AWS Region and account:

- **ECR repository and image:** Build and push the application image, then use its full repository URI and an immutable tag (for example, a commit SHA). The image must include the app on port `3000`.
- **ECS cluster:** The cluster where the task or service will run.
- **IAM task execution role:** Trust `ecs-tasks.amazonaws.com`; attach `AmazonECSTaskExecutionRolePolicy` for image pulls and CloudWatch logs. Add a narrowly scoped `secretsmanager:GetSecretValue` permission for the three secrets below. If the secrets use a customer-managed KMS key, allow `kms:Decrypt` on that key too.
- **IAM task role:** Trust `ecs-tasks.amazonaws.com`. Grant the app only the DynamoDB actions it needs on the messages table (normally `dynamodb:PutItem`, `dynamodb:Query`, and `dynamodb:BatchWriteItem` if the app performs batch deletes). Grant no static AWS access keys; the AWS SDK uses this role automatically.
- **Secrets Manager secrets:** The task definition references JSON fields in Secrets Manager. Create three secrets whose JSON values have these keys:

  | Secret reference in task definition | JSON key | Example value shape |
  |---|---|---|
  | `<db-secret-name>` | `password` | RDS application user's password |
  | `<app-secret-name>` | `jwt_secret` | Random secret with at least 32 bytes |
  | `<cache-secret-name>` | `redis_url` | `rediss://:<auth-token>@<elasticache-primary-endpoint>:6379` |

  The secret ARN format in the file is `arn:aws:secretsmanager:<region>:<account-id>:secret:<secret-name>:<json-key>::`. Replace each placeholder with the ARN components for your secret. ElastiCache's auth/TLS settings must match the URL and cache configuration.
- **CloudWatch Logs log group:** Create `/ecs/weconnect` in the same Region as the task definition's `awslogs-region`. Set retention according to your operations policy.
- **Data services:** Create RDS MariaDB, ElastiCache Redis/Valkey, and the DynamoDB messages table separately. Use the RDS endpoint without a scheme for `DB_HOST`; `DB_NAME` must be the database/schema name. `DYNAMODB_MESSAGES_TABLE` must exactly match the table name and its key schema must match the app.
- **VPC networking:** Use private subnets for tasks and no public task IP for a service behind an ALB. Give the task security group outbound access to RDS TCP `3306`, the ElastiCache TLS port (commonly `6379`), and AWS APIs over HTTPS. RDS and cache security groups should allow inbound only from the task security group. The ALB security group should be the only source allowed to reach task TCP `3000`.

Private tasks also need a route to ECR, Secrets Manager, and CloudWatch Logs to start. Provide NAT egress or the relevant VPC endpoints; a DynamoDB gateway endpoint is needed for private-subnet DynamoDB traffic without NAT. Ensure DNS resolution and DNS hostnames are enabled in the VPC.

## 2. Replace task definition placeholders

Edit `weconnect-task-definition.json` before registering it:

| Field | Replace with |
|---|---|
| `executionRoleArn` | Full ARN of the execution role described above |
| `taskRoleArn` | Full ARN of the app task role described above |
| `image` | Full ECR image URI and tag |
| `DB_HOST` | RDS MariaDB endpoint hostname |
| `DB_USER` | Restricted application database username |
| `DB_NAME` | Database/schema name created in RDS |
| `SOCKET_ALLOWED_ORIGINS` | Comma-separated production browser origins, with scheme; no trailing slash |
| `DYNAMODB_MESSAGES_TABLE` | Existing messages table name |
| `AWS_REGION` | Region containing the DynamoDB table and app resources |
| `awslogs-region` | Region containing `/ecs/weconnect` |
| Each `secrets[].valueFrom` | Secret ARN using the JSON key shown above |

Keep `PORT` at `3000` to match the container port and ALB target. Keep `NODE_ENV=production`. Do not add `DYNAMODB_ENDPOINT`, `AWS_ACCESS_KEY_ID`, or `AWS_SECRET_ACCESS_KEY`: in AWS, omit the local DynamoDB endpoint and use the task role. `REDIS_URL` and `DB_PASSWORD` are injected at task startup from Secrets Manager.

The current application database config does not explicitly enable TLS for MariaDB connections. If RDS requires TLS, add certificate-validated TLS support to the application before production; the task definition alone cannot enable client-side DB TLS.

## 3. Configure AWS CLI and register

Install a current AWS CLI, configure a profile with permission to register task definitions and run ECS tasks, and verify the account and Region:

```powershell
aws sts get-caller-identity --profile <profile>
aws configure get region --profile <profile>
```

Set the profile and Region for the following commands. From the repository root in PowerShell:

```powershell
$env:AWS_PROFILE = "<profile>"
$env:AWS_REGION = "<region>"
aws ecs register-task-definition --cli-input-json file://aws/weconnect-task-definition.json
```

The command returns the registered family and revision, such as `weconnect:1`. Register again after editing the JSON to create a new revision.

## 4. Run once or create a service

For a one-off task, substitute an existing cluster and private subnet/security group IDs. `assignPublicIp` should normally be `DISABLED` when the task uses private subnets and a NAT gateway or endpoints:

```powershell
aws ecs run-task `
  --cluster <cluster-name-or-arn> `
  --task-definition weconnect:1 `
  --launch-type FARGATE `
  --network-configuration 'awsvpcConfiguration={subnets=[<private-subnet-a>,<private-subnet-b>],securityGroups=[<task-security-group>],assignPublicIp=DISABLED}' `
  --region $env:AWS_REGION
```

A one-off task exits when the app process stops and has no load balancer. For a continuously available web app, create an ECS **service** instead, attach it to an ALB target group of type `ip` on port `3000`, and set the service desired count. Example without the ALB attachment (add the target group/load balancer options for the actual ALB):

```powershell
aws ecs create-service `
  --cluster <cluster-name-or-arn> `
  --service-name weconnect `
  --task-definition weconnect:1 `
  --desired-count 2 `
  --launch-type FARGATE `
  --network-configuration 'awsvpcConfiguration={subnets=[<private-subnet-a>,<private-subnet-b>],securityGroups=[<task-security-group>],assignPublicIp=DISABLED}' `
  --region $env:AWS_REGION
```

With a service, configure the ALB listener and target group separately. Set the ALB health check to an endpoint the app actually serves; this repository does not currently expose a dedicated `/healthz` endpoint. Socket.IO and HTTP traffic both reach container port `3000`.

## 5. Check startup

```powershell
aws ecs describe-services --cluster <cluster-name-or-arn> --services weconnect --region $env:AWS_REGION
aws ecs list-tasks --cluster <cluster-name-or-arn> --service-name weconnect --region $env:AWS_REGION
aws logs tail /ecs/weconnect --since 15m --follow --region $env:AWS_REGION
```

If a task stops, inspect its stopped reason and container exit code with `aws ecs describe-tasks`. Common causes are an invalid image URI, missing secret permission/ARN key, absent log group, blocked subnet egress, or security groups that do not allow the task to reach RDS/ElastiCache.

## AWS references

- [Run a Linux Fargate task with the AWS CLI](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ECS_AWSCLI_Fargate.html)
- [Inject Secrets Manager values into ECS environment variables](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-secrets-manager.html)
- [ECS task execution and task roles](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ecs-iam-role-overview.html)
- [Fargate task networking](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-task-networking.html)
