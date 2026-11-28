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
| Migrations | `worker/migrations/` → `wrangler d1 migrations apply RELAY_DB --local` (dev). Production cutover uses the Cloudflare D1 HTTP query API, one statement at a time, the same pattern as `0005` / `0006`. `0007_binding_secret_ciphertext.sql` is in the repo and was **not** applied to production by this change |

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
| `RELAY_BINDING_SECRETS_KEY` | One master key (base64 of 32 bytes) that unwraps `binding_secret_ciphertext`. Not a per-bot secret. Put at cutover. Absent until then; the pilot binding does not need it |

## HTTP surface (pilot)

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| GET | `/healthz` | none | Flags + `feishu_crypto_ingress` (`fail_closed` or `configured_unverified`). `live_feishu_verified` is always false |
| POST | `/mcp` | Bearer | Stateless `createMcpHandler` (SDK v2, `agents@0.34.0`) |
| POST | `/pilot/synthetic-ingress` | Bearer | Only if `ENABLE_PILOT_SYNTHETIC_INGRESS=true`; scoped ids; **no URLs in body** |
| GET | `/pilot/receipt/status` | Bearer | `?correlation_id=` only; `?capability=` is 400; capability redacted in JSON |
| POST | `/feishu/<binding>/events` | Feishu signature | WebCrypto URL check, decrypt, token/app_id check, group @ filter, `message_id` dedup. **503** `feishu_ingress_fail_closed` when required settings are missing. A binding loaded from `binding_settings` uses only its own decrypted ciphertext, or its own `*_env` names when that row has no ciphertext. It does not borrow `PILOT_*` ingress secrets. Response never includes `relay_capability` |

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

This repository does not run the block below. `0006_binding_settings.sql` and `0007_binding_secret_ciphertext.sql` are not applied to production by the changes that added them; apply pending migrations only when cutting that version over, using the D1 query API (see `docs/BINDING_SECRETS_ZH.md`). An empty `binding_settings` or `binding_secret_ciphertext` table does not change the pilot binding. Do not use the `wrangler deploy` line while observability must stay unchanged; use the inherit path in the next section.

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

The path that does not send observability or logpush is `connector/deploy-worker.sh`. `pilot-update` GETs script settings and inherits every returned binding by name, including names that are not in the original pilot list. It does not invent a binding that the settings response omitted. This change does not add or remove a Worker binding name. Stored bindings do not add a Worker secret per bot. The one new secret is `RELAY_BINDING_SECRETS_KEY`, put by the operator at cutover; until that put, inherit has nothing new to keep. The next inherit upload keeps every name already returned, including that secret after it exists. Optional plain text is only `RELAY_LIVE_UNTIL_MS` and `RELAY_BINDINGS_JSON`. `RELAY_LIVE_UNTIL_MS` is leftover compatibility text; the Worker no longer gates on it. `init` is separate and writes the safe defaults for a new worker without secret values. The script does not PATCH `/script-settings` and is not `wrangler deploy`. `worker/scripts/deploy-inherit-no-log-change.sh` only execs that script. The previously recorded dry-run module SHA-256 `7e3a58859de2c5750a8712cf8b4650de0c46201729f399f3c954a5ffef827465` (990585 bytes) is from before binding settings and is not the hash of this version. This repository does not run the upload and does not recompute that hash here.

Do not deploy `wrangler.toml` as-is: its `database_id` is still `REPLACE_WITH_D1_UUID`, its `[vars]` would overwrite the live app id and the four safety flags, and it sets `[observability] enabled = true`.

## Binding settings and ciphertext

D1 table `binding_settings` (`worker/migrations/0006_binding_settings.sql`) stores one row per binding: binding id, Grok bot id, Feishu app id, Feishu domain, bot open id, and optional Worker secret **names** (`app_secret_env`, `encrypt_key_env`, `verification_token_env`, `grok_webhook_url_env`, `grok_webhook_bearer_env`). It does not store secret values. `group_response` is `mention` or `all` and is reserved; ingress still drops an unmentioned group message. There is no user account and no settings UI.

D1 table `binding_secret_ciphertext` (`worker/migrations/0007_binding_secret_ciphertext.sql`) stores one opaque `v1.` token per binding. That token is AES-256-GCM under `RELAY_BINDING_SECRETS_KEY`, with the binding id as additional data. The plaintext inside is the connection secrets (Feishu app secret, Encrypt Key, Verification Token, Grok webhook URL, webhook bearer). The column check rejects values that do not look like a `v1.` token. Do not insert plaintext, and do not add a Worker secret per bot.

Load order is unchanged:

1. `RELAY_BINDINGS_JSON`, when set and valid, still replaces the single `PILOT_*` binding. Invalid JSON still yields no bindings and does not read the table.
2. Otherwise the single `PILOT_*` binding is unchanged.
3. Rows in `binding_settings` are appended when their binding id and Feishu app id are not already present. They do not override the pilot or a JSON binding. A row with ciphertext uses only the decrypted fields. If the master key is missing, the token does not decrypt, or a required ingress secret is absent, that route is **503** fail-closed and does not use `PILOT_FEISHU_ENCRYPT_KEY`, `PILOT_FEISHU_VERIFICATION_TOKEN`, or `PILOT_FEISHU_BOT_OPEN_ID`. A row with no ciphertext still resolves its own `*_env` names, and still does not borrow `PILOT_*`.
4. A missing settings table, an empty settings table, or a failed settings read leaves the list from steps 1–2. A missing or unreadable ciphertext table leaves step 3 on the `*_env` fallback. Sessions, dispatch, and outbound stay keyed by binding id. The stored-binding cap is 2000.

This change did **not** apply `0007_binding_secret_ciphertext.sql` (or `0006`, if it is still pending) to production. Do not apply either until the operator is cutting this version over. Applying the migration, or leaving the new table empty, does not change the four send switches, observability, logpush, or cron. An empty table does not change the live pilot binding. Do not run `wrangler deploy` or `wrangler d1 migrations apply --remote` from this change.

Operator steps are in `docs/BINDING_SECRETS_ZH.md`. Summary, with no secret values: at cutover, put `RELAY_BINDING_SECRETS_KEY` (`openssl rand -base64 32`, then `wrangler secret put`), apply the pending migration statements through the D1 query API, and insert ciphertext produced by `worker/scripts/seal-binding-secrets.ts`. Placeholders such as `example-second-binding` and `cli_exampleappid` are not a real app. Leave the existing `PILOT_*` secrets and the four send switches as they are. `group_response` may be `mention` or `all`; this version does not filter on it.

## Out of scope (pilot)

- Deploying this tree or pointing a real Feishu app at the route (see `docs/PRE_APP_CHECKLIST_ZH.md`)
- Turning on live Feishu send (`RELAY_FEISHU_EGRESS_LIVE` stays false until a separate acceptance window)
- Multi-tenant / production SLA
- Cross-Bot MCP identity isolation (MCP bearer still does not prove which Grok Bot called; reply routing stays on `relay_capability`)
- Owner identity, from-owner privilege checks, and a group-response filter (`all` vs mention-or-reply)
- Settings UI, registration UI, or a user-account layer