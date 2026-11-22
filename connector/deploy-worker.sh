#!/usr/bin/env bash
# pilot-update inherits every binding name from GET /settings.
# Optional plain text: RELAY_LIVE_UNTIL_MS and RELAY_BINDINGS_JSON only.
# init creates a new worker's non-secret defaults. It does not create D1,
# bind RELAY_DB, apply schema, or upload secret values. Run it only on a
# worker that has no bindings yet. Later updates use pilot-update.
# Neither mode PATCHes script-settings, so observability and logpush are not sent.
# Do not use wrangler deploy.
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

if [[ -n "${SETTINGS_FIXTURE:-}" ]]; then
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
  if [[ "$MODE" == "init" ]]; then
    echo "init_does_not_bind_d1_or_secrets"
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
