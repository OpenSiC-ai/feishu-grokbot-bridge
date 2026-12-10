> Pilot-era acceptance notes, not the install path. New installs start at [docs/install/01-cloudflare.md](install/01-cloudflare.md).

# Minimal real pilot acceptance (Workers)

**Preconditions:** Wu deployed worker; secrets set; defaults `RELAY_DRY_RUN=false`, `RELAY_GROK_DISPATCH_LIVE=true`, `RELAY_FEISHU_EGRESS_LIVE=false`, `ENABLE_PILOT_SYNTHETIC_INGRESS=true` (pilot window only).

## A. Synthetic ingress → Grok → MCP (no Feishu API)

```bash
export WORKER_BASE="https://feishu-grokbot-relay-pilot.<subdomain>.workers.dev"
export RELAY_MCP_HTTP_BEARER='<from-secret>'

curl -sS -X POST "$WORKER_BASE/pilot/synthetic-ingress" \
  -H "Authorization: Bearer $RELAY_MCP_HTTP_BEARER" \
  -H 'content-type: application/json' \
  -d '{"message_id":"pilot_syn_accept_1","chat_id":"oc_pilot_syn_1","sender_open_id":"ou_pilot_syn_1","text":"pilot receipt"}'
```

Expect: `grok_dispatch_live: true`, `feishu_egress_live: false`, `action: dispatched`, `relay_capability` + `correlation_id`.

## B. Receipt poll

```bash
curl -sS "$WORKER_BASE/pilot/receipt/status?correlation_id=<from-A>" \
  -H "Authorization: Bearer $RELAY_MCP_HTTP_BEARER"
```

Do **not** pass `relay_capability` in the URL (`?capability=` returns 400 `capability_query_forbidden`).

Expect: `reply_completed: false` until MCP reply; response has `correlation_id` only — no raw capability token in JSON or logs.

## C. MCP `feishu_send_reply`

Point pilot Grok Bot MCP HTTP client at `$WORKER_BASE/mcp` with same bearer; call tool with `relay_capability` from step A.

Expect: JSON `ok: true`, `suppressed: feishu_egress_disabled` (or `dryRun: true`).

## D. Feishu event URL — code exists, not deployed

This branch implements Workers WebCrypto ingress on `POST /feishu/<binding>/events`.
The public pilot checked on 2026-11-21 still returned **501** / `feishu_live_ingress.status=not_in_pilot` because that deployment does not contain this code.

Do not save a Feishu request URL against the live host until this build is deployed and the secrets in `docs/PRE_APP_CHECKLIST_ZH.md` are set. Until then the route is either the old 501 or, on this build without secrets, **503 fail-closed**.

Feishu chat visibility is still out of scope: `RELAY_FEISHU_EGRESS_LIVE` defaults to false, and live send is not implemented.