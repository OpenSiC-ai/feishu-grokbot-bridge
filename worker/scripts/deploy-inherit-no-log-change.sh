#!/usr/bin/env bash
# Upload a Worker version and deploy it without PATCHing script-settings.
# Wrangler 4.166 `wrangler deploy` is not used: on the versions path it always
# PATCHes /script-settings with observability = config.observability ?? {enabled:false}.
# Omitting [observability] therefore still writes {enabled:false}. Production is
# observability=null and logpush=false. This script never sends those fields.
#
# This file does not deploy by itself. The operator must set CONFIRM_DEPLOY=yes.
# Do not print Cloudflare or Feishu secret values. The API token stays in the
# environment and is not written to disk here.
set -euo pipefail

if [[ "${CONFIRM_DEPLOY:-}" != "yes" ]]; then
  echo "Refusing to deploy. Set CONFIRM_DEPLOY=yes to upload and deploy." >&2
  exit 2
fi

: "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID}"
: "${CLOUDFLARE_API_TOKEN:?set CLOUDFLARE_API_TOKEN}"
MODULE=${1:?path to the built index.js}

SCRIPT_NAME=feishu-grokbot-relay-pilot
API="https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${SCRIPT_NAME}"

WORKDIR=$(mktemp -d)
trap 'rm -rf "$WORKDIR"' EXIT

curl -sS -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
  "${API}/settings" -o "${WORKDIR}/settings.json"

python3 - "$WORKDIR" <<'PY'
import json, sys
from pathlib import Path
work = Path(sys.argv[1])
payload = json.loads((work / "settings.json").read_text())
if not payload.get("success"):
    sys.stderr.write("settings GET failed\n")
    sys.exit(1)
result = payload.get("result") or {}
bindings = result.get("bindings") or []
names = []
for item in bindings:
    name = item.get("name")
    if not isinstance(name, str) or not name:
        sys.stderr.write("binding missing name\n")
        sys.exit(1)
    names.append(name)
expected = [
    "ENABLE_PILOT_SYNTHETIC_INGRESS",
    "PILOT_BINDING_ID",
    "PILOT_FEISHU_APP_ID",
    "PILOT_FEISHU_APP_SECRET",
    "PILOT_FEISHU_BOT_OPEN_ID",
    "PILOT_FEISHU_DOMAIN",
    "PILOT_FEISHU_ENCRYPT_KEY",
    "PILOT_FEISHU_VERIFICATION_TOKEN",
    "PILOT_GROK_BOT_ID",
    "PILOT_GROK_WEBHOOK_BEARER",
    "PILOT_GROK_WEBHOOK_URL",
    "RELAY_CAPABILITY_TTL_MS",
    "RELAY_DB",
    "RELAY_DEDUP_TTL_MS",
    "RELAY_DRY_RUN",
    "RELAY_FEISHU_EGRESS_LIVE",
    "RELAY_GROK_DISPATCH_LIVE",
    "RELAY_MCP_HTTP_BEARER",
]
allowed_extra = {"RELAY_LIVE_UNTIL_MS"}
live = set(names)
required = set(expected)
if not required.issubset(live) or not live.issubset(required | allowed_extra):
    sys.stderr.write("binding names differ from the 18 names this repo expects\n")
    for name in sorted(names):
        sys.stderr.write(f"live {name}\n")
    sys.exit(1)
metadata = {
    "main_module": "index.js",
    "compatibility_date": "2025-10-11",
    "compatibility_flags": ["nodejs_compat"],
    "bindings": [{"type": "inherit", "name": name} for name in names],
}
# observability and logpush are intentionally absent
(work / "metadata.json").write_text(json.dumps(metadata))
sys.stderr.write(f"inheriting {len(names)} bindings\n")
PY

curl -sS -X POST \
  -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
  -F "metadata=@${WORKDIR}/metadata.json;type=application/json" \
  -F "index.js=@${MODULE};type=application/javascript+module" \
  "${API}/versions?bindings_inherit=strict" \
  -o "${WORKDIR}/version.json"

VERSION_ID=$(python3 - "$WORKDIR/version.json" <<'PY'
import json, sys
payload = json.load(open(sys.argv[1]))
if not payload.get("success"):
    sys.stderr.write("version upload failed\n")
    sys.exit(1)
print(payload["result"]["id"])
PY
)

python3 - "$VERSION_ID" > "${WORKDIR}/deployment.json" <<'PY'
import json, sys
print(json.dumps({
    "strategy": "percentage",
    "versions": [{"version_id": sys.argv[1], "percentage": 100}],
}))
PY

curl -sS -X POST \
  -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
  -H "Content-Type: application/json" \
  --data-binary @"${WORKDIR}/deployment.json" \
  "${API}/deployments" \
  -o "${WORKDIR}/deploy.json"

python3 - "$WORKDIR/deploy.json" "$VERSION_ID" <<'PY'
import json, sys
payload = json.load(open(sys.argv[1]))
if not payload.get("success"):
    sys.stderr.write("deployment create failed\n")
    sys.exit(1)
print("deployed version", sys.argv[2])
PY
