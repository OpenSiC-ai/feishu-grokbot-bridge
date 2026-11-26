/**
 * Build Cloudflare Workers version metadata without wrangler deploy.
 * Official upload: POST /accounts/{account_id}/workers/scripts/{script_name}/versions?bindings_inherit=strict
 * https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/versions/methods/create/
 * Observability and logpush are script settings, not version bindings. This planner never emits them.
 * PATCH /script-settings is intentionally not planned. Wrangler 4.166 does that patch and would change observability.
 */
import { validateConnector } from "./validate-connector.mjs";

export const OPTIONAL_PLAIN_TEXT = ["RELAY_LIVE_UNTIL_MS", "RELAY_BINDINGS_JSON"];

/** Names seen on the current pilot. Used only to report what a settings payload did not include. Never used to delete or invent bindings. */
export const PILOT_BASELINE_NAMES = [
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
];

const LIVE_UNTIL_RE = /^[1-9][0-9]{12}$/;

export function planDeploy({ mode, existingBindings, additions }) {
  if (mode !== "pilot-update" && mode !== "init") {
    return { ok: false, errors: ["mode"] };
  }
  const existing = [];
  for (const item of existingBindings ?? []) {
    if (!item || typeof item.name !== "string" || !item.name) return { ok: false, errors: ["binding_name"] };
    existing.push(item.name);
  }
  const bindings = existing.map((name) => ({ type: "inherit", name }));
  const errors = [];
  const plainTextNames = [];

  if (additions && typeof additions === "object") {
    for (const key of Object.keys(additions)) {
      if (!OPTIONAL_PLAIN_TEXT.includes(key)) errors.push(`addition_not_allowed:${key}`);
    }
    if (additions.RELAY_LIVE_UNTIL_MS !== undefined) {
      if (typeof additions.RELAY_LIVE_UNTIL_MS !== "string" || !LIVE_UNTIL_RE.test(additions.RELAY_LIVE_UNTIL_MS)) {
        errors.push("live_until_invalid");
      } else {
        upsert(bindings, "RELAY_LIVE_UNTIL_MS", additions.RELAY_LIVE_UNTIL_MS);
        plainTextNames.push("RELAY_LIVE_UNTIL_MS");
      }
    }
    if (additions.RELAY_BINDINGS_JSON !== undefined) {
      if (typeof additions.RELAY_BINDINGS_JSON !== "string") {
        errors.push("bindings_json_invalid");
      } else {
        const connectorErrors = validateConnector(additions.RELAY_BINDINGS_JSON);
        if (connectorErrors.length) errors.push(...connectorErrors.map((item) => `bindings_json:${item}`));
        else {
          upsert(bindings, "RELAY_BINDINGS_JSON", additions.RELAY_BINDINGS_JSON);
          plainTextNames.push("RELAY_BINDINGS_JSON");
        }
      }
    }
  }

  if (mode === "init") {
    for (const [name, text] of Object.entries({
      RELAY_DRY_RUN: "true",
      RELAY_GROK_DISPATCH_LIVE: "false",
      RELAY_FEISHU_EGRESS_LIVE: "false",
      ENABLE_PILOT_SYNTHETIC_INGRESS: "false",
    })) {
      if (!bindings.some((item) => item.name === name)) {
        bindings.push({ type: "plain_text", name, text });
        plainTextNames.push(name);
      }
    }
  }

  if (errors.length) return { ok: false, errors };

  const names = bindings.map((item) => item.name);
  for (const name of existing) {
    if (!names.includes(name)) return { ok: false, errors: ["dropped_existing_binding"] };
  }
  const metadata = {
    main_module: "index.js",
    compatibility_date: "2025-10-11",
    compatibility_flags: ["nodejs_compat"],
    bindings,
  };
  if ("observability" in metadata || "logpush" in metadata) {
    return { ok: false, errors: ["log_settings_present"] };
  }
  return {
    ok: true,
    mode,
    metadata,
    preserved_inherit: bindings.filter((item) => item.type === "inherit").map((item) => item.name),
    plain_text_names: plainTextNames,
    absent_baseline: mode === "pilot-update" ? PILOT_BASELINE_NAMES.filter((name) => !existing.includes(name)) : [],
    does_not_send: ["observability", "logpush"],
    secret_values_included: false,
    manual_not_bound: mode === "init" ? ["RELAY_DB", "secrets"] : [],
  };
}

function upsert(bindings, name, text) {
  const index = bindings.findIndex((item) => item.name === name);
  const next = { type: "plain_text", name, text };
  if (index >= 0) bindings[index] = next;
  else bindings.push(next);
}
