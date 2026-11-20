# Manual acceptance steps (no live Feishu in CI)

## A. Mocked automated gate (required before any live step)

```bash
cd feishu-grokbot-bridge
npm ci
npm test
```

Expected: all Vitest cases pass; no network required.

## B. Local relay dry-run

```bash
RELAY_DRY_RUN=true RELAY_HTTP_PORT=8780 npm start
curl -s localhost:8780/healthz
```

Expected JSON includes `"dryRun":true`.

## C. First real Grok webhook → MCP callback (operator, staged)

**Preconditions:** `RELAY_DRY_RUN=false`, valid `PILOT_GROK_*`, Feishu secrets configured, relay reachable from Cursor MCP egress.

1. Start relay with `RELAY_DRY_RUN=false`.
2. Configure Grok Bot routine webhook + MCP connection to this relay (`feishu_send_reply`).
3. POST a synthetic Feishu-shaped payload through the relay *test hook* (future) or deliver a real Feishu event to `/feishu/pilot-jiang-sicheng/events` in a **dedicated pilot chat only** (operator-approved).
4. Confirm Grok routine run appears in Run history (HTTP 200 on dispatch).
5. Invoke `feishu_send_reply` from the routine with the issued `relay_capability`.
6. Confirm exactly one Feishu reply in the pilot chat (check idempotency by repeating step 5 with same `idempotency_key`).

**Not proven in this repository run:** steps 3–6 without live credentials and operator approval. Do not claim E2E success without run IDs and chat screenshots.

## D. What remains blocked on this VM

- SiCheYang GitHub App token for commit attribution (see README).
- Live Feishu / Grok credentials (intentionally omitted).
- Verification that account-level MCP hides tools per Bot (platform behavior; treat as unresolved).