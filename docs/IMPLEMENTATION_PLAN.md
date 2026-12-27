# Reliable Payment Processing Service — Implementation Plan

A practical, stage-by-stage plan for building a portfolio-grade payment service focused on correctness under failure.

---

## Tech Stack

- **Backend:** Node.js, Express, Mongoose (MongoDB Replica Set), `ioredis`, BullMQ, Razorpay Node SDK (test mode)
- **Validation, Auth & Logging:** Joi, `jsonwebtoken`, `bcryptjs`, Winston, `helmet`, `cors`, `dotenv`, `uuid`
- **Testing:** Jest, Supertest, `mongodb-memory-server` (`MongoMemoryReplSet`)
- **Frontend:** React (Vite), Axios, React Router

---

## Project Structure

```text
payment-service/
├── server/
│   ├── src/
│   │   ├── config/        # env.js, db.js, redis.js, provider.js
│   │   ├── models/        # User, Payment, Account, LedgerEntry, WebhookEvent, ReconciliationReport
│   │   ├── routes/        # auth, payment, webhook, ledger, job, reconciliation
│   │   ├── controllers/   # Thin request/response handlers
│   │   ├── services/      # Business logic (auth, payment, stateMachine, ledger, webhook, provider, reconciliation)
│   │   ├── middlewares/   # auth, authorize, idempotency, rawBody, validate, errorHandler
│   │   ├── jobs/          # queues.js, deadLetterQueue.js, workers/ (webhook, notification, reconciliation, webhookSweeper)
│   │   ├── utils/         # logger.js, AppError.js, crypto.js, constants.js
│   │   ├── app.js
│   │   └── server.js
│   ├── tests/             # setup.js + stage/failure test files
│   ├── .env / .env.example
│   └── package.json
├── client/
│   ├── src/               # api/, context/, components/, pages/, App.jsx, main.jsx
│   ├── .env / .env.example
│   └── package.json
├── docs/                  # IMPLEMENTATION_PLAN.md, architecture.md, payment-flow.md, failure-scenarios.md
├── .gitignore             # Ignores all .env files and node_modules
└── README.md
```

---

## Core Correctness Rules

Apply these rules consistently across all stages:

1. **Replica Set Transactions:** Every money movement (payment status change + ledger writes + webhook `processedAt` update) runs inside one `session.withTransaction()`.
2. **Integer Money:** Store all amounts in smallest currency units (paise/cents). Platform fee is `Math.round(amount * 0.02)`.
3. **Insert-First Idempotency:** Insert the `Payment` row first using compound unique index `{ userId, idempotencyKey }` before calling Razorpay. Handle `E11000` by returning `200` (saved response), `409` (in-flight, `savedResponse` is `null`), or `422` (request body hash mismatch).
4. **Atomic State Transitions:** Use a central transition map and `Payment.findOneAndUpdate({ _id, status: expectedFrom }, ...)` inside a shared `executeTransition()` function used by both API routes and webhook workers.
5. **Append-Only Double-Entry Ledger:** Never update or delete `LedgerEntry` rows. Verify `total debits === total credits` before commit, and derive balances via MongoDB aggregation.
6. **Raw Body Webhooks & Retries:** Verify Razorpay signatures against raw request bytes (`req.rawBody`). Deduplicate via unique `eventId`, BullMQ `jobId = eventId`, and `processedAt`. Throw on out-of-order events so BullMQ retries with backoff.
7. **User Scoping & Roles:** Scope payment/ledger queries by `req.user.id`. Restrict `/api/jobs/*` and `/api/reconciliation/*` to `admin` role.
8. **Test Setup:** Run tests against `MongoMemoryReplSet` and call `await Model.init()` before testing unique indexes.

---

## Stage Dependencies & Execution Rules

Execute stages **strictly in order**. Do not start a stage until its prerequisite stage and checkpoint are complete:

```text
Stage 1 (Foundation)
  └─▶ Stage 2 (Payment API & Idempotency)
        └─▶ Stage 3 (State Machine)
              └─▶ Stage 4 (Double-Entry Ledger)
                    └─▶ Stage 5 (Provider & Sync Webhooks)
                          └─▶ Stage 6 (BullMQ Jobs, Retries & DLQ)
                                └─▶ Stage 7 (Reconciliation)
                                      └─▶ Stage 8 (Failure Testing)
                                            └─▶ Stage 9 (Client, Docs & Demo)
```

---

## Stage 1: Foundation

- **Goal:**
  Set up the Express server, environment validation, MongoDB replica set connection, Redis/Razorpay configuration, JWT authentication with user roles, React client scaffold, and transaction test harness. (Prerequisites: None.)
- **Tasks:**
  - Initialize `server/package.json` with core dependencies (`express`, `mongoose`, `ioredis`, `bullmq`, `jsonwebtoken`, `bcryptjs`, `joi`, `winston`, `dotenv`, `cors`, `helmet`, `razorpay`, `uuid`) and test dependencies (`jest`, `supertest`, `mongodb-memory-server`).
  - Create `server/.env`, `server/.env.example`, and root `.gitignore` ignoring all `.env` files.
  - Create `src/config/env.js` (Joi validation for `PORT`, `MONGO_URI`, `JWT_SECRET`, `REDIS_URL`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`), `src/config/db.js` (replica set connect/disconnect), `src/config/redis.js` (`ioredis` client), and `src/config/provider.js` (Razorpay SDK init).
  - Create `src/utils/logger.js` (Winston), `src/utils/AppError.js`, `src/utils/constants.js`, `src/middlewares/errorHandler.js`, and `src/middlewares/validate.js`.
  - Create `src/models/User.js` (`email`, bcrypt-hashed `password`, `name`, `role`: `'user' | 'admin'`), `src/services/auth.service.js`, `src/controllers/auth.controller.js`, `src/routes/auth.routes.js` (`POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`), `src/middlewares/auth.middleware.js` (`protect`), and `src/middlewares/authorize.middleware.js` (`authorize(...roles)`).
  - Wire `src/app.js` (security headers, CORS, JSON parser preserving `req.rawBody`, `/health`, routes, error handler) and `src/server.js` (DB connect + graceful shutdown).
  - Scaffold `client/` with Vite + React, `.env` / `.env.example` (`VITE_API_BASE_URL`), `src/api/axios.js` (JWT header interceptor), `src/context/AuthContext.jsx`, and minimal Login, Register, and Dashboard pages.
  - Create `tests/setup.js` (`MongoMemoryReplSet` + `Model.init()`) and `tests/auth.test.js`.
- **Expected result:**
  Server starts cleanly, JWT register/login/role middleware work, React client builds, and MongoDB replica-set transactions commit and roll back properly.
- **Checkpoint:**
  Run `npm test` in `server/` (`tests/auth.test.js`) and `npm run build` in `client/`. Verify auth endpoints work and `session.withTransaction()` commits valid writes and rolls back aborted writes.

---

## Stage 2: Payment API with Idempotency

- **Goal:**
  Build user-scoped payment creation and retrieval endpoints protected by insert-first idempotency. (Prerequisites: Stage 1 complete.)
- **Tasks:**
  - Create `src/models/Payment.js` with `userId`, `idempotencyKey`, `requestHash` (SHA-256), `amount` (integer), `currency` (`INR | USD`), `status` (default `'created'`), `statusHistory`, `providerOrderId` (default `null`), `providerPaymentId`, `savedResponse` (default `null`), and `metadata`. Add compound unique index `{ userId: 1, idempotencyKey: 1 }`.
  - Create `src/utils/crypto.js` (body hashing helper) and `src/middlewares/idempotency.middleware.js` (require `Idempotency-Key` header, return `400` if missing).
  - Implement `createPayment(userId, idempotencyKey, body)` in `src/services/payment.service.js`: insert `Payment` first to claim the key; on `E11000`, fetch the existing record and return `422` if `requestHash` differs, `409` if `savedResponse` is `null` (in-flight), or `200` with `savedResponse` if complete. Otherwise save `savedResponse` and return `201`.
  - Add `getPayments(userId, pagination)` and `getPaymentById(userId, paymentId)` scoped to `req.user.id`.
  - Create `src/controllers/payment.controller.js` and `src/routes/payment.routes.js` (`POST /api/payments`, `GET /api/payments`, `GET /api/payments/:id`) and mount in `app.js`.
  - Write `tests/idempotency.test.js` (ensure `await Payment.init()` in test setup).
- **Expected result:**
  Users can create and query only their own payments; duplicate keys replay safely, in-flight duplicates return `409`, and mismatched payloads return `422`.
- **Checkpoint:**
  Run `tests/idempotency.test.js` sending 10 parallel identical `POST /api/payments` requests and assert exactly 1 payment is created; verify `409` for an in-flight request and `422` for a body mismatch.

---

## Stage 3: Payment State Machine

- **Goal:**
  Enforce valid payment lifecycle transitions using atomic conditional updates and a single shared transition function. (Prerequisites: Stage 2 complete.)
- **Tasks:**
  - Create `src/services/stateMachine.js` with transition map `{ created: ['authorized', 'failed'], authorized: ['captured', 'failed'], captured: ['refunded'], refunded: [], failed: [] }`, `canTransition(from, to)`, and `assertTransition(from, to)`.
  - Implement `executeTransition(paymentId, toStatus, session, options)` in `src/services/payment.service.js` as the single transition path for both API routes and webhook handlers. Inside `session.withTransaction()`, validate the transition and run `Payment.findOneAndUpdate({ _id: paymentId, status: expectedFrom }, { status: toStatus, $push: { statusHistory } }, { new: true, session })`, returning `null` if the status no longer matches.
  - Add `POST /api/payments/:id/capture` and `POST /api/payments/:id/refund` routes (owner-checked) and thin controller handlers calling `payment.service.js`.
  - Write `tests/stateMachine.test.js`.
- **Expected result:**
  Payments follow only allowed transitions, record every transition in `statusHistory`, and reject invalid or concurrent duplicate transitions cleanly.
- **Checkpoint:**
  Run `tests/stateMachine.test.js` verifying `created -> authorized -> captured -> refunded` succeeds, `created -> captured` is rejected, double refunds are rejected, concurrent captures allow only one winner, and `failed` cannot transition further.

---

## Stage 4: Double-Entry Ledger

- **Goal:**
  Record immutable double-entry ledger entries inside the same transaction as payment status changes and compute account balances via aggregation. (Prerequisites: Stage 3 complete.)
- **Tasks:**
  - Create `src/models/Account.js` (`type`: `'customer' | 'merchant' | 'platform_fee' | 'provider_clearing'`, `ownerId`, `currency`) and `src/models/LedgerEntry.js` (append-only: `accountId`, `direction`: `'debit' | 'credit'`, `amount` positive integer, `paymentId`, `transactionGroupId`, `description`).
  - Seed system accounts (`platform_fee`, `provider_clearing`) on startup/helper, and create user accounts (`customer`, `merchant`) on registration in `auth.service.js`.
  - Create `src/services/ledger.service.js` with `recordEntries(entries, session)` (enforce `sum(debits) === sum(credits)` before inserting in `session`), `getAccountBalance(accountId)` (aggregation `sum(credits) - sum(debits)`), and `getEntries(filters, pagination)`.
  - Extend `executeTransition()` in `payment.service.js` within the same `session.withTransaction()`:
    - On **capture**: compute `fee = Math.round(amount * 0.02)` and insert 5 balanced entries (debit `customer` `amount`, credit `provider_clearing` `amount`, debit `provider_clearing` `amount`, credit `merchant` `amount - fee`, credit `platform_fee` `fee`).
    - On **refund**: look up the original capture's `LedgerEntry` rows by `paymentId` and insert exact reversing entries (never recompute the fee).
  - Create `src/controllers/ledger.controller.js` and `src/routes/ledger.routes.js` (`GET /api/ledger/entries`, `GET /api/ledger/balance/:accountId`) behind `protect`.
  - Write `tests/ledger.test.js`.
- **Expected result:**
  Every capture and refund updates payment status and writes balanced ledger entries atomically; derived balances match all money movements.
- **Checkpoint:**
  Run `tests/ledger.test.js` verifying capture writes 5 entries with debits == credits, fee rounding works on edge values (e.g., `101 -> fee 2, merchant 99`), refund reverses exact original capture amounts, and balance aggregations are accurate.

---

## Stage 5: Provider Integration & Webhooks (Synchronous)

- **Goal:**
  Integrate Razorpay test-mode API calls into payment flows and add a signature-verified, deduplicated webhook endpoint processed synchronously for now. (Prerequisites: Stage 4 complete.)
- **Tasks:**
  - Create `src/services/provider.service.js` wrapping Razorpay SDK: `createOrder()`, `capturePayment()`, `refundPayment()`, `fetchPayment()`, and `fetchPayments()`.
  - Update `payment.service.js`: call `provider.service.createOrder()` after claiming the idempotency key in `createPayment()` and save `providerOrderId`; call `provider.service.capturePayment()` before the DB transaction in capture; call `provider.service.refundPayment()` before the DB transaction in refund.
  - Create `src/models/WebhookEvent.js` (`eventId` unique index, `eventType`, `payload`, `status`: `'pending' | 'processed' | 'failed'`, `processedAt`), `src/middlewares/rawBody.js`, `src/services/webhook.service.js`, `src/controllers/webhook.controller.js`, and `src/routes/webhook.routes.js` (`POST /api/webhooks/razorpay`).
  - In `webhook.service.js`: verify HMAC signature using `req.rawBody` and `RAZORPAY_WEBHOOK_SECRET`, insert `WebhookEvent` (return `200` on `E11000` duplicate), and synchronously run `executeTransition()` inside `session.withTransaction()` while setting `processedAt` and `status = 'processed'` in the same transaction. If `executeTransition()` returns `null` (out-of-order event), throw a retriable error (`500` in Stage 5).
  - Write `tests/webhook.test.js`.
- **Expected result:**
  Orders, captures, and refunds talk to Razorpay test mode; webhooks verify raw signatures, update payment + ledger + `processedAt` atomically, ignore duplicates, and reject out-of-order events for retry.
- **Checkpoint:**
  Run `tests/webhook.test.js` verifying invalid signatures return `400/401`, replaying the same `eventId` 5 times processes it once, and sending `payment.captured` before `payment.authorized` returns a retriable error and succeeds after `payment.authorized` is processed.

---

## Stage 6: Background Jobs & Retries (Async Migration)

- **Goal:**
  Move webhook processing into persistent BullMQ background workers with exponential backoff retries, dead-letter queue replay, and a stale-event sweeper. (Prerequisites: Stage 5 complete and Redis running.)
- **Tasks:**
  - Create `src/jobs/queues.js` defining BullMQ queues (`webhook-processing`, `notifications`, `dead-letter`, `reconciliation`) backed by `config/redis.js`.
  - Update `webhook.controller.js` / `webhook.service.js` so `POST /api/webhooks/razorpay` verifies signature, inserts `WebhookEvent`, enqueues a job with `jobId = eventId`, and returns `200` immediately.
  - Create `src/jobs/workers/webhookWorker.js` (5 attempts, exponential backoff `1s, 4s, 16s, 64s, 256s`): skip if `WebhookEvent.processedAt` is already set, execute Stage 5's `processEvent()`, throw on out-of-order or transient errors to trigger retries, and move exhausted jobs to `src/jobs/deadLetterQueue.js` (`status = 'failed'`).
  - Create `src/jobs/workers/notificationWorker.js` and `src/jobs/workers/webhookSweeper.js` (repeatable job that finds `WebhookEvent` rows with `status: 'pending'` older than 5 minutes and re-enqueues them with `jobId = eventId`).
  - Create `src/controllers/job.controller.js` and `src/routes/job.routes.js` (`GET /api/jobs/dead-letter`, `POST /api/jobs/replay/:jobId`) protected by `protect` and `authorize('admin')`.
  - Write Stage 6 tests for worker crash recovery, out-of-order retry, dead-letter movement/replay, and sweeper pickup.
- **Expected result:**
  Webhooks acknowledge immediately and process asynchronously; out-of-order events retry automatically, worker restarts do not duplicate effects, failed jobs reach the dead-letter queue for admin replay, and missed enqueues are recovered by the sweeper.
- **Checkpoint:**
  Run Stage 6 tests verifying: interrupting/restarting a worker completes the job exactly once, out-of-order events succeed on retry, max failures land in the dead-letter queue and succeed on replay, and the sweeper re-enqueues stale `pending` events.

---

## Stage 7: Reconciliation

- **Goal:**
  Detect and report discrepancies between Razorpay records, local `Payment` documents, and `LedgerEntry` totals. (Prerequisites: Stage 6 complete.)
- **Tasks:**
  - Create `src/models/ReconciliationReport.js` (`rangeStart`, `rangeEnd`, `totalChecked`, `mismatches`: `[{ paymentId, field, ours, theirs, type }]`, `status`: `'clean' | 'discrepancies_found'`).
  - Create `src/services/reconciliation.service.js` to fetch provider payments via `provider.service.fetchPayments()`, compare against local `Payment` records and `LedgerEntry` sums, and record missing payments, amount mismatches, status mismatches, and ledger imbalances.
  - Create `src/jobs/workers/reconciliationWorker.js` (scheduled/repeatable and on-demand BullMQ job).
  - Create `src/controllers/reconciliation.controller.js` and `src/routes/reconciliation.routes.js` (`POST /api/reconciliation/run`, `GET /api/reconciliation`, `GET /api/reconciliation/:id`) protected by `protect` and `authorize('admin')`.
  - Write `tests/reconciliation.test.js`.
- **Expected result:**
  Admins can trigger and view reconciliation reports, and any mismatch between Razorpay, local payments, and the ledger is flagged.
- **Checkpoint:**
  Run `tests/reconciliation.test.js`: verify matching records yield a `clean` report, then corrupt a local payment's amount or status in MongoDB and verify reconciliation saves a `discrepancies_found` report identifying the corrupted record.

---

## Stage 8: Failure Testing

- **Goal:**
  Validate system correctness and money safety under crashes, duplicate traffic, partial failures, and high concurrency. (Prerequisites: Stage 7 complete.)
- **Tasks:**
  - Create `tests/failure.test.js` covering:
    1. Duplicate idempotency key + identical body returns cached `200` response.
    2. 10 parallel identical `POST /api/payments` requests create exactly 1 payment.
    3. Concurrent duplicate while provider call is in-flight returns `409`.
    4. Forced DB error before commit rolls back payment/ledger writes cleanly.
    5. Refund provider call succeeds + DB commit fails is recovered via webhook and detected by reconciliation.
    6. Replaying duplicate webhook events processes each event once.
    7. Out-of-order `payment.captured` before `payment.authorized` retries via BullMQ and converges to `captured` with balanced ledger entries.
    8. Forced ledger imbalance rolls back both ledger entries and payment status transition.
    9. High-concurrency load test (50+ concurrent mixed creates, captures, refunds) preserves global `sum(debits) === sum(credits)` and valid states.
- **Expected result:**
  All automated unit, integration, concurrency, and failure-simulation tests pass cleanly.
- **Checkpoint:**
  Run the full `npm test` suite in `server/` and confirm all tests in `tests/` pass with zero failures or ledger imbalances.

---

## Stage 9: Client, README & Demo

- **Goal:**
  Finish the minimal React UI, system documentation, Postman collection, and fresh-clone verification. (Prerequisites: Stage 8 complete.)
- **Tasks:**
  - Build minimal pages in `client/src/pages/`: Login/Register, Create Payment (amount, currency, Razorpay test checkout), Payment List, Payment Detail (status history timeline, capture/refund buttons, ledger entries), Ledger/Balances view, and Admin Reconciliation & Dead-Letter Jobs view.
  - Write `docs/architecture.md`, `docs/payment-flow.md`, `docs/failure-scenarios.md` (including provider-succeeded/DB-failed recovery), and root `README.md` with architecture/flow diagrams, setup steps (MongoDB replica set, Redis, env vars), deployment notes, and failure-handling summary.
  - Export a Postman collection covering Auth, Payments, Webhooks, Ledger, Reconciliation, and Jobs endpoints.
  - Follow `README.md` from a clean setup to verify end-to-end execution.
- **Expected result:**
  A clean repository with working backend, background workers, minimal React UI, Postman collection, and accurate setup documentation.
- **Checkpoint:**
  Follow only `README.md` on a fresh setup: start MongoDB replica set, Redis, server, workers, and client; run `npm test` (all pass) and complete a create -> authorize/webhook -> capture -> refund -> ledger -> reconciliation flow in the UI.
