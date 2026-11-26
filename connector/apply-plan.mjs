#!/usr/bin/env node
/** Read a settings JSON file and write version metadata. Prints names and counts only. */
import { readFileSync, writeFileSync } from "node:fs";
import { planDeploy } from "./plan-deploy.mjs";

const settingsPath = process.argv[2];
const outPath = process.argv[3];
if (!settingsPath || !outPath) {
  console.error("usage: node apply-plan.mjs <settings.json> <metadata.json>");
  process.exit(2);
}
const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
if (!settings.success) {
  console.error("settings GET failed");
  process.exit(1);
}
const existing = (settings.result?.bindings ?? []).map((item) => ({ name: item.name, type: item.type }));
const additions = {};
if (process.env.RELAY_LIVE_UNTIL_MS) additions.RELAY_LIVE_UNTIL_MS = process.env.RELAY_LIVE_UNTIL_MS;
if (process.env.RELAY_BINDINGS_JSON) additions.RELAY_BINDINGS_JSON = process.env.RELAY_BINDINGS_JSON;
const plan = planDeploy({ mode: process.env.DEPLOY_MODE, existingBindings: existing, additions });
if (!plan.ok) {
  console.error("plan rejected");
  for (const error of plan.errors) console.error(error);
  process.exit(1);
}
writeFileSync(outPath, JSON.stringify(plan.metadata));
console.error(
  `plan mode=${plan.mode} inherit=${plan.preserved_inherit.length} plain_text=${plan.plain_text_names.join(",") || "-"} absent_baseline=${plan.absent_baseline.join(",") || "-"}`
);
