#!/usr/bin/env node
/**
 * Offline connector file check. No network. No secret values allowed.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const BINDING_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const APP_ID_RE = /^cli_[A-Za-z0-9]{4,64}$/;
const BOT_OPEN_ID_RE = /^ou_[A-Za-z0-9]{4,64}$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{2,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET_KEYS = new Set([
  "app_secret",
  "encrypt_key",
  "verification_token",
  "webhook_bearer",
  "webhook_url",
  "token",
  "secret",
  "password",
]);

export function validateConnector(raw) {
  const errors = [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return ["json_invalid"];
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.bindings) || parsed.bindings.length === 0) {
    return ["bindings_required"];
  }
  const ids = new Set();
  const apps = new Set();
  for (const row of parsed.bindings) {
    if (!row || typeof row !== "object") {
      errors.push("binding_invalid");
      continue;
    }
    if (typeof row.binding_id !== "string" || !BINDING_ID_RE.test(row.binding_id)) errors.push("binding_id");
    if (typeof row.grok_bot_id !== "string" || !UUID_RE.test(row.grok_bot_id)) errors.push("grok_bot_id");
    if (typeof row.feishu_app_id !== "string" || !APP_ID_RE.test(row.feishu_app_id)) errors.push("feishu_app_id");
    if (row.feishu_domain !== "https://open.feishu.cn" && row.feishu_domain !== "https://open.larksuite.com") {
      errors.push("feishu_domain");
    }
    if (typeof row.bot_open_id !== "string" || !BOT_OPEN_ID_RE.test(row.bot_open_id)) errors.push("bot_open_id");
    if (typeof row.event_path !== "string" || row.event_path !== `/feishu/${row.binding_id}/events`) {
      errors.push("event_path");
    }
    if (ids.has(row.binding_id) || apps.has(row.feishu_app_id)) {
      errors.push("binding_not_isolated");
    }
    ids.add(row.binding_id);
    apps.add(row.feishu_app_id);
    walk(row, errors);
    const secretEnv = row.secret_env;
    if (!secretEnv || typeof secretEnv !== "object") {
      errors.push("secret_env");
      continue;
    }
    for (const [key, value] of Object.entries(secretEnv)) {
      if (!ENV_NAME_RE.test(String(value))) errors.push(`secret_env_${key}`);
    }
  }
  return errors;
}

function walk(value, errors, key = "") {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, errors);
    return;
  }
  if (!value || typeof value !== "object") {
    if (typeof value === "string" && SECRET_KEYS.has(key) && !ENV_NAME_RE.test(value)) {
      errors.push("secret_value");
    }
    return;
  }
  for (const [childKey, childValue] of Object.entries(value)) {
    if (childKey === "secret_env") continue;
    if (typeof childValue === "string" && SECRET_KEYS.has(childKey) && !ENV_NAME_RE.test(childValue)) {
      errors.push("secret_value");
    }
    walk(childValue, errors, childKey);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: node connector/validate-connector.mjs <file.json>");
    process.exit(2);
  }
  const errors = validateConnector(readFileSync(file, "utf8"));
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  console.log("connector_ok");
}
