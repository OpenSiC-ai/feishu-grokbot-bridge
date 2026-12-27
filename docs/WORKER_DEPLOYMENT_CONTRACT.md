> Pilot-era contract for an existing relay. New installs follow [docs/install/01-cloudflare.md](install/01-cloudflare.md). Do not apply this file to someone else's production worker.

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
| Migrations | `worker/migrations/` → `wrangler d1 migrations apply RELAY_DB --local` (dev). Production cutover uses the Cloudflare D1 HTTP query API, one statement at a time, the same pattern as `0005` / `0006` / `0007`. `0008_binding_plain_secrets.sql` is in the repo and was **not** applied to production by this change. `0007` is already applied and is not read. `0010_binding_owner.sql`, `0011_binding_owner_challenge.sql`, and `0012_tasklist_patrol_snapshot.sql` are schema only and were **not** applied to production by this change |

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
| `RELAY_CAPABILITY_TTL_MS` | `7200000` | 2 h. An explicit plaintext overrides this default. Inherit keeps the live text, so an existing worker whose text is not already `7200000` must set that binding to `7200000` in the same versions upload. See [docs/install/01-cloudflare.md](install/01-cloudflare.md). Do not use `wrangler deploy` |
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
| GET | `/healthz` | none | Flags + per-binding `feishu_bindings` (ingress readiness and whether that binding's app secret is present). The legacy top-level `feishu_crypto_ingress` still describes the first loaded binding. No secrets, tokens, or full open_id. `live_feishu_verified` is always false |
| POST | `/mcp` | Bearer | Stateless `createMcpHandler` (SDK v2, `agents@0.34.0`). The header bearer opens the route: `RELAY_MCP_HTTP_BEARER` authenticates only `pilot-jiang-sicheng`. Any other bearer must match one row's `mcp_http_bearer`. `feishu_send_direct` then prefers body `mcp_bearer` when that field is present |
| POST | `/pilot/synthetic-ingress` | Bearer | Only if `ENABLE_PILOT_SYNTHETIC_INGRESS=true`; scoped ids; **no URLs in body** |
| GET | `/pilot/receipt/status` | Bearer | `?correlation_id=` only; `?capability=` is 400; capability redacted in JSON |
| POST | `/feishu/<binding>/events` | Feishu signature | WebCrypto URL check, decrypt, token/app_id check, group @ filter, `message_id` dedup. **503** `feishu_ingress_fail_closed` when required settings are missing. A binding loaded from `binding_settings` uses only its own plaintext secret columns, or its own `*_env` names when those columns are empty. It does not borrow `PILOT_*` ingress secrets. Response never includes `relay_capability` |

## MCP tools

The handler registers seventeen tools: `feishu_send_reply`, `feishu_get_inbound_image`, `feishu_skip_reply`, `feishu_send_direct`, `feishu_owner_code`, `feishu_list_chats`, `feishu_task_get`, `feishu_task_list_comments`, `feishu_task_list_attachments`, `feishu_task_get_attachment`, `feishu_task_comment`, `feishu_task_complete`, `feishu_task_update`, `feishu_task_append_steps`, `feishu_task_setup`, `feishu_tasklist_list`, and `feishu_tasklist_list_tasks`. `feishu_get_inbound_image(relay_capability, image_index)` is read-only. It downloads one inbound or quoted image with this binding's tenant token via `GET /open-apis/im/v1/messages/:message_id/resources/:file_key?type=image`, returns an MCP image block, and does not consume `relay_capability`. The bot never receives `message_id` or `image_key`. Image refs live in `capabilities.inbound_images` (`migrations/0013_inbound_images.sql`). `feishu_list_chats` is read-only. Identity matches `feishu_send_direct` (`mcp_bearer`; an invalid body bearer fails closed and does not fall back to the header). The result is joined-chat display names only. It does not return `chat_id`. `im:chat:readonly` is the scope for inbound `feishu.chat_name`, send-by-group-name, and this list. Task tools use the same bearer. `feishu_task_get_attachment` takes `attachment_guid` only. `feishu_tasklist_list_tasks` takes `tasklist_guid`. `feishu_task_setup` and `feishu_tasklist_list` take no task id. The other task tools take `task_guid`. They do not return `open_id` or uploader ids. Temporary download URLs last about 3 minutes. A missing `task:attachment:read` scope (Feishu codes 99991672 or 1470403) or an attachment timeout does not block the task wake. The worker does not call the attachment write API. Task wakes use `event: feishu.task` on the existing events route. That path still adds no table. Hourly list patrol uses `event: feishu.tasklist_patrol` and migration `0012_tasklist_patrol_snapshot.sql`. Apply that file at cutover with the D1 HTTP query API, one statement at a time. This repository does not apply it. `feishu_tasklist_list` and `feishu_tasklist_list_tasks` are read-only, take `mcp_bearer`, and do not return `open_id`. Required task scopes are `task:task:read`, `task:task:write`, `task:comment:read`, `task:comment:write`, `task:attachment:read`, and `task:tasklist:read`. Do not enable historical v1 `task:task`. Section and custom-field scopes are not called.

Inbound group @ dispatch may include ephemeral `message.group_recent` and `message.replied_to` (one page, up to 20 chat messages via `GET /open-apis/im/v1/messages`, plus `GET /messages/{id}` when `parent_id` is present). These are not stored in `prior_turns`. This path is implemented but **not deployed**, and needs published scopes `im:message:readonly` and `im:message.group_msg` (not the broader `im:message`). Failures degrade to `message.group_history_error` and still dispatch. Unmentioned group messages stay dropped.

A p2p quote reply (`parent_id` present and not the current message) adds ephemeral `message.replied_to` from `GET /open-apis/im/v1/messages/{message_id}` only. It does not list chat history and does not set `message.group_recent`. No `parent_id` omits the field. A deleted parent (`deleted: true`, or Feishu code 230110) is skipped. Other failures still dispatch `message.text` and `prior_turns` and do not set `message.group_history_error`. Reading the parent needs published `im:message:readonly`. `im:message.p2p_msg:readonly` only receives the event. Do not enable `im:message.group_msg` for this path, and do not enable the broader `im:message`. Not deployed. Post, Markdown, and interactive-card parents put readable text in `replied_to.text` (tags stripped, original order kept). Feishu keeps the Markdown sentence in `content_v2` and rewrites legacy `content` into text tags; `content_v2` wins when it still has prose. Images, files, and audio stay short placeholders. Group `replied_to` and `group_recent` use the same extractor.

- `feishu_send_reply(relay_capability, text, format?, images?)` — bearer does **not** prove which Grok Bot called. With egress off, the tool records a dry-run and does not call Feishu. Markdown is a Feishu post `md` tag. Public https images are uploaded first.
- `feishu_skip_reply(relay_capability)` — ends this wake without a Feishu message and removes only the thinking reaction. Caller cannot pass chat, user, or message ids. A later `feishu_send_reply` on that capability does not send. The dispatch JSON adds a fixed top-level `skip_if_no_reply` after `relay_capability` and `correlation_id` (immediately after `relay_version` / `event`) and before `message`: 「若本轮不在飞书回答，必须调用 feishu_skip_reply，只传 relay_capability，不要只保持沉默。」Gate fields stay first and still precede `prior_turns`. The sentence is not copied into `message.text`. This is a compliance hint only. It does not protocol-guarantee that the thinking reaction is cleared immediately; only the tool call does. Tool arguments, `claimSilence`, the D1 schema, and the five-minute timeout are unchanged. This change does not deploy.
- Status quote-replies (egress on only) use the reply API on the inbound message and do **not** consume the one formal reply. Five minutes after a successful wake with no reply and no skip: `不好意思，我想了太久，这条还没来得及回你。` Wake or dispatch failure: `这条我好像没接到，你再发一次就好。` No error emoji. A cron of `* * * * *` plus `waitUntil` on requests runs the sweep. A second cron `0 * * * *` runs the task-list patrol on the hour, all day. The patrol discovers lists with each enabled binding's own tenant token, writes `tasklist_patrol_snapshot`, and posts one `feishu.tasklist_patrol` webhook per bot only when that hour has changes. No change means no webhook. A missing `task:tasklist:read` scope is logged and skipped. The first time a bot sees a list, the worker stores a baseline and does not push the existing tasks. There is no resident process. The minute cron still needs D1 migration `0005_status_notice.sql`. The patrol needs `0012_tasklist_patrol_snapshot.sql`. Apply a missing table at cutover with the D1 HTTP query API. This repository does not apply migrations and does not deploy. Crons become active only after `PUT .../schedules` contains both `* * * * *` and `0 * * * *`. Do not add them with `wrangler deploy`. `RELAY_DRY_RUN=true` skips the patrol. `RELAY_LIVE_UNTIL_MS` does not gate it. Opening Feishu egress without Grok dispatch still writes snapshots and marks the hour's diff as notified without calling the routine.
- `feishu_owner_code(mcp_bearer?, replace_owner?)` — relay-generated 6-digit owner code. Call it only when the user in this Grok Bot chat explicitly asks whether an owner is bound, or explicitly asks to start or finish binding. An ordinary native turn does not call it, and the relay does not inject a code into a native turn that has no Feishu inbound. Same body-bearer rules as `feishu_send_direct`. An unbound Feishu inbound (p2p or group, any sender) still mints or reuses that code and may put it on the dispatch envelope as `owner_bind` for the Grok Bot user. A still-open code is not refreshed, and later inbounds set `already_notified` without the digits. A failed or suppressed dispatch does not count as notified. Outbound Feishu text is scrubbed of the open code before POST. See the Chinese section below. Does not change `feishu_skip_reply`.
- `feishu_list_chats(mcp_bearer?)` — read-only list of the current display names of groups this binding's Feishu app has joined. Identity matches `feishu_send_direct`: body `mcp_bearer` wins, and an invalid body bearer fails closed with `invalid_mcp_bearer` and does not fall back to the header. Calls `GET /open-apis/im/v1/chats` with the same page size, page cap, chat cap, and `feishu_chat_list_permission` handling as joined-chat name resolution. The result is `chat_names` only. It does not return `chat_id` or any other raw id, and it does not send a message or consume `relay_capability`.
- Group @ dispatch reads the current group name with `GET /open-apis/im/v1/chats/:chat_id` (`im:chat:readonly`, this binding's app) and adds `feishu.chat_name` when that read succeeds. The same name refreshes the known-target display name, including after a rename. A miss, timeout, or missing permission omits `feishu.chat_name`, leaves the cached name in place, and still dispatches. p2p omits the field. Existing `feishu.chat_id` stays on the envelope for the relay; tools still must not accept it.
- `feishu_send_direct(text, idempotency_key, format?, images?, target?, mcp_bearer?)` — proactive send. The connector `Authorization` bearer must still pass MCP auth. When `mcp_bearer` is present, that value selects the binding: equal to `RELAY_MCP_HTTP_BEARER` means only `pilot-jiang-sicheng`; otherwise it must match exactly one row's `mcp_http_bearer`. The Feishu app is that binding's app, not the header bearer's. Omit `mcp_bearer` to keep the header binding. An empty, too-short, unknown, or ambiguous `mcp_bearer` fails closed with `invalid_mcp_bearer` and does not fall back to the header. The error does not echo the bearer. Do not use a name, bot id, Feishu app id, app secret, or nickname as identity. The caller's own bearer stays in that bot's memory or private chat, not in the repository. Tool arguments cannot name a binding, bot, chat, open, user, or receive id. Caller may pass only a display name or alias, never recipient IDs. Server first resolves uniquely from durable known sessions plus the binding allowlist. Only when a provided `target` is `target_not_found` there, it looks up both: unique `name` / returned `en_name` in the app contact scope, and unique display names of chats the bot has joined (`GET /open-apis/im/v1/chats`, `tenant_access_token`; list excludes p2p). Both lookups must finish before merging; 0 hits → `target_not_found`, 1 hit → send (`open_id` or `chat_id`), more than 1 → `target_ambiguous`. Contact-by-name is in production v37. Joined-chat-by-name is included in this Worker version; the Feishu list-chats scope (such as `im:chat:readonly`) must already be opened and published for this path to work in Feishu. Offline tests do not count as Feishu acceptance. Uses `POST /open-apis/im/v1/messages`. Does not consume `relay_capability`. If an inbound reply capability is still open and `target` is omitted, or the unique hit is the current inbound conversation (same `chat_id` or the same p2p counterpart), the tool is rejected with `use_feishu_send_reply`. If `target` uniquely resolves to a different person or group, the send is allowed and does not consume the inbound capability. This cross-conversation rule is implemented (`use_feishu_send_reply`). Requires D1 migration `0004_direct_targets.sql` (already applied with v36).

## Grok Bot (operator)

1. Routine webhook → Worker URL is **not** used for Feishu; Grok receives dispatch from relay.
2. MCP connection URL stays `https://<worker-host>/mcp`. `Authorization: Bearer <RELAY_MCP_HTTP_BEARER>` is `pilot-jiang-sicheng` only. A second binding uses the same URL and the bearer stored in that row's `mcp_http_bearer`. Do not add a Worker secret for it. The custom connector Authorization header is shared across bots, so `feishu_send_direct` should also send that bot's own bearer in `mcp_bearer`.

## Deploy sequence (ops)

This repository does not run the block below. `0008_binding_plain_secrets.sql` and `0009_binding_mcp_bearer.sql` are not applied to production by this change; apply them only when cutting this version over, using the D1 query API (see `docs/BINDING_SECRETS_ZH.md`). `0007_binding_secret_ciphertext.sql` is already applied, empty, and unused. An empty `binding_settings` table does not change the pilot binding. Do not use the `wrangler deploy` line while observability must stay unchanged; use the inherit path in the next section.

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

The path that does not send observability or logpush is `connector/deploy-worker.sh`. `pilot-update` GETs script settings and inherits every returned binding by name, including names that are not in the original pilot list. It does not invent a binding that the settings response omitted. This change does not add or remove a Worker binding name, and it does not add a Worker secret. Stored bindings keep their connection secrets in D1, not in per-bot Worker secrets. The next inherit upload keeps every name already returned. Optional plain text is only `RELAY_LIVE_UNTIL_MS` and `RELAY_BINDINGS_JSON`. `RELAY_LIVE_UNTIL_MS` is leftover compatibility text; the Worker no longer gates on it. `init` is separate and writes the safe defaults for a new worker without secret values. The script does not PATCH `/script-settings` and is not `wrangler deploy`. `worker/scripts/deploy-inherit-no-log-change.sh` only execs that script. The previously recorded dry-run module SHA-256 `7e3a58859de2c5750a8712cf8b4650de0c46201729f399f3c954a5ffef827465` (990585 bytes) is from before binding settings and is not the hash of this version. This repository does not run the upload and does not recompute that hash here.

Do not deploy `wrangler.toml` as-is: its `database_id` is still `REPLACE_WITH_D1_UUID`, its `[vars]` would overwrite the live app id and the four safety flags, and it sets `[observability] enabled = true`.

## Binding settings (plaintext connection secrets)

D1 table `binding_settings` (`worker/migrations/0006_binding_settings.sql`, columns from `worker/migrations/0008_binding_plain_secrets.sql`) stores one row per binding: binding id, Grok bot id, Feishu app id, Feishu domain, bot open id, optional Worker secret **names**, and the connection secret **values** (`app_secret`, `encrypt_key`, `verification_token`, `grok_webhook_url`, `grok_webhook_bearer`). `mcp_http_bearer` (`worker/migrations/0009_binding_mcp_bearer.sql`) is that row's MCP credential. It is not a Worker secret. The shared `RELAY_MCP_HTTP_BEARER` is not copied into the pilot row. `group_response` is `mention` or `all` and is reserved; ingress still drops an unmentioned group message. There is no user account and no settings UI. Do not add a Worker secret per bot. There is no master key.

`binding_secret_ciphertext` (`0007`) is already on production, empty, and not read. Do not drop it. Do not write it. Do not configure `RELAY_BINDING_SECRETS_KEY`.

Load order is unchanged:

1. `RELAY_BINDINGS_JSON`, when set and valid, still replaces the single `PILOT_*` binding. Invalid JSON still yields no bindings and does not read the table.
2. Otherwise the single `PILOT_*` binding is unchanged.
3. Rows in `binding_settings` are appended when their binding id and Feishu app id are not already present. They do not override the pilot or a JSON binding. A row with any plaintext secret column uses only those columns. If a required ingress secret is absent, that route is **503** fail-closed and does not use `PILOT_FEISHU_ENCRYPT_KEY`, `PILOT_FEISHU_VERIFICATION_TOKEN`, or `PILOT_FEISHU_BOT_OPEN_ID`. A row whose plaintext columns are all empty still resolves its own `*_env` names, and still does not borrow `PILOT_*`.
4. A missing settings table, an empty settings table, or a failed settings read leaves the list from steps 1–2. Sessions, dispatch, and outbound stay keyed by binding id. The stored-binding cap is 2000.

This change did **not** apply `0008_binding_plain_secrets.sql`, `0009_binding_mcp_bearer.sql`, `0010_binding_owner.sql`, `0011_binding_owner_challenge.sql`, or `0012_tasklist_patrol_snapshot.sql` to production. Do not apply them until the operator is cutting this version over. Applying the migration, or leaving the new columns null, does not change the four send switches, observability, logpush, or cron. Null columns do not change the live pilot binding. Do not run `wrangler deploy` or `wrangler d1 migrations apply --remote` from this change. Owner rows are not connection secrets and do not add a Worker binding.

Operator steps are in `docs/BINDING_SECRETS_ZH.md`. Placeholders such as `example-second-binding` and `cli_exampleappid` are not a real app. Leave the existing `PILOT_*` secrets and the four send switches as they are. `group_response` may be `mention` or `all`; this version does not filter on it.

## Out of scope (pilot)

- Deploying this tree or pointing a real Feishu app at the route (see `docs/PRE_APP_CHECKLIST_ZH.md`)
- Turning on live Feishu send (`RELAY_FEISHU_EGRESS_LIVE` stays false until a separate acceptance window)
- Multi-tenant / production SLA
- Cross-Bot MCP identity isolation (MCP bearer still does not prove which Grok Bot called; reply routing stays on `relay_capability`)
- Owner privilege checks (a missing owner is not a chat gate) and a group-response filter (`all` vs mention-or-reply). Binding an owner and the dispatch object `from_whom` are in this version; see below
- Settings UI, registration UI, Feishu login OAuth, or a user-account layer

## 绑定所有者

每条绑定一个所有者，记在 D1 表 `binding_owner`，主键是 `binding_id`。`owner_open_id` 来自飞书单聊消息事件里的 `open_id`，不是 `user_id`。走环境变量的 `PILOT_*` 绑定没有 `binding_settings` 行，也能在这张表记下所有者。不要把蒋思橙迁进设置表，也不要在这次重写连接密钥。验证码在 `binding_owner_challenge`，由中转生成和校验，不写进仓库。这次不新增表，也不改这两张表的列。同一组码是否已经随飞书信封提醒过，记在既有的 `inbound_dedup` 里，键是绑定和这组码的创建时间，不是数字本身。

派发 JSON 在顶层带 `from_whom`：`open_id` 是该飞书应用下的发送人，`name` 有则是显示名，`is_owner` 由中转比较发送人与已存的所有者后写入。没有所有者，或发送人不是所有者时，`is_owner` 是 false，入站仍照常派发。`is_owner` 为 true 时，把对方当作这个 Grok Bot 使用者在飞书里的分身；为 false 时按显示名当作另一个人，没有名字时也不要当作使用者。回答只用这个人自己的 `prior_turns` / `earlier_summary`。保持 Bot 已有的身份、项目职责和记忆。不要声称看到了 Grok Bot 原生私聊全文，也不要把那份私聊原文当成对同事可说的内容。回飞书时不要把 open_id 念出来。Bot 不要自己比对飞书 open_id。显示名优先用事件里已有的姓名，否则按 `open_id` 单次读取通讯录；失败就省略 `name`，不走按姓名的全员扫描，不新增权限，也不把通讯录写进 D1。未绑定的飞书入站（单聊或群，任何发送人）还会带 `owner_bind`。第一次成功派发带 `show_code: true` 和 `code`，供 Grok Bot 只展示给自己的使用者。同一组未过期的码不刷新；之后的入站是 `already_notified: true`，不再带 `code`。过期后下一条入站可以再发一组并再提醒一次。已有所有者后不再带 `owner_bind`。不在飞书侧自动回「请先绑定」。

`feishu_owner_code` 仍保留，但不再在未绑定的 Grok Bot 原生对话里自动取码。正常对话不经过飞书中转，Bot 不要自己去查是否已绑定。仅当用户在这次 Grok Bot 对话里明确要求查询是否已绑定所有者，或明确要求发起或完成绑定流程时，才调用。中转不会在没有飞书入站、用户也未明确要求时把验证码塞进原生轮次。请求体 `mcp_bearer` 与 `feishu_send_direct` 一样；无效则失败关闭，不退回请求头。`still_valid` 不刷新，向用户重复同一组码。`replace_owner` 只在 Grok Bot 里明确提出更换时才传 true，不从飞书发起。飞书入站打醒的那一轮不要调用这个工具，改看 `owner_bind`。单聊里只含这 6 位数字的入站由中转消化，不派发。群里发码不绑定，但可以触发上面的信封提醒。飞书出站若正文含当前开放验证码，中转会去掉这组数字再发剩余内容；去不掉或去掉后没有可读内容则不发。

这次没有对生产执行迁移，也没有改 Worker binding 数量。生产要建表时，由操作者用 Cloudflare D1 HTTP query API，一次一条语句：

`POST /accounts/{account_id}/d1/database/{database_id}/query`

请求体 `{ "sql": "<一条语句>" }`。按下面顺序各调用一次，不要把两条并进同一次请求，不要 `wrangler d1 migrations apply --remote`，不要 `wrangler deploy`。

1. `worker/migrations/0010_binding_owner.sql` 里的 `CREATE TABLE binding_owner ...`
2. `worker/migrations/0011_binding_owner_challenge.sql` 里的 `CREATE TABLE binding_owner_challenge ...`
3. `worker/migrations/0012_tasklist_patrol_snapshot.sql` 里的两条语句：先 `CREATE TABLE tasklist_patrol_snapshot ...`，再 `CREATE INDEX ... idx_tasklist_patrol_list ...`

不要把真实 `open_id`、真实 MCP Bearer 或真实验证码写进 SQL 或日志。建表本身不改变四个发送开关、observability、logpush 或 cron。