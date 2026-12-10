#!/usr/bin/env bash
# Operator aid for an existing pilot cutover. A new install follows
# docs/install/01-cloudflare.md and does not use init in place of that guide.
# pilot-update inherits every binding name from GET /settings.
# Optional plain text: RELAY_LIVE_UNTIL_MS and RELAY_BINDINGS_JSON only.
# init is the first create, only while the script does not exist.
# POST .../versions cannot create that script. Official note:
# https://developers.cloudflare.com/workers/versions-and-deployments/deployment-management/
# The stable first upload is PUT /accounts/{account_id}/workers/scripts/{script_name}
# https://developers.cloudflare.com/workers/platform/infrastructure-as-code/
# That PUT implicitly creates a version and deployment. This script does not
# PATCH script-settings and does not send observability or logpush.
# Do not use wrangler deploy.
# Bind RELAY_DB, apply schema, and secret put only after the script exists.
# Later code updates use pilot-update.
set -euo pipefail

MODE=${1:-pilot-update}
MODULE=${2:-}

if [[ "$MODE" != "pilot-update" && "$MODE" != "init" ]]; then
  echo "mode must be pilot-update or init" >&2
  exit 2
fi

SCRIPT_NAME=${SCRIPT_NAME:-feishu-grokbot-relay-pilot}
WORKDIR=$(mktemp -d)
trap 'rm -rf "$WORKDIR"' EXIT

if [[ "$MODE" == "init" && -n "${SETTINGS_FIXTURE:-}" ]]; then
  python3 - "$SETTINGS_FIXTURE" <<'PY'
import json, sys
payload = json.load(open(sys.argv[1]))
if payload.get("success"):
    sys.stderr.write("init_refused_script_exists\n")
    sys.exit(2)
PY
fi

if [[ -n "${SETTINGS_FIXTURE:-}" && "$MODE" == "pilot-update" ]]; then
  cp "${SETTINGS_FIXTURE}" "${WORKDIR}/settings.json"
elif [[ "$MODE" == "pilot-update" ]]; then
  : "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID}"
  : "${CLOUDFLARE_API_TOKEN:?set CLOUDFLARE_API_TOKEN}"
  curl -sS -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
    "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${SCRIPT_NAME}/settings" \
    -o "${WORKDIR}/settings.json"
else
  printf '%s\n' '{"success":true,"result":{"bindings":[]}}' > "${WORKDIR}/settings.json"
fi

export DEPLOY_MODE="$MODE"
node "$(dirname "$0")/apply-plan.mjs" "${WORKDIR}/settings.json" "${WORKDIR}/metadata.json"

if [[ "${CONFIRM_DEPLOY:-}" != "yes" ]]; then
  echo "plan_only inherit_without_upload"
  echo "api_called=false"
  if [[ "$MODE" == "init" ]]; then
    echo "first_create_api=PUT"
    echo "versions_upload_cannot_create_missing_script=true"
    echo "init_does_not_bind_d1_or_secrets"
    echo "switches_closed=true"
    echo "script_existence_api_checked=false"
  fi
  exit 0
fi
if [[ -z "$MODULE" || ! -f "$MODULE" ]]; then
  echo "CONFIRM_DEPLOY=yes requires a module path" >&2
  exit 2
fi
: "${CLOUDFLARE_API_TOKEN:?}"
: "${CLOUDFLARE_ACCOUNT_ID:?}"
API="https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${SCRIPT_NAME}"
if [[ "$MODE" == "init" ]]; then
  curl -sS -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
    "${API}/settings" -o "${WORKDIR}/live-settings.json"
  python3 - "${WORKDIR}/live-settings.json" <<'PY'
import json, sys
payload = json.load(open(sys.argv[1]))
if payload.get("success"):
    sys.stderr.write("init_refused_script_exists\n")
    sys.exit(2)
sys.stderr.write("script_absent\n")
PY
  curl -sS -X PUT \
    -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
    -F "metadata=@${WORKDIR}/metadata.json;type=application/json" \
    -F "index.js=@${MODULE};type=application/javascript+module" \
    "${API}" \
    -o "${WORKDIR}/put.json"
  python3 -c 'import json,sys; p=json.load(open(sys.argv[1])); assert p.get("success")' "${WORKDIR}/put.json"
  echo "created_script_without_script_settings_patch"
  exit 0
fi
curl -sS -X POST \
  -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
  -F "metadata=@${WORKDIR}/metadata.json;type=application/json" \
  -F "index.js=@${MODULE};type=application/javascript+module" \
  "${API}/versions?bindings_inherit=strict" \
  -o "${WORKDIR}/version.json"
VERSION_ID=$(python3 -c 'import json,sys; p=json.load(open(sys.argv[1])); assert p.get("success"); print(p["result"]["id"])' "${WORKDIR}/version.json")
curl -sS -X POST \
  -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
  -H "Content-Type: application/json" \
  --data-binary "{\"strategy\":\"percentage\",\"versions\":[{\"version_id\":\"${VERSION_ID}\",\"percentage\":100}]}" \
  "${API}/deployments" \
  -o "${WORKDIR}/deploy.json"
python3 -c 'import json,sys; p=json.load(open(sys.argv[1])); assert p.get("success")' "${WORKDIR}/deploy.json"
echo "deployed version ${VERSION_ID}"
