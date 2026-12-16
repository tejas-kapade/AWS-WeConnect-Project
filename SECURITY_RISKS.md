# WeConnect Security Risk Register

**Last updated:** 2026-12-16  
**Review basis:** Source-code review of the current working tree. No penetration test or runtime/load test was run for this update.

This file tracks application security and availability risks and records the date of mitigations. Update it whenever a security-related change is made. “Clear” means a code mitigation is present in this repository; it does not mean the mitigation has been penetration-tested or proven in a production environment.

## Severity meanings

| Level | Meaning |
|---|---|
| **Clear** | A specific mitigation is implemented in source. Runtime verification may still be pending. |
| **Attention** | A real risk remains or the mitigation needs broader review; schedule a fix. |
| **Alert** | Fix before using real customer data or opening the service to public traffic. |
| **Critical** | Direct path to unauthorized access, data exposure, or destructive administrative actions; block production release until addressed. |

## Mitigations recorded

| Date | Risk addressed | Change in source | Status and remaining verification |
|---|---|---|---|
| 2026-12-16 | Message spam could create unbounded writes and broadcasts. | Added a 5-message-per-user sliding window over 5 seconds. Socket.IO and the REST send route use the same limiter. Redis uses an atomic sorted-set script so a shared Redis instance enforces the limit across app tasks; when Redis is not configured for local development, a per-process in-memory limiter is used. Rejections are acknowledged to the chat UI. Production startup now requires `REDIS_URL` so deployment cannot silently use the local-only limiter. | **Clear** for source implementation. Verify in local runtime, including concurrent tabs and the Redis-backed path, before production. The in-memory fallback is process-local and must not be relied on across multiple cloud tasks. |
| 2026-12-16 | Every chat page load queried and returned the entire pool history. | DynamoDB history now queries at most 50 items per request, newest first, and returns an opaque continuation cursor. The chat initially renders the newest 50 and requests older pages as the user scrolls to the top, preserving scroll position. | **Clear** for bounded per-request reads. Verify page boundaries, date dividers, and DynamoDB behavior with more than 50 records. A user who deliberately pages through all history still causes reads for all those pages. |
| 2026-12-16 | Chat message text could be interpreted as HTML when inserted into the chat DOM. | Chat message username and body are now rendered through DOM `textContent`, rather than interpolated into `innerHTML`. | **Attention**: this chat rendering path is mitigated. Review every other HTML rendering path and validate with a stored-XSS payload before treating application-wide XSS risk as closed. |

## Remaining risks

| Criticality | Risk | Current evidence / impact | Required mitigation |
|---|---|---|---|
| **Critical** | Pool-room and message authorization can be bypassed. | Socket `join_pool` joins the requested room without checking pool membership or password. Socket message sends and HTTP message history/send routes do not verify membership either. A logged-in user can access rooms/messages by guessing or obtaining a pool ID. | Authorize pool membership on every room join, message send, and history request. Do not trust the UI or the prior password form as authorization. Reject unauthorized joins and sends. |
| **Critical** | Admin SQL endpoint executes arbitrary SQL using the application database account. | `src/controllers/adminController.js` sends a submitted SQL string directly to MariaDB. An admin account compromise or application vulnerability can expose or destroy the database. | Disable the endpoint in production or replace it with narrow, audited operations. Never give the app a database master/root account. If retained, isolate it behind a separate privileged workflow with strong access controls and audit logging. |
| **Critical** | Hard-coded development credentials and sample data may leak into shared source or container images. | `docker-compose.yml` has literal database/JWT values. `db/db.sql` contains `DROP TABLE` statements and sample records, including a legacy plain-text account password and plain-text pool passwords. `.env` is in `.gitignore` but not `.dockerignore`; the Dockerfile copies the build context. | Rotate any value that was committed/shared. Keep local SQL dumps and `.env` out of Docker build contexts. Create schema-only migrations and sanitized fixtures; never load the dump into production. Inject cloud secrets through Secrets Manager/task configuration. |
| **Alert** | JWT signing secret has a hard-coded fallback and tokens do not expire. | The fallback is repeated in the app, auth controller, and middleware. `jwt.sign()` has no `expiresIn`; logout only clears browser storage and cannot revoke a token. | Use one validated config module, require a strong Secrets Manager value, set token expiry, and define refresh/revocation and key-rotation behavior. |
| **Alert** | Pool passwords are stored in plain text. | Pool creation inserts the raw password and pool join compares it directly. A database read exposes every pool password. | Hash new pool passwords with bcrypt/Argon2 and verify hashes. Migrate/reset existing pool passwords before production data is used. |
| **Alert** | Persisted message rendering elsewhere in the app may still allow HTML/script injection. | Chat bubbles now use `textContent`, but this source review has not audited every page, admin renderer, or future content display path. | Audit all user-controlled content sinks, keep using `textContent`, add a restrictive Content Security Policy, and perform stored-XSS verification. |
| **Alert** | JWT is stored in browser `localStorage`. | Any successful script injection in the origin can read the token; logout does not invalidate it at the server. | Prefer secure, HttpOnly, SameSite cookies with CSRF controls, or rigorously reduce XSS exposure and shorten token lifetime. |
| **Alert** | Socket.IO CORS allows every origin. | `src/app.js` configures `origin: "*"`. | Restrict to the production site origin(s) and configure credentials only if the chosen cookie/session design requires them. |
| **Alert** | Login and account creation have no rate limiter. | `/auth/login` and `/auth/register` can be called repeatedly; login responses also distinguish unknown user from wrong password. | Add per-IP/account throttling, generic login failures, abuse monitoring, and suitable account/password policy. The new chat-message limiter does not protect authentication endpoints. |
| **Attention** | DynamoDB admin endpoints can list tables and scan all items from a selected table. | `adminDynamoController` lists tables and scans every page without a result cap. This can expose unrelated data and consume capacity. | Disable in production or allowlist the messages table; paginate with a small limit; restrict task IAM actions and table resources. |
| **Attention** | Deleting a pool does not delete its DynamoDB messages. | `poolController.deletePool` deletes from the legacy MariaDB `messages` table, then removes the pool and memberships. Current chat data is in DynamoDB. | Add a retryable DynamoDB cleanup workflow before deleting pool metadata; account for partial failures across RDS and DynamoDB. |
| **Attention** | Message length and send endpoint request limits need review. | The new rate limiter restricts message count but does not define a product-specific maximum message size. | Set a server-side message length limit, body limits, and safe validation for both socket and REST sends. |

## Release gate

Do not mark this application production-ready until all **Critical** and **Alert** risks are closed or explicitly accepted by the system owner with compensating controls. Re-review this register after every security change and record the date, code change, status, and any verification still needed.
