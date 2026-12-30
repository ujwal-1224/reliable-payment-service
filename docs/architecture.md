# Architecture Overview

## System Components

```mermaid
flowchart LR
    Client["React Client (Vite)"] -->|HTTP + JWT| API["Express API Server"]
    API -->|Insert-first Idempotency & Txns| Mongo[("MongoDB Replica Set")]
    API -->|Orders / Capture / Refund| Rzp["Razorpay Test Mode"]
    Rzp -->|Signed Webhooks| API
    API -->|Enqueue jobId=eventId| Redis[("Redis + BullMQ")]
    Redis --> Workers["Workers: Webhook / Notification / Reconciliation"]
    Sweeper["Webhook Sweeper"] -->|Re-enqueue stale pending| Redis
    Workers -->|session.withTransaction| Mongo
    Workers -->|fetchPayments| Rzp
```

## Layer Responsibilities

1. **Routes & Middlewares (`server/src/routes/`, `server/src/middlewares/`):**
   - `protect` verifies JWT tokens and attaches `req.user`.
   - `authorize('admin')` enforces RBAC on `/api/jobs/*` and `/api/reconciliation/*`.
   - `requireIdempotencyKey` requires `Idempotency-Key` on `POST /api/payments`.
   - `rawBody` preserves untouched raw bytes (`req.rawBody`) for Razorpay HMAC-SHA256 verification.
2. **Controllers (`server/src/controllers/`):**
   - Thin HTTP adapters only: pass validated input to services and format JSON responses.
3. **Services (`server/src/services/`):**
   - `payment.service.js`: insert-first idempotency + shared `executeTransition()` used by both API routes and webhook workers.
   - `stateMachine.js`: central `ALLOWED_TRANSITIONS` map.
   - `ledger.service.js`: double-entry writes across `customer`, `provider_clearing`, `merchant`, and `platform_fee` + aggregation-derived balances.
   - `webhook.service.js`: HMAC verification, event deduplication, and atomic event processing.
   - `reconciliation.service.js`: 3-way verification across Razorpay, `Payment`, and `LedgerEntry`.
4. **Background Workers (`server/src/jobs/`):**
   - `webhookWorker.js`: 5 retries with exponential backoff (`1s, 4s, 16s, 64s, 256s`) and DLQ handoff.
   - `webhookSweeper.js`: recovers `pending` events older than 5 minutes if a crash occurred before enqueueing.
   - `reconciliationWorker.js`: scheduled hourly and on-demand reconciliation runs.
