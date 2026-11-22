#!/usr/bin/env node
/** Offline install drill. No network, no production credentials. */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateConnector } from "./validate-connector.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const example = readFileSync(path.join(root, "example.connector.json"), "utf8");
const exampleErrors = validateConnector(example);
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
const ok = exampleErrors.length === 0 && badErrors.includes("secret_value");
const report = {
  drill: "connector_install_mock",
  real_account_config_verified: false,
  example_errors: exampleErrors,
  bad_secret_rejected: badErrors.includes("secret_value"),
  ok,
};
const dir = mkdtempSync(path.join(tmpdir(), "opensic-connector-drill-"));
const out = path.join(dir, "result.json");
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ ...report, result_file: out }));
if (!ok) process.exit(1);
