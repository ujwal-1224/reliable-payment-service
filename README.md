# Reliable Payment Processing Service

A backend-first payment processing service built to demonstrate **correctness under failure**: insert-first idempotency, atomic state transitions, an immutable double-entry ledger, signature-verified async webhooks, BullMQ retries with a dead-letter queue, and automated reconciliation.

---

## Tech Stack

- **Backend:** Node.js, Express, Mongoose (MongoDB Replica Set), Redis + BullMQ (`ioredis`), Razorpay Node SDK (test mode)
- **Auth & Validation:** JWT (`jsonwebtoken`), `bcryptjs`, Joi, Winston, Helmet, CORS
- **Testing:** Jest, Supertest, `mongodb-memory-server` (`MongoMemoryReplSet`)
- **Frontend:** React (Vite), Axios, React Router

---

## Architecture Diagram

```mermaid
flowchart LR
    Client["React UI (Vite)"] -->|HTTP + JWT| API["Express API Server"]
    API -->|Insert-first Idempotency & Txns| Mongo[("MongoDB Replica Set")]
    API -->|Orders / Capture / Refund| Rzp["Razorpay Test Mode"]
    Rzp -->|Signed Webhooks| API
    API -->|Enqueue jobId=eventId| Redis[("Redis + BullMQ")]
    Redis --> Workers["Workers: Webhook / Notification / Reconciliation"]
    Sweeper["Webhook Sweeper"] -->|Re-enqueue stale pending| Redis
    Workers -->|session.withTransaction| Mongo
    Workers -->|fetchPayments| Rzp
```

## Payment Flow Diagram

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant MongoDB
    participant Razorpay
    participant BullMQ

    Client->>API: POST /api/payments (Idempotency-Key)
    API->>MongoDB: Insert Payment { userId, idempotencyKey, savedResponse: null }
    alt Duplicate key (E11000)
        API->>MongoDB: Check requestHash & savedResponse
        API-->>Client: 200 (replay) / 409 (in-flight) / 422 (body mismatch)
    else Key claimed
        API->>Razorpay: Create Order
        Razorpay-->>API: providerOrderId
        API->>MongoDB: Update providerOrderId + savedResponse
        API-->>Client: 201 Created
    end

    Razorpay->>API: POST /api/webhooks/razorpay (payment.authorized)
    API->>API: Verify HMAC-SHA256 using rawBody
    API->>MongoDB: Insert WebhookEvent (unique eventId)
    API->>BullMQ: Enqueue jobId = eventId
    API-->>Razorpay: 200 OK

    BullMQ->>API: webhookWorker -> executeTransition(created -> authorized)
    API->>MongoDB: session.withTransaction() + set processedAt

    Client->>API: POST /api/payments/:id/capture
    API->>Razorpay: Capture payment
    API->>MongoDB: session.withTransaction()
    API->>MongoDB: findOneAndUpdate(authorized -> captured) + 5 balanced LedgerEntries
    API-->>Client: 200 OK
```

---

## Project Structure

```text
payment-service/
├── server/
│   ├── src/
│   │   ├── config/        # env.js, db.js, redis.js, provider.js
│   │   ├── models/        # User, Payment, Account, LedgerEntry, WebhookEvent, ReconciliationReport
│   │   ├── routes/        # auth, payment, webhook, ledger, job, reconciliation
│   │   ├── controllers/   # Thin HTTP handlers
│   │   ├── services/      # Business logic (payment, stateMachine, ledger, webhook, provider, reconciliation)
│   │   ├── middlewares/   # auth, authorize, idempotency, rawBody, validate, errorHandler
│   │   ├── jobs/          # BullMQ queues, deadLetterQueue, workers (webhook, notification, reconciliation, sweeper)
│   │   └── utils/         # logger, AppError, crypto, constants
│   ├── tests/             # auth, idempotency, stateMachine, ledger, webhook, jobs, reconciliation, failure
│   ├── .env.example
│   └── package.json
├── client/
│   ├── src/               # Minimal React UI (Auth, Payments, Detail/History, Ledger, Admin Recon/DLQ)
│   ├── .env.example
│   └── package.json
├── docs/
│   ├── architecture.md
│   ├── payment-flow.md
│   ├── failure-scenarios.md
│   └── postman_collection.json
└── README.md
```

---

## Local Setup (Fresh Clone)

### Prerequisites
- **Node.js** 18+
- **MongoDB Replica Set** (MongoDB Atlas free tier, or local `mongod --replSet rs0` initialized with `rs.initiate()`) — *required for multi-document transactions*
- **Redis** (Redis Cloud free tier with eviction policy `noeviction`, or local Redis via `brew install redis` / Docker)
- **Razorpay Test Mode Account** (optional for automated tests, required for live test checkout/orders)

### 1. Clone & Install Dependencies

```bash
git clone https://github.com/ujwal-1224/reliable-payment-service.git
cd reliable-payment-service

cd server && npm install
cd ../client && npm install
```

### 2. Configure Environment Variables

Copy the example env files (never commit `.env`):

```bash
cp server/.env.example server/.env
cp client/.env.example client/.env
```

Edit `server/.env`:
```env
NODE_ENV=development
PORT=3000
MONGO_URI=mongodb+srv://<user>:<password>@<cluster>.mongodb.net/payment-service?retryWrites=true&w=majority
JWT_SECRET=replace_with_at_least_32_characters_long_random_secret
JWT_EXPIRES_IN=7d
REDIS_URL=redis://default:<password>@<host>:<port>
RAZORPAY_KEY_ID=rzp_test_xxxxxxxx
RAZORPAY_KEY_SECRET=xxxxxxxxxxxxxxxx
RAZORPAY_WEBHOOK_SECRET=xxxxxxxxxxxxxxxx
```

Edit `client/.env`:
```env
VITE_API_BASE_URL=http://localhost:3000/api
VITE_RAZORPAY_KEY_ID=rzp_test_xxxxxxxx
```

### 3. Run Automated Tests (No External MongoDB Needed)

Tests spin up an in-memory replica set via `mongodb-memory-server` and use `REDIS_URL` from `server/.env` for BullMQ tests:

```bash
cd server
npm test
```

### 4. Start Server & Client

```bash
# Terminal 1: Backend API + BullMQ Workers + Sweeper
cd server
npm run dev

# Terminal 2: React Client (http://localhost:5173)
cd client
npm run dev
```

Verify health: `GET http://localhost:3000/health`

---

## Failure Scenarios & How I Handled Them

1. **Duplicate & parallel `POST /payments` requests:** Insert-first idempotency claims `{ userId, idempotencyKey }` via a compound unique index *before* calling Razorpay. Parallel duplicates hit `E11000` and receive `409` (if in-flight), `200` (cached response), or `422` (payload hash mismatch).
2. **Concurrent capture or refund races:** `executeTransition()` runs atomic `Payment.findOneAndUpdate({ _id, status: expectedStatus }, ...)` inside `session.withTransaction()`. Only one racing caller succeeds.
3. **Crash between status change & ledger write:** Status updates, `statusHistory`, double-entry `LedgerEntry` rows, and `WebhookEvent.processedAt` execute inside **one** `session.withTransaction()`.
4. **Provider refund succeeds, DB commit fails:** Documented eventual-consistency recovery via two safety nets: Razorpay's `payment.refunded` webhook completes the DB transition + ledger reversal, and scheduled reconciliation flags any `status_mismatch`.
5. **Replayed or out-of-order webhooks:** Deduplicated by unique `WebhookEvent.eventId`, BullMQ `jobId = eventId`, and `processedAt`. Out-of-order events throw `OUT_OF_ORDER_WEBHOOK` so BullMQ retries with exponential backoff (`1s, 4s, 16s, 64s, 256s`), landing in the dead-letter queue after 5 failures for admin replay.
6. **Crash between DB webhook insert & Redis enqueue:** `webhookSweeper` periodically re-enqueues `pending` events older than 5 minutes.
7. **Float rounding & fee changes:** All amounts are integer paise/cents (`Math.round(amount * 0.02)`). Refunds reverse the original capture's exact `LedgerEntry` amounts rather than recomputing fees.

See [docs/failure-scenarios.md](docs/failure-scenarios.md) for the full table and [docs/postman_collection.json](docs/postman_collection.json) for Postman endpoints.

---

## Deployment Notes

- **Database:** Use MongoDB Atlas (M0+ runs as a 3-node replica set out of the box) or a self-hosted replica set (`mongod --replSet rs0`). Standalone MongoDB is not supported because transactions require an oplog.
- **Redis:** Configure `maxmemory-policy noeviction` on Redis (Redis Cloud / Upstash / self-hosted) so queued BullMQ jobs are never evicted.
- **Secrets:** Set `JWT_SECRET`, `MONGO_URI`, `REDIS_URL`, and Razorpay credentials via platform environment variables; `src/config/env.js` validates all required variables at startup and fails fast if any are missing.
- **HTTPS & Webhooks:** Terminate TLS at your reverse proxy/load balancer and configure Razorpay's webhook URL to `https://<your-domain>/api/webhooks/razorpay` without modifying the raw request body before Express receives it.
