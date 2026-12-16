# WeConnect System Design and AWS Migration Plan

**Reviewed:** 2026-12-16  
**Codebase:** WeConnect Node.js / Express / Socket.IO application  
**Status:** Local development setup exists. The AWS target described below is a plan; it is not fully implemented or production-ready yet.

This document describes the current repository behavior, how its services work together locally, and the changes and AWS infrastructure required to operate it reliably on AWS. It is intended as an architecture guide and migration checklist, not as a claim that every recommended control is already present.

The current security findings and dated mitigation log are tracked separately in [SECURITY_RISKS.md](SECURITY_RISKS.md).

## 1. System summary

WeConnect has a browser front end served by Express and a Node.js backend that handles HTTP APIs and Socket.IO connections.

| Data or function | Current local service | Planned AWS service |
|---|---|---|
| User accounts, pools, pool membership | MariaDB container | Amazon RDS for MariaDB (or MySQL if that engine is selected) |
| Chat message history | DynamoDB Local | Amazon DynamoDB |
| Realtime broadcast between app processes | Redis container with Socket.IO Redis adapter | Amazon ElastiCache for Valkey or Redis OSS |
| Web/API application | Docker container | ECS service using Fargate tasks |
| Public HTTPS entry point | Local port 3000 | Application Load Balancer (ALB), DNS, ACM certificate |
| Secrets and credentials | Local environment / Compose configuration | AWS Secrets Manager and ECS task configuration |
| Logs and health | Docker logs; no app health endpoint yet | CloudWatch Logs/metrics, ECS and ALB health checks |

Redis is a transient Socket.IO message relay. It does not store chat history. DynamoDB is the durable chat-message store. MariaDB/RDS is the durable store for users and pool-related data.

## 2. Architecture diagrams

### Current local Docker Compose setup

```mermaid
flowchart LR
    B[Browser]
    A[WeConnect app\nExpress + Socket.IO\nport 3000]
    M[(MariaDB\nusers, pools, pool_members\nlegacy messages table)]
    D[(DynamoDB Local\nWeConnectMessages)]
    R[(Redis\nSocket.IO Pub/Sub)]

    B <-->|HTTP APIs + Socket.IO| A
    A <-->|mysql2 connection pool| M
    A -->|PutItem / Query| D
    A <-->|Socket.IO Redis adapter\npublish + subscribe| R
```

Compose also mounts local persistent storage for MariaDB and DynamoDB Local. Redis currently has no persistent volume because it is being used for transient Pub/Sub rather than application data.

### AWS target architecture

```mermaid
flowchart TB
    U[Browser]
    DNS[DNS + ACM HTTPS certificate]
    ALB[Application Load Balancer\nHTTPS listener + health checks]
    subgraph VPC[Private application VPC]
      subgraph APP[ECS service in private subnets]
        T1[Fargate task A\nExpress + Socket.IO]
        T2[Fargate task B\nExpress + Socket.IO]
      end
      R[(ElastiCache\nValkey / Redis OSS\nTLS + private access)]
      SQL[(RDS\nusers, pools, memberships\nMulti-AZ/backups)]
      VPCE[DynamoDB Gateway VPC Endpoint]
      SECRETS[Secrets Manager]
    end
    DDB[(Amazon DynamoDB\nWeConnectMessages)]
    ECR[Amazon ECR]
    CW[CloudWatch Logs / Alarms]

    U -->|HTTPS + WebSocket| DNS --> ALB
    ALB --> T1
    ALB --> T2
    T1 --> SQL
    T2 --> SQL
    T1 --> R
    T2 --> R
    T1 --> VPCE --> DDB
    T2 --> VPCE
    SECRETS -. inject at task start .-> T1
    SECRETS -. inject at task start .-> T2
    ECR -. image pull .-> T1
    ECR -. image pull .-> T2
    T1 -. application logs .-> CW
    T2 -. application logs .-> CW
```

The ALB is the only public application entry point. ECS tasks, RDS, and ElastiCache should not have public inbound access. The ECS service scales the number of Fargate tasks. An EC2 Auto Scaling Group is not needed for Fargate; ASGs are used when ECS task capacity is provided by EC2 instances. ECS supports service autoscaling for Fargate tasks. [ECS cluster capacity providers](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/clusters.html) · [ECS service autoscaling](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service-auto-scaling.html)

## 3. Current request and data flows

### 3.1 Registration, login, and token-based sessions

1. The browser submits `username`, `email`, and `password` to `POST /auth/register` or `POST /auth/login` in `src/routes/authRoutes.js`.
2. `src/controllers/authController.js` validates registration fields. Registration hashes the account password with bcrypt (cost factor 10), then `src/services/authService.js` inserts the user into MariaDB.
3. Login looks up a user by username and compares the submitted password with the stored bcrypt hash.
4. On successful registration or login, the controller signs a JWT containing the user ID, username, and role. Registration returns a token too, so a new user is sent directly to the pools page.
5. The browser stores the JWT in `localStorage`. HTTP API calls send it as `Authorization: Bearer <token>`. Socket.IO sends it in the connection handshake as `auth.token`.
6. HTTP auth middleware and Socket.IO middleware verify the JWT signature and attach its decoded claims to the request/socket. Admin middleware checks the role claim.

**There is no server-side login session table or Redis session.** The current “session” is a stateless bearer token held in browser local storage. Logout clears browser storage; it does not revoke a token already issued. `jwt.sign()` does not specify an expiry today, so these tokens do not expire by time. The secret has a hard-coded fallback in multiple files. The JWT role is a snapshot, so role changes are not reflected in an already-issued token.

Production changes: move JWT setup to one validated configuration module; fail startup if the secret is missing; use a strong secret from Secrets Manager; set a short token lifetime; decide on a refresh/revocation strategy; and consider secure, HttpOnly, SameSite cookies instead of localStorage to reduce token theft through browser script injection. If localStorage is retained, XSS prevention is especially important.

### 3.2 Pool creation, lookup, and joining

* `GET /pools` reads pool name, code, creator ID, and creator username from MariaDB. The pools page renders the cards and count.
* `GET /pools/created/count` returns the authenticated user's current count and the limit (5); the create modal shows `count/5` and blocks creation at the limit.
* `POST /pools/create` inserts the pool name, password, creator ID, and a generated five-character code. `src/services/poolService.js` locks the owner row, checks the count, and inserts inside one transaction so parallel requests cannot exceed five. It still retries duplicate-code conflicts; the database unique key remains the final uniqueness guard.
* `POST /pools/join` looks up the pool, compares the submitted password with the stored pool password, and adds a row to `pool_members`.
* Pool codes are identifiers for search, not authentication credentials; the pool password is intended to protect entry.

**Current security limitation:** pool passwords are stored and compared as plain text. They should be bcrypt/Argon2 hashes, verified with a password-hash comparison, with an explicit migration plan for existing pools.

### 3.3 Chat history and live message delivery

1. On the chat page, `public/js/chat.js` opens/reuses a Socket.IO connection authenticated with the JWT and emits `join_pool` with the pool ID.
2. The server joins that socket to the `pool_<poolId>` Socket.IO room.
3. On `send_message`, `src/app.js` obtains the sender identity from the verified JWT, not from the browser payload.
4. `src/services/messageService.js` creates a DynamoDB item with:
   * `PK = POOL#<poolId>`
   * `SK = MSG#<ISO timestamp>#<UUID>`
   * message text, sender ID, username, and `createdAt`
5. The server awaits the DynamoDB `PutItem`. Only after it succeeds does the server emit `receive_message` to the pool room, including the persisted timestamp.
6. Every browser connected to that room renders the event immediately. The sender also receives the room broadcast. Existing history is fetched through `GET /messages/:poolId`, which queries DynamoDB in sort-key order.

The DynamoDB setup script creates a table with a string partition key (`PK`) and string sort key (`SK`) using on-demand billing. The application reads the table name from `DYNAMODB_MESSAGES_TABLE`. History requests now query at most 50 DynamoDB items in descending order, return those messages in chronological display order, and include an opaque continuation cursor. The chat initially loads the newest 50; scrolling to the top loads the next older page and prepends it while preserving the scroll position.

The Socket.IO and REST message-send paths now share a limit of five messages per user in a rolling five-second window. When Redis is configured, an atomic Redis sorted-set script enforces the limit across app tasks; without Redis in local development, an in-memory per-process fallback is used. If configured Redis is unavailable, the send fails closed rather than silently bypassing the shared limit. Socket.IO acknowledgments report rate-limit and storage failures, and the chat only clears the input after a successful acknowledgment. The chat also re-joins its room on every Socket.IO reconnect and de-duplicates messages that arrive both in history and through the live event.

Remaining reliability work includes fetching messages missed during a disconnect, a product-specific message size cap, pool-membership authorization, and testing the new rate-limit and pagination paths with local DynamoDB/Redis and more than 50 messages. Paging limits each request's DynamoDB read work; a user who intentionally pages through all history will still read all those pages.

### 3.4 Redis and cross-task Socket.IO broadcasts

At startup, `configureSocketAdapter()` in `src/app.js` reads `REDIS_URL` (or `REDIS_HOST`/`REDIS_PORT`), creates a Redis publisher, a duplicate subscriber client, and a dedicated rate-limit client, connects them, and installs `@socket.io/redis-adapter` on the Socket.IO server.

When one task broadcasts to a room, the adapter sends to local sockets and publishes the event through Redis Pub/Sub. Other app tasks receive that event and deliver it to their own sockets in the same room. This is how a user connected to task A can receive a message sent by a user connected to task B. Socket.IO’s Redis adapter does not store chat messages as Redis keys; Pub/Sub events are transient. If Redis disconnects, broadcasts can reach sockets on the local task but are no longer relayed across tasks. DynamoDB remains the durable history. [Socket.IO Redis adapter](https://socket.io/docs/v4/redis-adapter/)

The app also calls `io.fetchSockets()` to enumerate sockets and emits an online count. It deduplicates by user ID, so multiple sockets for one user count once. This is a live connection count, not a persisted user status. A deploy, reconnect, or network interruption can make the count briefly change.

**Load balancer detail:** the current Socket.IO client uses the default transports, which include HTTP long-polling and WebSocket upgrade. When multiple Socket.IO servers are behind an ALB, configure ALB target stickiness for polling requests. The Redis adapter shares broadcasts but does not itself provide session affinity. Alternatively, force WebSocket-only transport, but that removes long-polling fallback and needs client/network testing. [Socket.IO multiple nodes](https://socket.io/docs/v3/using-multiple-nodes) · [ALB WebSocket behavior](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/edit-target-group-attributes.html)

### 3.5 Admin paths

The admin page authenticates with the same JWT and reads the role from the token. RDS table inspection and the manual SQL endpoint are implemented in `src/controllers/adminController.js`. DynamoDB table listing/scanning is implemented in `src/controllers/adminDynamoController.js`.

The manual SQL endpoint executes arbitrary SQL as the application’s database user. This is a high-impact production risk. Disable it in production or replace it with tightly scoped operations / a separately protected administrative tool. The DynamoDB admin endpoint can list tables and scan an arbitrary selected table; restrict its table allowlist and result size, and limit the IAM permissions accordingly.

## 4. Local run model and commands

### Services Compose starts

`docker-compose.yml` defines:

* `app`: Node app on host port 3000, with source bind-mounted for development.
* `db`: MariaDB 10.6 on host port 3306, with named volume `db_data`; `db/db.sql` is mounted as an initialization script.
* `redis`: Redis 7 on host port 6379.
* `dynamodb-local`: DynamoDB Local on host port 8000, with data in `dynamodb-local-data`.

Compose `depends_on` starts containers in order but does not currently wait for database/cache health. The app waits for Redis before it calls `server.listen()`, but MariaDB and DynamoDB are not readiness-checked before startup. Add container health checks and application retry/readiness behavior before depending on this pattern in deployment.

### Start and inspect local services (PowerShell)

```powershell
docker compose up --build -d
docker compose ps
docker compose logs -f app
```

Initialize the local messages table if it does not already exist:

```powershell
docker compose exec app npm run dynamodb:setup
```

The script uses the container’s `DYNAMODB_ENDPOINT` (`http://dynamodb-local:8000`) and intentionally refuses to create a table on a non-local endpoint.

Optional one-time legacy message import to **DynamoDB Local only**:

```powershell
docker compose exec app npm run dynamodb:import-mysql-messages
```

That script also refuses a non-local DynamoDB endpoint. It copies legacy MariaDB `messages` rows into the local DynamoDB table and leaves MariaDB rows intact. It is not the production migration tool for AWS.

Local diagnostics:

```powershell
docker compose exec redis redis-cli PING
docker compose exec db mariadb -uroot -p WECONDB
aws dynamodb list-tables --endpoint-url http://localhost:8000 --region us-east-1
aws dynamodb query --table-name WeConnectMessages --key-condition-expression "PK = :pk" --expression-attribute-values '{":pk":{"S":"POOL#38"}}' --endpoint-url http://localhost:8000 --region us-east-1
```

For `mariadb -p`, enter the local root password at the prompt; do not put passwords in command history. The DynamoDB query uses JSON with quoted property names. In PowerShell, keep the JSON argument in single quotes as shown.

To run Node directly on Windows, stop the Compose app first so it releases port 3000:

```powershell
docker compose stop app
npm.cmd run dev
```

For the host process, the `.env` database/cache endpoints must use host addresses such as `127.0.0.1`; the Compose app uses service names such as `db` and `redis`. Do not run the host app and the Compose app on port 3000 simultaneously.

`docker compose down` stops containers and preserves the named MariaDB volume. **`docker compose down -v` deletes the named volume and its database data**; use it only when intentionally resetting local data. DynamoDB Local data is in the repository’s bind-mounted `dynamodb-local-data` folder.

## 5. AWS target configuration

### ECS/Fargate and networking

* Build an immutable image and push it to ECR. Deploy it as an ECS Fargate service across at least two Availability Zones.
* Put tasks in private subnets; use an ALB in public subnets. Terminate HTTPS at the ALB with ACM.
* Restrict security groups: public HTTPS to ALB; ALB security group to task port 3000; task security group to RDS port 3306 and ElastiCache port 6379. Do not expose RDS/Redis publicly.
* Add `/healthz` (and optionally a deeper readiness check), configure ALB and ECS health checks, CloudWatch logs, alarms, and ECS health-check grace period.
* Handle `SIGTERM`: stop accepting new requests, let HTTP/socket connections drain, close the MySQL pool and Redis clients, then exit. Socket.IO clients need to reconnect, rejoin their pool room, and reload messages after a task is replaced.
* Configure ECS Service Auto Scaling (minimum/maximum tasks and CPU/memory or request-based targets). This replaces an EC2 Auto Scaling Group for Fargate tasks.

### RDS

Set `DB_HOST` to the RDS endpoint, `DB_PORT`, `DB_NAME`, and credentials from Secrets Manager. Use a least-privilege runtime SQL account rather than the local root account. Enable backups, encryption, Multi-AZ as appropriate, and private subnet/security-group access. Configure `mysql2` TLS with RDS CA verification; do not use an unverified TLS mode. RDS documents TLS and server certificate identity validation for MariaDB/MySQL connections. [RDS TLS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html)

Size the MySQL connection pool together with the maximum ECS task count. For example, if each task can open 10 connections and autoscaling allows 8 tasks, the app alone could consume up to 80 RDS connections. Account for admin/migration clients and RDS limits before setting these values.

### DynamoDB

Set `AWS_REGION` and `DYNAMODB_MESSAGES_TABLE`; leave `DYNAMODB_ENDPOINT` unset in AWS. `src/config/dynamoDb.js` then lets AWS SDK credential resolution use the ECS task role. Do not put AWS access keys in the task environment. Give the task role only the required actions on the messages table (currently at least `PutItem` and `Query`; pool deletion cleanup will require batch-delete permissions). Admin table listing/scanning should be disabled or separately restricted.

Provision the table through Terraform/CloudFormation with the `PK`/`SK` schema, encryption, on-demand or carefully planned capacity, point-in-time recovery, alarms, and tags. A DynamoDB Gateway VPC Endpoint can keep DynamoDB traffic on AWS private networking. The current `scripts/createMessagesTable.js` is local-only and cannot provision the real AWS table by design.

### ElastiCache

Set `NODE_ENV=production` and `REDIS_URL` to the private endpoint. Production startup now fails if `REDIS_URL` is missing, preventing silent fallback to per-task in-memory broadcasts/rate limiting. Enable TLS in transit and authentication/ACLs; a TLS URL is typically `rediss://...`, subject to the cache endpoint/auth configuration. Ensure the cache security group accepts connections only from app tasks. ElastiCache documents that the client must support and enable TLS when transit encryption is enabled. [ElastiCache in-transit encryption](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/in-transit-encryption.html)

The current app uses ordinary `createClient()` publisher/subscriber clients. Select an ElastiCache topology compatible with this client, or implement and test a cluster-aware Redis client/Socket.IO sharded adapter before choosing a cluster-mode/serverless endpoint.

### IAM, secrets, and logs

Use separate roles:

* **Task execution role:** ECR image pulls, CloudWatch log delivery, and access for ECS to inject configured Secrets Manager values.
* **Task role:** application calls to DynamoDB (and only other AWS APIs the application truly needs).

The AWS SDK should use the task role’s temporary credentials. ECS distinguishes the task role used by app code from the execution role used by the ECS/Fargate agent. [ECS IAM role guidance](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/security-iam-roles.html)

Create a deployment environment file such as `deploy/ecs/task-definition.template.json` with non-secret settings and Secrets Manager references. Do not commit rendered secrets. Configure log groups/retention, alarms for task restarts, unhealthy targets, DynamoDB throttling/errors, RDS connections/storage, Redis connections/memory, and ALB 5xx/latency.

## 6. Files to change or add for migration

| File/path | Planned work |
|---|---|
| `Dockerfile` | Upgrade from Node 18 (EOL) to a supported, tested LTS image; pin a patch/tag or digest; use a non-root runtime user; keep production image lean. Current Node release table marks Node 18 EOL and Node 24/26 as LTS. [Node.js releases](https://nodejs.org/en/about/previous-releases) |
| `.dockerignore` | Add `.env`, `.aws`, local SQL dumps/backups, Terraform state/secret variable files, and other local-only files. `.env` is in `.gitignore` but not currently excluded from the Docker build context; `dynamodb-local-data` is already excluded. |
| `src/config/env.js` (new) | Validate required settings once at startup; require production secrets; document defaults only for local development. |
| `src/config/db.js` | TLS with CA verification; explicit pool size/timeouts; safe connection diagnostics; clean shutdown. |
| `src/config/dynamoDb.js` | Keep local endpoint/local credentials conditional; production uses task role; consider removing fallback table name in production. |
| `src/config/redis.js` (new) | Centralize Redis URL/TLS/auth/client mode, client lifecycle, reconnect/error behavior. Replace setup embedded in `src/app.js`. |
| `src/app.js` | Restrict CORS; health/readiness endpoints; Redis reconnect policy; signal handling; Socket.IO room authorization and reconnect-safe handling; production logging. |
| `src/controllers/authController.js`, auth middleware files | Remove fallback JWT secret; require expiry; unify configuration; rate-limit login/register; consistent errors. |
| `public/js/auth.js`, `public/js/chat.js`, `public/js/pools.js` | Safer token storage policy; safe DOM rendering with `textContent`; socket reconnect/rejoin/reload; display send failures. |
| `src/controllers/poolController.js`, `src/services/poolService.js` | Hash pool passwords; enforce membership on protected reads/writes; add DynamoDB cleanup when deleting a pool; use transactions/compensation where multiple stores are involved. |
| `src/services/messageService.js`, message controller | Paginated history; message validation/size limit; idempotency/acknowledgment; DynamoDB deletion by pool. |
| `src/controllers/adminController.js`, `adminDynamoController.js` | Disable or strongly constrain arbitrary SQL; table allowlist and bounded/paginated DynamoDB reads. |
| `db/migrations/` (new) | Versioned, repeatable schema migrations that do not drop tables or import local fixture data. |
| `scripts/migrateMysqlMessagesToAwsDynamo.js` (new) | Controlled, resumable, idempotent migration utility for actual AWS, with explicit account/region/table confirmation and verification. Existing import script intentionally only permits DynamoDB Local. |
| `infra/terraform/` or `infra/cloudformation/` (new) | VPC/subnets/routes/security groups, ALB/ACM, ECS cluster/service/task roles, ECR, RDS, ElastiCache, DynamoDB/VPC endpoint, Secrets Manager, CloudWatch, and autoscaling. |
| `.env.example` (new) | Safe names and local example values only; never real credentials. Document `DYNAMODB_ENDPOINT` as local-only. |
| `docs/runbook.md` (optional) | Operator procedures for deploy, rollback, backup restore, incident response, and key rotation. |

## 7. Migration sequence

1. **Secure and baseline the repository.** Remove secrets/default secrets, exclude `.env` and database dumps from images, upgrade Node, resolve the security findings below, and capture a clean schema-only definition.
2. **Build AWS infrastructure as code.** Create networking, security groups, IAM roles, ECR, DynamoDB table, RDS, ElastiCache, ALB, ECS service, secrets, logging, backups, and alarms. Review the plan before applying it.
3. **Prepare data migrations.** Back up the local MariaDB volume and DynamoDB Local data. Do not run `db/db.sql` directly against production: it is a database dump with `DROP TABLE` statements and sample data. Create schema migrations and explicitly choose which real user/pool data to retain.
4. **Clean and migrate identity/pool data.** The current dump includes sample accounts and at least one legacy account with a plain-text password. Exclude fixtures, reset/rehash passwords that are not bcrypt hashes, and hash pool passwords before migration. Validate username/email uniqueness and foreign keys.
5. **Create the real DynamoDB table using IaC.** Do not use the local-only table setup script against AWS. Decide whether legacy chat history should be migrated. If yes, write a separate AWS migration job because the existing importer blocks non-local endpoints. Make it resumable and verify counts and sample records.
6. **Fix cross-store pool deletion.** The current pool delete controller deletes rows from the old MariaDB `messages` table. Messages now live in DynamoDB, so this currently leaves DynamoDB messages behind. Implement safe DynamoDB cleanup (or an asynchronous deletion workflow) before relying on pool deletion in AWS.
7. **Build and deploy one Fargate task in a staging environment.** Configure Secrets Manager, task/execution roles, private networking, TLS DB/cache connections, health checks, ALB, and CloudWatch. Test registration, login, pool access, chat history, live chat, admin restrictions, and restarts.
8. **Test with at least two tasks.** Verify ALB sticky polling behavior, room broadcasts across tasks via Redis, online counts, task replacement, Redis interruption, DynamoDB throttling/failures, and socket reconnect/rejoin behavior.
9. **Cut over deliberately.** Freeze writes during final export/import if migrating live data, verify the final delta, point DNS to the ALB, monitor error rates and database metrics, and keep a rollback path and backups until the new environment is accepted.

Do not run data migrations automatically every time an ECS task starts. Run them as a reviewed one-off task or CI/CD stage with a dedicated role and backup/rollback plan.

## 8. Security risks to resolve before public production traffic

### Critical/high priority

1. **Socket room authorization is missing.** `join_pool` accepts any pool ID and joins the room without checking `pool_members` or the pool password. An authenticated user can bypass the UI and join another pool’s live room. `send_message` also trusts the supplied pool ID and does not verify membership. Validate membership/authorization server-side on socket join and every send.
2. **HTTP chat authorization is incomplete.** `GET /messages/:poolId` and `POST /messages/send` verify that the user has a valid JWT but do not verify membership in that pool. Add membership authorization.
3. **Pool passwords are plain text.** Hash them and migrate/reset existing values. Do not include test pool passwords in production fixtures.
4. **JWT secret has a hard-coded fallback and tokens have no expiry.** Require a high-entropy secret from Secrets Manager, add expiry, centralize verification, and define revocation/refresh behavior.
5. **Stored chat content is inserted into HTML.** `public/js/chat.js` interpolates usernames and message content into `innerHTML`. A crafted message can execute script in other users’ browsers. Build message elements with DOM APIs and set user/message content through `textContent`; consider a restrictive Content Security Policy.
6. **Admin SQL runs arbitrary statements.** It executes as the application DB account. Disable it in production or isolate it behind a dedicated, highly restricted administrative workflow. Do not use an RDS master/root account for the app.
7. **Local dump contains test records and dangerous SQL.** `db/db.sql` is a dump containing `DROP TABLE IF EXISTS` and sample data, including a legacy plain-text password. Keep it out of production migrations and Docker images; sanitize test fixtures and rotate credentials if any were committed or shared.

### Important hardening

* CORS is currently `origin: "*"`; restrict it to the production origin(s).
* Login distinguishes “user not found” from “invalid password,” which enables username enumeration. Use a generic error and rate-limit login/registration.
* Add server-side message length/type validation, request body limits, rate limits, Helmet/security headers, and structured logging that never records tokens/passwords/message contents unintentionally.
* `src/controllers/adminDynamoController.js` scans all pages of whichever table is requested. Restrict allowed tables, use pagination/limits, and keep runtime IAM permissions narrow.
* Protect secrets in both Git and Docker. `.env` is currently ignored by Git but missing from `.dockerignore`; because the Dockerfile runs `COPY . .`, local environment files could be put in an image build context unless excluded. The local SQL dump is also not excluded from the image build context.
* `docker-compose.yml` contains hard-coded development database/JWT values, and the source has a hard-coded JWT fallback. Keep these out of AWS configuration and rotate any credential that has been committed to a shared repository.
* Use HTTPS, RDS certificate validation, ElastiCache TLS/auth, KMS encryption, private subnets, least-privilege security groups, and least-privilege IAM.

## 9. Scaling and reliability expectations

* **Fargate task scaling:** ECS changes desired task count. RDS and ElastiCache connection limits must be sized for the maximum task count and each task’s connection pools.
* **Socket.IO scaling:** ALB routes incoming connections; Redis relays room broadcasts across tasks; room membership remains in each task’s live socket state. Sticky polling and reconnect/rejoin logic are needed for reliable multi-task operation.
* **Message durability:** DynamoDB write happens before live broadcast. Socket.IO now acknowledges success/failure and clients retain unsent text on failure. If a client misses a transient Pub/Sub event during disconnect, it should reload history from DynamoDB after reconnect.
* **DynamoDB cost/performance:** message history uses Query with a fixed page size of 50 and a cursor. Each request is bounded, but a user who pages through all history will still cause reads for all viewed pages. Monitor consumed capacity/throttling.
* **Message spam:** the source now applies five messages per user per five-second rolling window through Redis in multi-task deployments. Redis must be configured in AWS; the local in-memory fallback is not distributed.
* **Pool deletion consistency:** RDS and DynamoDB do not share a transaction. Use an explicit deletion workflow (mark pool deleting, clean DynamoDB in batches, then delete/mark complete) or a retryable background job. A direct synchronous multi-store delete can partially fail.
* **Task restarts/deployments:** use ALB deregistration/draining and graceful `SIGTERM` handling; clients should reconnect and recover their room/history. ECS health checks and replacement behavior are documented by AWS. [ECS health checks](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/healthcheck.html)
* **Backups:** enable RDS automated backups/snapshots and DynamoDB point-in-time recovery. Redis is not a message archive; losing Redis should not lose durable chat history.
* **Observability:** log request IDs, task identifiers, and error categories; monitor ALB target health/5xx, ECS restarts/CPU/memory, RDS connections/storage/latency, DynamoDB throttles/errors, and Redis connection/memory/latency. Add alarms and a documented rollback procedure.

No architecture can promise “no errors.” These controls reduce failure likelihood and, just as importantly, make failures visible and recoverable.

## 10. Environment variable inventory

Provide these via ECS task definition and Secrets Manager. This is a name list, not a place to store actual secret values.

| Variable | Purpose | Local/cloud notes |
|---|---|---|
| `NODE_ENV` | Runtime mode | `development` locally; `production` in ECS |
| `PORT` | HTTP/Socket.IO listen port | 3000 in current container |
| `JWT_SECRET` | JWT signing/verifying secret | Required secret; remove hard-coded fallback |
| `DB_HOST`, `DB_PORT`, `DB_NAME` | MariaDB/RDS address/schema | Compose service name locally; RDS private endpoint in AWS |
| `DB_USER`, `DB_PASSWORD` | MariaDB/RDS credentials | Local-only for Compose; inject AWS values from Secrets Manager |
| `AWS_REGION` | AWS SDK region | Needed in AWS; local SDK uses it for DynamoDB Local signing too |
| `DYNAMODB_MESSAGES_TABLE` | Message table name | `WeConnectMessages` currently; provision outside app |
| `DYNAMODB_ENDPOINT` | DynamoDB endpoint override | Set only for DynamoDB Local; unset in AWS |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Local DynamoDB Local dummy credentials or local CLI profile use | Do not set static app credentials in ECS; use task role |
| `REDIS_URL` | Socket.IO adapter endpoint | `redis://redis:6379` locally; private TLS/auth endpoint in AWS |

Create `.env.example` with placeholder local values and comments, but never commit `.env` or production secrets.

## 11. Troubleshooting runbook

### Local Docker

| Symptom | Checks/actions |
|---|---|
| App not starting | `docker compose ps`; `docker compose logs -f app`; confirm Redis is healthy and environment variables point to Compose service names. The app exits if Redis adapter startup fails. |
| `EADDRINUSE` on port 3000 | Stop the Compose app before `npm.cmd run dev`; inspect the listener with `Get-NetTCPConnection -LocalPort 3000 -State Listen`. Do not terminate an unknown process without identifying it. |
| MariaDB connection refused | `docker compose logs db`; check DB service health/readiness and `DB_HOST=db` from inside the app container. Compose does not currently wait for MariaDB readiness. |
| DynamoDB table not found | `docker compose exec app npm run dynamodb:setup`; then `aws dynamodb list-tables --endpoint-url http://localhost:8000 --region us-east-1`. |
| Redis issue | `docker compose exec redis redis-cli PING`; app logs should show Redis pub/sub client errors or successful adapter connection. |
| Need a clean stop | `docker compose down` preserves the MariaDB named volume. Do not add `-v` unless intentionally deleting that data. |

### AWS CLI checks

Run these with an AWS CLI identity that is authorized for operational inspection; the application itself should use its ECS task role.

```powershell
aws sts get-caller-identity
aws ecs describe-services --cluster <cluster-name> --services <service-name> --region <region>
aws ecs list-tasks --cluster <cluster-name> --service-name <service-name> --region <region>
aws logs tail <log-group-name> --follow --region <region>
aws elbv2 describe-target-health --target-group-arn <target-group-arn> --region <region>
aws rds describe-db-instances --db-instance-identifier <db-instance-id> --region <region>
aws elasticache describe-replication-groups --region <region>
aws dynamodb describe-table --table-name WeConnectMessages --region <region>
```

For a failing ECS task, inspect the service events and stopped-task `stoppedReason`/container exit code; then compare the task definition’s environment/secrets references, task role, subnet routes, and security groups. For a target health failure, confirm the app listens on `0.0.0.0:3000`, the health path exists, the task security group allows port 3000 from the ALB security group, and the health-check grace period is long enough for startup. Do not print secret environment values into logs or tickets.

### Production incident order

1. Check ALB target health and recent ECS service events.
2. Check app logs around the request/task ID; confirm whether the failure is auth, SQL, DynamoDB, or Redis.
3. Check RDS connection count/availability, DynamoDB throttling, and Redis reachability from the task security group.
4. If Redis alone is unavailable, cross-task broadcasts may fail while local-task delivery continues; restore Redis and have clients reload history from DynamoDB.
5. If DynamoDB writes fail, message sending should be reported as failed and not broadcast as successful. Preserve logs/metrics and retry only with idempotency protection.
6. If deployment caused the issue, roll back the ECS task definition/image and keep data migrations backward-compatible. Restore from a backup only after identifying the affected store and recovery point.

## 12. Suggested implementation order

1. Fix socket/message authorization, pool password hashing, JWT secret/expiry, admin SQL policy, and secret-image exclusions. Chat message rendering now uses `textContent`; complete a broader output-encoding review.
2. Add `.env.example`, environment validation, health/readiness checks, graceful shutdown, and Redis/TLS configuration.
3. Verify the new 5-per-5-second message limiter and 50-message pagination locally; add a message size cap and DynamoDB cleanup for pool deletion.
4. Add schema/data migration tooling and a safe AWS-specific DynamoDB importer if legacy messages must move.
5. Add Terraform/CloudFormation and CI/CD for ECR/ECS, then test staging with two Fargate tasks.
6. Add monitoring, alarms, snapshots/PITR, rollback, and an operational runbook before production cutover.

The security register is maintained in [SECURITY_RISKS.md](SECURITY_RISKS.md); update it with a dated entry whenever security posture changes.

This order addresses security and data correctness before adding horizontal scale. It also gives the AWS deployment a defined health, rollback, and recovery path.
