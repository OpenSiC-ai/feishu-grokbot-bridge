# Cloudflare Workers pilot — deployment contract (Wu SiChun)

**Agent scope:** source + wrangler template only. **No** `wrangler deploy`, payments, or secret values in git.

## Account / product

| Item | Value |
| --- | --- |
| Worker name | `feishu-grokbot-relay-pilot` |
| Public route (pilot) | `https://feishu-grokbot-relay-pilot.<subdomain>.workers.dev` |
| Runtime | Workers + `nodejs_compat` (see `worker/wrangler.toml`) |
| Durable Objects | **Not used** (stateless MCP + D1) |
| Estimated CPU | Design for **≤10 ms/request** on free tier (local timings are non-production) |

## D1

| Binding | `RELAY_DB` |
| Database name | `feishu-grokbot-relay-pilot` |
| Migrations | `worker/migrations/` → `wrangler d1 migrations apply RELAY_DB --local` (dev) / `--remote` (pilot) |

After create:

```bash
cd worker
wrangler d1 create feishu-grokbot-relay-pilot
# Paste database_id into wrangler.toml (REPLACE_WITH_D1_UUID)
wrangler d1 migrations apply RELAY_DB --remote
```

## Plaintext vars (wrangler.toml `[vars]`)

| Name | Pilot default | Notes |
| --- | --- | --- |
| `RELAY_DRY_RUN` | `true` | Master kill |
| `RELAY_GROK_DISPATCH_LIVE` | `false` | Independent Grok POST |
| `RELAY_FEISHU_EGRESS_LIVE` | `false` | Feishu API off |
| `ENABLE_PILOT_SYNTHETIC_INGRESS` | `false` | **Must stay false in production** until pilot window |
| `RELAY_CAPABILITY_TTL_MS` | `900000` | 15 min |
| `RELAY_DEDUP_TTL_MS` | `86400000` | 24 h |
| `PILOT_BINDING_ID` | `pilot-jiang-sicheng` | |
| `PILOT_GROK_BOT_ID` | Jiang SiCheng UUID | |
| `PILOT_FEISHU_APP_ID` | placeholder `pilot-feishu-app-placeholder` | Real value must be `cli_…`. Placeholder keeps ingress fail-closed |
| `PILOT_FEISHU_BOT_OPEN_ID` | unset | `ou_…` of this app's bot. Required before ingress leaves fail-closed. Var or secret |
| `PILOT_FEISHU_DOMAIN` | `https://open.feishu.cn` | |

## Secrets (`wrangler secret put` — names only)

| Secret | Purpose |
| --- | --- |
| `RELAY_MCP_HTTP_BEARER` | Bearer for `/mcp`, `/pilot/*`, receipt status (≥16 chars) |
| `PILOT_GROK_WEBHOOK_URL` | Official Grok routine webhook URL (fixed; not user-supplied) |
| `PILOT_GROK_WEBHOOK_BEARER` | Grok routine bearer |
| `PILOT_FEISHU_APP_SECRET` | **Future** live Feishu egress only. Not required for crypto ingress |
| `PILOT_FEISHU_ENCRYPT_KEY` | Event Encrypt Key. Ingress decrypt + signature. Secret only |
| `PILOT_FEISHU_VERIFICATION_TOKEN` | Event Verification Token. Compared after decrypt. Secret only |

## HTTP surface (pilot)

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| GET | `/healthz` | none | Flags + `feishu_crypto_ingress` (`fail_closed` or `configured_unverified`). `live_feishu_verified` is always false |
| POST | `/mcp` | Bearer | Stateless `createMcpHandler` (SDK v2, `agents@0.34.0`) |
| POST | `/pilot/synthetic-ingress` | Bearer | Only if `ENABLE_PILOT_SYNTHETIC_INGRESS=true`; scoped ids; **no URLs in body** |
| GET | `/pilot/receipt/status` | Bearer | `?correlation_id=` only; `?capability=` is 400; capability redacted in JSON |
| POST | `/feishu/<binding>/events` | Feishu signature | WebCrypto URL check, decrypt, token/app_id check, group @ filter, `message_id` dedup. **503** `feishu_ingress_fail_closed` when required settings are missing. Response never includes `relay_capability` |

## MCP tool

Inbound group @ dispatch may include ephemeral `message.group_recent` and `message.replied_to` (one page, up to 20 chat messages via `GET /open-apis/im/v1/messages`, plus `GET /messages/{id}` when `parent_id` is present). These are not stored in `prior_turns`. This path is implemented but **not deployed**, and needs published scopes `im:message:readonly` and `im:message.group_msg` (not the broader `im:message`). Failures degrade to `message.group_history_error` and still dispatch. Unmentioned group messages stay dropped.

- `feishu_send_reply(relay_capability, text, format?, images?)` — bearer does **not** prove which Grok Bot called. With egress off, the tool records a dry-run and does not call Feishu. Markdown is a Feishu post `md` tag. Public https images are uploaded first.
- `feishu_skip_reply(relay_capability)` — ends this wake without a Feishu message and removes only the thinking reaction. Caller cannot pass chat, user, or message ids. A later `feishu_send_reply` on that capability does not send. The dispatch JSON adds a fixed top-level `skip_if_no_reply` after `relay_capability` and `correlation_id` (immediately after `relay_version` / `event`) and before `message`: 「若本轮不在飞书回答，必须调用 feishu_skip_reply，只传 relay_capability，不要只保持沉默。」Gate fields stay first and still precede `prior_turns`. The sentence is not copied into `message.text`. This is a compliance hint only. It does not protocol-guarantee that the thinking reaction is cleared immediately; only the tool call does. Tool arguments, `claimSilence`, the D1 schema, and the five-minute timeout are unchanged. This change does not deploy.
- Status quote-replies (egress on only) use the reply API on the inbound message and do **not** consume the one formal reply. Five minutes after a successful wake with no reply and no skip: `不好意思，我想了太久，这条还没来得及回你。` Wake or dispatch failure: `这条我好像没接到，你再发一次就好。` No error emoji. A cron of `* * * * *` plus `waitUntil` on requests runs the sweep. There is no resident process. Requires D1 migration `0005_status_notice.sql` (not applied to production by this change). The cron is not active until the next deploy; this change does not deploy.
- `feishu_send_direct(text, idempotency_key, format?, images?, target?)` — proactive send for `pilot-jiang-sicheng` only. Caller may pass only a display name or alias, never recipient IDs. Server first resolves uniquely from durable known sessions plus the binding allowlist. Only when a provided `target` is `target_not_found` there, it looks up both: unique `name` / returned `en_name` in the app contact scope, and unique display names of chats the bot has joined (`GET /open-apis/im/v1/chats`, `tenant_access_token`; list excludes p2p). Both lookups must finish before merging; 0 hits → `target_not_found`, 1 hit → send (`open_id` or `chat_id`), more than 1 → `target_ambiguous`. Contact-by-name is in production v37. Joined-chat-by-name is included in this Worker version; the Feishu list-chats scope (such as `im:chat:readonly`) must already be opened and published for this path to work in Feishu. Offline tests do not count as Feishu acceptance. Uses `POST /open-apis/im/v1/messages`. Does not consume `relay_capability`. If an inbound reply capability is still open and `target` is omitted, or the unique hit is the current inbound conversation (same `chat_id` or the same p2p counterpart), the tool is rejected with `use_feishu_send_reply`. If `target` uniquely resolves to a different person or group, the send is allowed and does not consume the inbound capability. This cross-conversation rule is implemented in this repo but **not deployed**. Requires D1 migration `0004_direct_targets.sql` (already applied with v36).

## Grok Bot (operator)

1. Routine webhook → Worker URL is **not** used for Feishu; Grok receives dispatch from relay.
2. MCP connection URL: `https://<worker-host>/mcp` with `Authorization: Bearer <RELAY_MCP_HTTP_BEARER>`.

## Deploy sequence (ops)

```bash
cd worker
npm ci
npm test
wrangler d1 migrations apply RELAY_DB --remote
wrangler secret put RELAY_MCP_HTTP_BEARER
wrangler secret put PILOT_GROK_WEBHOOK_URL
wrangler secret put PILOT_GROK_WEBHOOK_BEARER
wrangler secret put PILOT_FEISHU_ENCRYPT_KEY
wrangler secret put PILOT_FEISHU_VERIFICATION_TOKEN
# PILOT_FEISHU_APP_SECRET only when egress is later enabled
# Pilot window only:
# wrangler vars set ENABLE_PILOT_SYNTHETIC_INGRESS true  # or dashboard
wrangler deploy
```

## Code-only redeploy (do not reset vars, secrets, or logs)

Production plaintext vars and secrets are already set. `wrangler deploy` **deletes vars** unless `--keep-vars` is passed. `--keep-vars` does **not** preserve observability or logpush.

Wrangler 4.166, on the versions deploy path, always PATCHes `/script-settings` with `observability: config.observability ?? { enabled: false }`. Omitting `[observability]` still writes `{enabled:false}`. Setting `enabled = true` would turn logs on. Neither matches the current production value `observability=null` (`logpush=false`). Do not use `wrangler deploy` for this pilot while logs must stay unchanged. `worker/wrangler.pilot-deploy.toml` has no observability block for that reason; it is not a safe deploy command by itself.

The path that does not send observability or logpush is `connector/deploy-worker.sh`. `pilot-update` GETs script settings and inherits every returned binding by name, including names that are not in the original pilot list. It does not invent a binding that the settings response omitted. Optional plain text is only `RELAY_LIVE_UNTIL_MS` and `RELAY_BINDINGS_JSON`. `RELAY_LIVE_UNTIL_MS` is leftover compatibility text; the Worker no longer gates on it. `init` is separate and writes the safe defaults for a new worker without secret values. The script does not PATCH `/script-settings` and is not `wrangler deploy`. `worker/scripts/deploy-inherit-no-log-change.sh` only execs that script. Current dry-run module SHA-256 is `7e3a58859de2c5750a8712cf8b4650de0c46201729f399f3c954a5ffef827465` (990585 bytes). This repository does not run the upload.

Do not deploy `wrangler.toml` as-is: its `database_id` is still `REPLACE_WITH_D1_UUID`, its `[vars]` would overwrite the live app id and the four safety flags, and it sets `[observability] enabled = true`.

## Out of scope (pilot)

- Deploying this tree or pointing a real Feishu app at the route (see `docs/PRE_APP_CHECKLIST_ZH.md`)
- Turning on live Feishu send (`RELAY_FEISHU_EGRESS_LIVE` stays false until a separate acceptance window)
- Multi-tenant / production SLA
- Cross-Bot MCP identity isolation