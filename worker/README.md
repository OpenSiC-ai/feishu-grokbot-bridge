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

- The connector Authorization bearer still has to pass MCP auth before any tool runs. `feishu_send_direct` prefers a body field `mcp_bearer` (that caller's own bearer). Equal to `RELAY_MCP_HTTP_BEARER` means only `pilot-jiang-sicheng`. Any other value must match one row's `mcp_http_bearer`. The Feishu app is that binding's app. Omit `mcp_bearer` to keep the header binding. An empty, too-short, unknown, or ambiguous value fails closed with `invalid_mcp_bearer` and does not fall back to the header. Other bindings keep their MCP bearer in D1 `binding_settings.mcp_http_bearer` (`migrations/0009_binding_mcp_bearer.sql`, not applied to production by this change). The bearer stays in that bot's memory or private chat, not in the repository. Reply and skip still authorize only with `relay_capability`.
- `relay_capability` authorizes reply target only (one successful reply per wake, TTL, dedup).
- Feishu crypto ingress is implemented with WebCrypto (`/feishu/<binding>/events`). Without Encrypt Key, Verification Token, a real `cli_` app id, and bot open_id the route is **503 fail-closed**. It does not report a live Feishu connection.
- Extra bindings are rows in D1 `binding_settings`. Connection secrets are plaintext columns added by `migrations/0008_binding_plain_secrets.sql` (not applied to production by this change). A stored row uses those columns and does not borrow `PILOT_*`. A row with the columns empty still uses its `*_env` names. `binding_secret_ciphertext` is unused. There is no master key and no per-bot Worker secret. A missing or empty settings table leaves the single `PILOT_*` binding in place. Load order is unchanged. `group_response` is stored and not used as a filter. See `docs/BINDING_SECRETS_ZH.md`.
- Feishu send stays off unless `RELAY_DRY_RUN=false` and `RELAY_FEISHU_EGRESS_LIVE=true`. Live send replies to the stored `message_id` only (`im/v1/messages/:message_id/reply`). Incomplete config fail-closes with no token request.