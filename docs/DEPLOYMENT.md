# Deployment and configuration contract

## Components

| Process | Entry | Role |
| --- | --- | --- |
| Relay HTTP | `npm start` / `node dist/index.js` | Feishu event URLs + optional streamable HTTP MCP at `/mcp` |
| MCP stdio | `npm run relay:mcp-stdio` | Local Grok Bot MCP attachment without HTTP MCP |

## Required configuration

### Pilot binding (default when no `RELAY_BINDING_*` vars)

| Variable | Purpose |
| --- | --- |
| `PILOT_FEISHU_APP_ID` | Feishu app id |
| `PILOT_FEISHU_APP_SECRET` | Tenant token for reply API |
| `PILOT_FEISHU_VERIFICATION_TOKEN` | Event subscription verification |
| `PILOT_FEISHU_ENCRYPT_KEY` | Optional encrypt key |
| `PILOT_GROK_WEBHOOK_URL` | Grok routine POST URL |
| `PILOT_GROK_WEBHOOK_BEARER` | Routine bearer key |

Built-in metadata: `bindingId=pilot-jiang-sicheng`, `grokBotId=3d97dad9-8a42-4cce-8c47-45d2bb72906d`.

### Safety

| Variable | Default | Meaning |
| --- | --- | --- |
| `RELAY_DRY_RUN` | `true` | When true, no live Feishu send / Grok webhook POST |
| `RELAY_HTTP_PORT` | `8780` | Listen port |
| `RELAY_MCP_HTTP_BEARER` | unset | Optional transport auth for `/mcp` |
| `RELAY_CAPABILITY_TTL_MS` | 900000 | Capability lifetime |

## Feishu console

1. Event subscription → **Send to developer server**.
2. Request URL: `https://<relay-host>/feishu/pilot-jiang-sicheng/events`
3. Subscribe to `im.message.receive_v1`.
4. Match verification token / encrypt key to env vars.

Domain defaults to `https://open.feishu.cn` (China). Override per binding with `PILOT_FEISHU_DOMAIN` only if documented.

## Grok Bot routine prompt (sketch)

Parse webhook JSON fields `message.text`, `feishu.*`, and `relay_capability`. Use MCP tool `feishu_send_reply` with **only** `relay_capability` + `text` (and optional `idempotency_key`). Do not echo secrets.

Attach MCP: `https://<relay-host>/mcp` (HTTP) or stdio command `npm run relay:mcp-stdio` with `cwd` set to this repo.

## Build

```bash
npm ci
npm run build
npm test
RELAY_DRY_RUN=true npm start
```