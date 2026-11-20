# feishu-grokbot-bridge

Bidirectional relay prototype between **Feishu application bots** and **real Grok Bot webhook routines** (not the xAI model API).

Pilot Grok Bot: **Jiang SiCheng** (`3d97dad9-8a42-4cce-8c47-45d2bb72906d`). Product owner: SiChe Yang.

## Vertical slice (v0.1)

```text
Feishu im.message.receive_v1
  → relay verifies event (official Node SDK)
  → dedupe by message_id
  → POST Grok routine webhook (Bearer JSON body + relay_capability)
Grok routine turn
  → MCP tool feishu_send_reply(relay_capability, text)
  → relay sends Feishu im.message.create (same chat, dry-run safe)
```

## Quick start (safe / no-send)

```bash
npm ci
npm test
RELAY_DRY_RUN=true npm run dev
```

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md), [docs/SECURITY.md](docs/SECURITY.md), [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md).

## Inspected repository state

Initial clone contained **only** this title line in README (`f735a8e Initial commit`). No prior implementation to preserve.

## Remaining real-world blockers

- Live credentials (Feishu + Grok routine webhook) not on this VM.
- Account-level MCP visibility across Bots — **unverified**; see SECURITY.md.
- Durable multi-instance store not implemented (in-memory only).
- No E2E proof without operator-run acceptance §C in ACCEPTANCE.md.