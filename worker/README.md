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

- `feishu_owner_code` issues a relay-generated owner code for the calling binding. Call it only when the user in this Grok Bot chat explicitly asks whether an owner is bound, or explicitly asks to start or finish binding. An ordinary native turn does not call it, mint a code, or mention binding. The relay does not inject a code into a native turn that has no Feishu inbound. Identity matches `feishu_send_direct`: body `mcp_bearer` wins, and an invalid body bearer fails closed. The code is shown only in that bot's Grok chat. An unbound Feishu inbound (p2p or group) also mints or reuses the code and, once per open code, puts it on the dispatch envelope as `owner_bind` for the Grok Bot user. Later inbounds set `already_notified` and omit the digits. Chat still dispatches with `from_owner: false`. A p2p message of those six digits binds the sender `open_id` and is not dispatched. Group digits do not bind. Outbound Feishu bodies that contain the open code are scrubbed, or not sent if nothing readable remains. Owners live in `binding_owner`, so a `PILOT_*` binding can have one without a settings row. See `docs/STAGE_FEISHU_CHAT_ZH.md`. Migrations `0010` and `0011` are not applied to production by this change. No new table.
- The connector Authorization bearer still has to pass MCP auth before any tool runs. `feishu_send_direct` prefers a body field `mcp_bearer` (that caller's own bearer). Equal to `RELAY_MCP_HTTP_BEARER` means only `pilot-jiang-sicheng`. Any other value must match one row's `mcp_http_bearer`. The Feishu app is that binding's app. Omit `mcp_bearer` to keep the header binding. An empty, too-short, unknown, or ambiguous value fails closed with `invalid_mcp_bearer` and does not fall back to the header. Other bindings keep their MCP bearer in D1 `binding_settings.mcp_http_bearer` (`migrations/0009_binding_mcp_bearer.sql`, not applied to production by this change). The bearer stays in that bot's memory or private chat, not in the repository. Reply and skip still authorize only with `relay_capability`.
- `relay_capability` authorizes reply target only (one successful reply per wake, TTL, dedup).
- Feishu crypto ingress is implemented with WebCrypto (`/feishu/<binding>/events`). Without Encrypt Key, Verification Token, a real `cli_` app id, and bot open_id the route is **503 fail-closed**. It does not report a live Feishu connection.
- Extra bindings are rows in D1 `binding_settings`. Connection secrets are plaintext columns added by `migrations/0008_binding_plain_secrets.sql` (not applied to production by this change). A stored row uses those columns and does not borrow `PILOT_*`. A row with the columns empty still uses its `*_env` names. `binding_secret_ciphertext` is unused. There is no master key and no per-bot Worker secret. A missing or empty settings table leaves the single `PILOT_*` binding in place. Load order is unchanged. `group_response` is stored and not used as a filter. See `docs/BINDING_SECRETS_ZH.md`.
- Feishu send stays off unless `RELAY_DRY_RUN=false` and `RELAY_FEISHU_EGRESS_LIVE=true`. Live send replies to the stored `message_id` only (`im/v1/messages/:message_id/reply`). Incomplete config fail-closes with no token request.