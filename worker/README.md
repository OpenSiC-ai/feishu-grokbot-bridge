# feishu-grokbot-relay-worker

Cloudflare Workers pilot relay. MCP: **`createMcpHandler`** ([CF docs](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/)) with `@modelcontextprotocol/server@2.3.1` + `agents@0.34.0` (stateless, no Durable Object session).

## Local (no deploy)

```bash
npm ci    # .npmrc sets legacy-peer-deps (agents / MCP server peer pin)
npm test
npx wrangler deploy --dry-run --outdir=dist-bundle
npm run dev   # after D1 local + secrets in .dev.vars (gitignored)
```

## Trust limits (unchanged from canonical)

- MCP bearer gates network access, **not** which Grok Bot is calling.
- `relay_capability` authorizes reply target only (one successful reply per wake, TTL, dedup).
- Feishu crypto ingress is implemented with WebCrypto (`/feishu/<binding>/events`). Without Encrypt Key, Verification Token, a real `cli_` app id, and bot open_id the route is **503 fail-closed**. It does not report a live Feishu connection.
- Extra bindings can be rows in D1 `binding_settings` (`migrations/0006_binding_settings.sql`, not applied to production by this change). The table stores the relationship, non-sensitive fields, and Worker secret names. A stored binding does not borrow `PILOT_*` ingress secrets. A missing or empty table leaves the single `PILOT_*` binding in place. `group_response` is stored and not used as a filter.
- Feishu send stays off unless `RELAY_DRY_RUN=false` and `RELAY_FEISHU_EGRESS_LIVE=true`. Live send replies to the stored `message_id` only (`im/v1/messages/:message_id/reply`). Incomplete config fail-closes with no token request.