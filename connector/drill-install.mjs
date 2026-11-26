#!/usr/bin/env node
/** Offline install drill. No network, no production credentials. */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderPairing, validateConnector } from "./validate-connector.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const example = readFileSync(path.join(root, "example.connector.json"), "utf8");
const exampleErrors = validateConnector(example);
const filled = renderPairing([
  {
    binding_id: "user-alpha",
    grok_bot_id: "11111111-1111-4111-8111-111111111111",
    feishu_app_id: "cli_userappone",
    feishu_domain: "https://open.feishu.cn",
    bot_open_id: "ou_userbotone",
    event_path: "/feishu/user-alpha/events",
    secret_env: {
      app_secret: "USER_ALPHA_FEISHU_APP_SECRET",
      encrypt_key: "USER_ALPHA_FEISHU_ENCRYPT_KEY",
      verification_token: "USER_ALPHA_FEISHU_VERIFICATION_TOKEN",
      grok_webhook_url: "USER_ALPHA_GROK_WEBHOOK_URL",
      grok_webhook_bearer: "USER_ALPHA_GROK_WEBHOOK_BEARER",
    },
  },
]);
const bad = {
  schema: "opensic.feishu_connector/v1",
  bindings: [
    {
      binding_id: "example-bad",
      grok_bot_id: "00000000-0000-4000-8000-0000000000bb",
      feishu_app_id: "cli_examplebad",
      feishu_domain: "https://open.feishu.cn",
      bot_open_id: "ou_examplebad",
      event_path: "/feishu/example-bad/events",
      app_secret: "supersecretvalue",
      secret_env: { app_secret: "not-an-env-name" },
    },
  ],
};
const badErrors = validateConnector(JSON.stringify(bad));
const copied = renderPairing([
  {
    binding_id: "pilot-jiang-sicheng",
    grok_bot_id: "3d97dad9-8a42-4cce-8c47-45d2bb72906d",
    feishu_app_id: "cli_userappone",
    feishu_domain: "https://open.feishu.cn",
    bot_open_id: "ou_userbotone",
    event_path: "/feishu/pilot-jiang-sicheng/events",
    secret_env: {
      app_secret: "USER_ALPHA_FEISHU_APP_SECRET",
      encrypt_key: "USER_ALPHA_FEISHU_ENCRYPT_KEY",
      verification_token: "USER_ALPHA_FEISHU_VERIFICATION_TOKEN",
      grok_webhook_url: "USER_ALPHA_GROK_WEBHOOK_URL",
      grok_webhook_bearer: "USER_ALPHA_GROK_WEBHOOK_BEARER",
    },
  },
]);
const ok =
  exampleErrors.includes("unreplaced_placeholder") &&
  !example.includes("3d97dad9-8a42-4cce-8c47-45d2bb72906d") &&
  !example.includes("pilot-jiang-sicheng") &&
  copied.errors.includes("copied_pilot_identity") &&
  filled.ok &&
  badErrors.includes("secret_value");
const report = {
  drill: "connector_install_mock",
  real_account_config_verified: false,
  platform_plugin_install: false,
  template_unreplaced: exampleErrors.includes("unreplaced_placeholder"),
  copied_pilot_rejected: copied.errors.includes("copied_pilot_identity"),
  filled_pairing_ok: filled.ok,
  example_errors: exampleErrors,
  bad_secret_rejected: badErrors.includes("secret_value"),
  ok,
};
const dir = mkdtempSync(path.join(tmpdir(), "opensic-connector-drill-"));
const out = path.join(dir, "result.json");
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ ...report, result_file: out }));
if (!ok) process.exit(1);
