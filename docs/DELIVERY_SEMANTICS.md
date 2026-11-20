# Delivery semantics (pilot)

- **Inbound Feishu:** at-most-once dispatch per `message_id` while dedup TTL holds (SQLite or in-memory).
- **Grok webhook:** retried only after prior dispatch failed; successful accepts are not re-POSTed for the same message.
- **Outbound Feishu:** at-most-once successful reply per `relay_capability`; client `idempotency_key` is ignored for authorization.
- **Not exactly-once** to Feishu if the API accepts a message but the relay crashes before recording `sent` (pilot accepts this gap).