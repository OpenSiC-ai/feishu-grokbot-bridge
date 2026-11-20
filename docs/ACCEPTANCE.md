# Manual acceptance (VM / operator)

## Egress flag matrix (defaults: all off)

| `RELAY_DRY_RUN` (master) | `RELAY_GROK_DISPATCH_LIVE` | `RELAY_FEISHU_EGRESS_LIVE` | Grok webhook POST | Feishu `im.message.create` |
| --- | --- | --- | --- | --- |
| `true` (default) | any | any | **Off** | **Off** |
| `false` | `false` (default) | `false` (default) | **Off** | **Off** |
| `false` | `true` | `false` | **On** | **Off** (pilot MCP receipt mode) |
| `false` | `true` | `true` | **On** | **On** (staged live chat only) |

Feishu egress is enforced in `sendFeishuTextReply` only from config — not from MCP arguments.

## Operator commands (placeholders, no secrets in docs)

```bash
export RELAY_MCP_HTTP_BEARER='<min-16-chars>'
export PILOT_FEISHU_VERIFICATION_TOKEN='<from-console>'
export PILOT_FEISHU_BOT_OPEN_ID='<from-console>'
export PILOT_GROK_WEBHOOK_URL='<routine-post-url>'
export PILOT_GROK_WEBHOOK_BEARER='<routine-key>'

# Pilot MCP receipt: wake real Grok, never hit Feishu API
export RELAY_DRY_RUN=false
export RELAY_GROK_DISPATCH_LIVE=true
export RELAY_FEISHU_EGRESS_LIVE=false
npm start
```

### A. Fixture → real Grok POST → HTTP MCP (no Feishu API)

```bash
curl -sS -X POST "http://127.0.0.1:${RELAY_HTTP_PORT:-8780}/acceptance/pilot-inbound" \
  -H "Authorization: Bearer ${RELAY_MCP_HTTP_BEARER}" \
  -H 'content-type: application/json' \
  -d '{"message_id":"acceptance_manual_1","text":"pilot receipt test"}'
```

**Observable when flags are Grok-on / Feishu-off:**

| Step | What to observe |
| --- | --- |
| Fixture JSON | `grok_dispatch_live: true`, `feishu_egress_live: false`, `action: dispatched`, `relay_capability` present |
| Grok | Run history shows new routine run; HTTP 200 from dispatch (`detail: http_200`) |
| Feishu | No API traffic from relay (even after MCP reply) |
| MCP | HTTP `POST /mcp` with same bearer; tool `feishu_send_reply` returns `ok` + `dryRun`/`suppressed` |

Scoped ids only: `acceptance_*`, `oc_acceptance_*`, `ou_acceptance_*`, binding `pilot-jiang-sicheng`.

### B. MCP HTTP smoke (local)

Use Cursor MCP client or SDK client pointed at `http://127.0.0.1:8780/mcp` with `Authorization: Bearer …`.

### C. Real Feishu ingress

`POST` to `/feishu/pilot-jiang-sicheng/events` with official SDK verification — requires live Feishu subscription (not in CI).

### Caller identity (unresolved)

MCP bearer proves network access, **not** which Grok Bot is calling. `relay_capability` proves reply **target** only. Account-level MCP on a shared Cursor principal is a **pilot trust boundary**, not cross-Bot isolation.

## Automated gate

```bash
npm test
```