#!/usr/bin/env bash
# The previous copy of this file hardcoded the pilot's 18 binding names and
# only allowed RELAY_LIVE_UNTIL_MS. That list is not the deploy tool.
# pilot-update now inherits every name returned by GET /settings.
# Optional plain text is RELAY_LIVE_UNTIL_MS and RELAY_BINDINGS_JSON.
# init is a separate mode and does not copy the pilot binding list.
exec "$(cd "$(dirname "$0")/../.." && pwd)/connector/deploy-worker.sh" "$@"
