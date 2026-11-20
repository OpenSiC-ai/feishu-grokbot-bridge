# Security model and known limits (pilot)

## Pilot trust boundary (read first)

| Layer | Trust |
| --- | --- |
| **MCP HTTP bearer** | Gates who can reach `/mcp` and `/acceptance/pilot-inbound`. Does **not** identify which Grok Bot calls. |
| **`relay_capability`** | Authorizes **one** Feishu reply target (chat/message/sender scope). Does **not** prove Bot identity. |
| **Account / shared runtime** | Custom MCP on a shared Cursor account may expose tools across Bots — **pilot authorized scope only**; not robust cross-Bot isolation. |

## Isolation (relay-local)

Transcript + capability scope: `bindingId:chatId:root_id:sender_open_id`. Replies refuse `tenant_mismatch`.

Group chats require `@mention` of `PILOT_FEISHU_BOT_OPEN_ID` (not any mention).

Feishu events: fail-closed without `PILOT_FEISHU_VERIFICATION_TOKEN`; SDK handles challenge + encrypted payloads when configured.

## Fail-closed startup

- `RELAY_MCP_HTTP_BEARER` required (≥16 chars) — no bearer-less MCP.
- Per-binding verification token + bot open id required.
- stdio MCP disabled (split-memory hazard).

## Persistence

SQLite WAL at `RELAY_SQLITE_PATH`. Single-host pilot only; multi-instance needs shared DB + leader election (not implemented).

## Delivery

See [DELIVERY_SEMANTICS.md](DELIVERY_SEMANTICS.md) — **not** exactly-once to Feishu.

## Logging

Startup and acceptance fixture logs use [redaction](../src/lib/redact.ts); do not log webhook bearer or full capabilities.