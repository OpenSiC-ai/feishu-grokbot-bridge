# Security model and known limits (v0.1)

## Isolation goals

| Layer | What is isolated |
| --- | --- |
| Feishu tenant | Each HTTP event route is registered per `bindingId`; context records carry `feishuAppId` and replies refuse `tenant_mismatch`. |
| Chat | `relay_capability` is bound to a single `chatId` + `messageId` (+ optional thread ids). The MCP tool cannot target another chat by passing arbitrary ids. |
| User | `senderOpenId` is stored for audit context only; v0.1 does not implement Feishu ACL beyond what the triggering message already exposed. |

The relay does **not** read the Grok Bot owner's private chats, projects, or filesystem. It only forwards the Feishu message text and metadata supplied by Feishu's event payload.

## Caller authentication (honest limits)

### What we do **not** trust

- Any `grok_bot_id`, `bot_id`, or Feishu ids supplied by the MCP tool caller for **authorization**. The MCP tool schema deliberately omits them.
- MCP transport bearer tokens as proof of *which* Grok Bot is calling. A shared account-level MCP connection may be visible to multiple Bots on the same Cursor account; the transport secret only gates network access to the relay endpoint.

### What we **do** trust (v0.1)

1. **Feishu event authenticity** — `@larksuiteoapi/node-sdk` `EventDispatcher` verification token / encrypt key handling on the inbound webhook route.
2. **Grok webhook dispatch** — outbound POST uses the operator-configured routine URL + bearer (official ingress).
3. **Reply authorization** — `feishu_send_reply` requires a server-minted `relay_capability` issued when that specific Feishu message was accepted. The token is short-lived (default 15 minutes) and stored server-side with the reply target.

**Unresolved:** If an unrelated process obtains a valid `relay_capability` (leak via routine logs, overly broad routine prompt, or shared MCP access), it can reply into that Feishu chat until expiry. Mitigations for production:

- Dedicated MCP deployment per Grok Bot binding (separate relay instance + bearer).
- Shorter TTL, one-time capability consumption, and external KV with audit trail.
- Cursor-hosted MCP with per-agent credentials once outbound callback isolation is verified on your account.

## Data retained in memory

Process-local `MemoryRelayStore` holds capabilities, dedup keys, and a capped transcript (40 turns per chat) for multi-turn context in webhook payloads. **Not durable across restarts**; production requires a tenant-prefixed external store.

## Dry-run default

`RELAY_DRY_RUN=true` (default) prevents live Feishu `im.message.create` and live Grok webhook POST. Tests rely on mocks.