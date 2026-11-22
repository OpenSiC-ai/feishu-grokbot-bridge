#!/usr/bin/env node
/** Offline checks that use only files next to this script. No repo path. No network. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { planLifecycle } from "./lifecycle.mjs";
import { PILOT_BASELINE_NAMES, planDeploy } from "./plan-deploy.mjs";
import { validateConnector } from "./validate-connector.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const packagedExample = path.join(here, "..", "examples", "two-bindings.connector.json");
const examplePath = existsSync(packagedExample) ? packagedExample : path.join(here, "example.connector.json");
const example = readFileSync(examplePath, "utf8");
const exampleErrors = validateConnector(example);
const sameBot = JSON.parse(example);
sameBot.bindings[1].grok_bot_id = sameBot.bindings[0].grok_bot_id;
const sameBotErrors = validateConnector(JSON.stringify(sameBot));
const badErrors = validateConnector(
  JSON.stringify({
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
        secret_env: { app_secret: "PILOT_FEISHU_APP_SECRET" },
      },
    ],
  })
);

const pilot = [
  "RELAY_DB",
  "RELAY_MCP_HTTP_BEARER",
  "RELAY_DRY_RUN",
  "RELAY_GROK_DISPATCH_LIVE",
  "RELAY_FEISHU_EGRESS_LIVE",
  "ENABLE_PILOT_SYNTHETIC_INGRESS",
].map((name) => ({ name, type: "plain_text" }));
const keep = planDeploy({ mode: "pilot-update", existingBindings: pilot, additions: {} });
const added = planDeploy({
  mode: "pilot-update",
  existingBindings: pilot,
  additions: { RELAY_LIVE_UNTIL_MS: "4102444800000", RELAY_BINDINGS_JSON: example },
});
const rejected = planDeploy({
  mode: "pilot-update",
  existingBindings: pilot,
  additions: { RELAY_BINDINGS_JSON: JSON.stringify({ bindings: [{ app_secret: "supersecretvalue" }] }) },
});
const init = planDeploy({ mode: "init", existingBindings: [], additions: { RELAY_BINDINGS_JSON: example } });

const withExtra = [
  ...pilot.filter((item) => item.name !== "RELAY_DB"),
  { name: "CUSTOM_OPERATOR_FLAG", type: "plain_text" },
];
const missing = planDeploy({ mode: "pilot-update", existingBindings: withExtra, additions: {} });
const preserved =
  keep.ok && pilot.every((item) => keep.metadata.bindings.some((binding) => binding.name === item.name && binding.type === "inherit"));
const missingKeepsOthers =
  missing.ok &&
  missing.absent_baseline.includes("RELAY_DB") &&
  !missing.metadata.bindings.some((binding) => binding.name === "RELAY_DB") &&
  missing.metadata.bindings.some((binding) => binding.name === "CUSTOM_OPERATOR_FLAG" && binding.type === "inherit");
const secretAddition = planDeploy({
  mode: "pilot-update",
  existingBindings: pilot,
  additions: { PILOT_FEISHU_APP_SECRET: "not-a-value-we-will-print" },
});

const fixtureDir = mkdtempSync(path.join(tmpdir(), "opensic-settings-"));
const fixturePath = path.join(fixtureDir, "settings.json");
writeFileSync(
  fixturePath,
  JSON.stringify({
    success: true,
    result: {
      bindings: PILOT_BASELINE_NAMES.map((name) => ({ name, type: name === "RELAY_DB" ? "d1" : "secret_text" })),
    },
  })
);
const existsDir = mkdtempSync(path.join(tmpdir(), "opensic-exists-"));
const existsPath = path.join(existsDir, "settings.json");
writeFileSync(existsPath, JSON.stringify({ success: true, result: { bindings: [{ name: "RELAY_DRY_RUN", type: "plain_text" }] } }));
let initRefusedWhenPresent = false;
try {
  execFileSync("bash", [path.join(here, "deploy-worker.sh"), "init"], {
    cwd: here,
    encoding: "utf8",
    env: { ...process.env, SETTINGS_FIXTURE: existsPath, CONFIRM_DEPLOY: "" },
  });
} catch (error) {
  initRefusedWhenPresent = String(error.stderr || "").includes("init_refused_script_exists");
}
const initShell = execFileSync("bash", [path.join(here, "deploy-worker.sh"), "init"], {
  cwd: here,
  encoding: "utf8",
  env: { ...process.env, CONFIRM_DEPLOY: "", RELAY_LIVE_UNTIL_MS: "", RELAY_BINDINGS_JSON: "" },
});
const schemaCandidates = [
  path.join(here, "..", "schema", "0001_relay_schema.sql"),
  path.join(here, "..", "worker", "migrations", "0001_relay_schema.sql"),
];
const schemaPath = schemaCandidates.find((candidate) => existsSync(candidate));
const schemaSql = schemaPath ? readFileSync(schemaPath, "utf8") : "";
const isolatePath = path.join(here, "isolate-turns.mjs");
let isolateReport = null;
if (existsSync(isolatePath)) {
  isolateReport = JSON.parse(execFileSync("node", [isolatePath], { cwd: here, encoding: "utf8" }));
}
const shell = execFileSync("bash", [path.join(here, "deploy-worker.sh"), "pilot-update"], {
  cwd: here,
  encoding: "utf8",
  env: {
    ...process.env,
    SETTINGS_FIXTURE: fixturePath,
    CONFIRM_DEPLOY: "",
    RELAY_LIVE_UNTIL_MS: "",
    RELAY_BINDINGS_JSON: "",
  },
});
const additionKeeps =
  added.ok &&
  pilot.every((item) => added.metadata.bindings.some((binding) => binding.name === item.name)) &&
  added.metadata.bindings.some((binding) => binding.name === "RELAY_LIVE_UNTIL_MS" && binding.type === "plain_text") &&
  added.metadata.bindings.some((binding) => binding.name === "RELAY_BINDINGS_JSON" && binding.type === "plain_text") &&
  !("observability" in added.metadata) &&
  !("logpush" in added.metadata);
const noSecretLeak = JSON.stringify(added.ok ? added.plain_text_names : []).indexOf("supersecret") === -1;

const report = {
  example_errors: exampleErrors,
  same_grok_bot_allowed: sameBotErrors.length === 0,
  bad_secret_rejected: badErrors.includes("secret_value"),
  pilot_bindings_preserved: preserved,
  missing_binding_does_not_delete_others: missingKeepsOthers,
  secret_addition_rejected: secretAddition.ok === false,
  shell_plan_only: shell.includes("plan_only"),
  plain_text_names_have_no_secret_marker: noSecretLeak,
  optional_bindings_added_without_dropping: additionKeeps,
  secret_json_rejected: rejected.ok === false,
  init_does_not_include_secret_values: init.ok && !JSON.stringify(init.metadata).includes("supersecret"),
  init_does_not_bind_d1:
    init.ok &&
    init.manual_not_bound.includes("RELAY_DB") &&
    !init.metadata.bindings.some((binding) => binding.name === "RELAY_DB" || binding.type === "d1") &&
    initShell.includes("init_does_not_bind_d1_or_secrets"),
  schema_sql_present: schemaSql.includes("conversation_turns") && schemaSql.includes("capabilities"),
  secret_before_create_rejected: planLifecycle(["secret_put"]).error === "before_create",
  bind_before_create_rejected: planLifecycle(["bind_d1"]).error === "before_create",
  schema_before_create_rejected: planLifecycle(["apply_schema"]).error === "before_create",
  pilot_update_before_create_rejected: planLifecycle(["pilot_update"]).error === "before_create",
  lifecycle_create_then_configure: (() => {
    const planned = planLifecycle(["create_script", "bind_d1", "apply_schema", "secret_put", "pilot_update"]);
    const created = planned.trace[0];
    return (
      planned.ok &&
      planned.api_called === false &&
      created.api.startsWith("PUT ") &&
      created.versions_api === false &&
      created.sends_observability === false &&
      created.switches_closed === true &&
      initShell.includes("first_create_api=PUT") &&
      initShell.includes("versions_upload_cannot_create_missing_script=true") &&
      initShell.includes("api_called=false") &&
      initRefusedWhenPresent
    );
  })(),
  isolate_turns_ok: isolateReport === null ? true : isolateReport.ok === true && isolateReport.grok_native_context_verified === false,
  real_account_config_verified: false,
  grok_native_context_verified: false,
  platform_plugin_install: false,
};
const ok = Object.entries(report)
  .filter(([key]) => key.endsWith("_verified") || key === "platform_plugin_install")
  .every(([, value]) => value === false) &&
  report.example_errors.length === 0 &&
  report.same_grok_bot_allowed &&
  report.bad_secret_rejected &&
  report.pilot_bindings_preserved &&
  report.missing_binding_does_not_delete_others &&
  report.secret_addition_rejected &&
  report.shell_plan_only &&
  report.plain_text_names_have_no_secret_marker &&
  report.optional_bindings_added_without_dropping &&
  report.secret_json_rejected &&
  report.init_does_not_include_secret_values &&
  report.init_does_not_bind_d1 &&
  report.schema_sql_present &&
  report.isolate_turns_ok &&
  report.secret_before_create_rejected &&
  report.bind_before_create_rejected &&
  report.schema_before_create_rejected &&
  report.pilot_update_before_create_rejected &&
  report.lifecycle_create_then_configure;
console.log(JSON.stringify({ ...report, ok }));
if (!ok) process.exit(1);
