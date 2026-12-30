# End-to-End Payment Flow

## 1. Payment Creation (Insert-First Idempotency)

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant MongoDB
    participant Razorpay

    Client->>API: POST /api/payments (Idempotency-Key)
    API->>MongoDB: Insert Payment { userId, idempotencyKey, savedResponse: null }
    alt Duplicate key (E11000)
        API->>MongoDB: Fetch existing Payment
        alt Different requestHash
            API-->>Client: 422 Unprocessable Entity
        else savedResponse is null (in-flight)
            API-->>Client: 409 Conflict (request in progress)
        else savedResponse exists
            API-->>Client: 200 OK (cached response)
        end
    else Key claimed
        API->>Razorpay: orders.create(amount, currency)
        Razorpay-->>API: order_id
        API->>MongoDB: Update providerOrderId + savedResponse
        API-->>Client: 201 Created
    end
```

## 2. Authorization, Capture & Refund (Atomic Status + Ledger)

```mermaid
sequenceDiagram
    participant Razorpay
    participant API
    participant BullMQ
    participant MongoDB

    Razorpay->>API: POST /api/webhooks/razorpay (payment.authorized)
    API->>API: Verify HMAC-SHA256 on req.rawBody
    API->>MongoDB: Insert WebhookEvent (unique eventId)
    API->>BullMQ: Enqueue jobId = eventId
    API-->>Razorpay: 200 OK

    BullMQ->>API: webhookWorker calls processEvent(eventId)
    API->>MongoDB: session.withTransaction()
    API->>MongoDB: executeTransition(created -> authorized) + set processedAt
    API->>MongoDB: COMMIT

    Note over API,MongoDB: Capture (via API or payment.captured webhook)
    API->>MongoDB: session.withTransaction()
    API->>MongoDB: findOneAndUpdate({ _id, status: authorized }, { status: captured })
    API->>MongoDB: Insert 5 balanced LedgerEntries (debits == credits)
    API->>MongoDB: COMMIT
```
