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

- `feishu_send_reply(relay_capability, text)` — bearer does **not** prove which Grok Bot called. With egress off, the tool records a dry-run and does not call Feishu.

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

## Code-only redeploy (do not reset vars or secrets)

Production plaintext vars and secrets are already set. `wrangler deploy` **deletes vars** unless `--keep-vars` is passed. Secrets are not deleted by deploy, but this repo must not contain their values.

Use `worker/wrangler.pilot-deploy.toml` only. It names the live D1 id and has **no** `[vars]` and **no** secrets. It also has no routes, so it does not change `feishu-pilot.opensic.ai` or email DNS.

```bash
cd worker
npx wrangler deploy --config wrangler.pilot-deploy.toml --keep-vars
```

Do not deploy `wrangler.toml` as-is: its `database_id` is still `REPLACE_WITH_D1_UUID` and its `[vars]` are the safe placeholders, which would overwrite the live app id and the four safety flags.

## Out of scope (pilot)

- Deploying this tree or pointing a real Feishu app at the route (see `docs/PRE_APP_CHECKLIST_ZH.md`)
- Live Feishu message send (`im.message.create` is still unwired)
- Multi-tenant / production SLA
- Cross-Bot MCP identity isolation