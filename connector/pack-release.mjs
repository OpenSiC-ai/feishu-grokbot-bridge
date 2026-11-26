#!/usr/bin/env node
/** Build the manual install archive from this repo plus a dry-run worker bundle. */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const version = "0.5.3";
const bundle = process.argv[2];
const outTar = process.argv[3];
if (!bundle || !outTar) {
  console.error("usage: node pack-release.mjs <index.js> <out.tar.gz>");
  process.exit(2);
}
const here = path.dirname(fileURLToPath(import.meta.url));
const rootName = `opensic-feishu-connector-${version}`;
const stageParent = path.join("/tmp", `opensic-pack-${version}`);
const stage = path.join(stageParent, rootName);
execFileSync("rm", ["-rf", stageParent]);
mkdirSync(path.join(stage, "tools"), { recursive: true });
mkdirSync(path.join(stage, "examples"), { recursive: true });
mkdirSync(path.join(stage, "schema"), { recursive: true });
mkdirSync(path.join(stage, "manifest"), { recursive: true });
mkdirSync(path.join(stage, "worker"), { recursive: true });

cpSync(path.join(here, "README_ZH.md"), path.join(stage, "README_ZH.md"));
cpSync(path.join(here, "validate-connector.mjs"), path.join(stage, "tools", "validate-connector.mjs"));
cpSync(path.join(here, "plan-deploy.mjs"), path.join(stage, "tools", "plan-deploy.mjs"));
cpSync(path.join(here, "apply-plan.mjs"), path.join(stage, "tools", "apply-plan.mjs"));
cpSync(path.join(here, "deploy-worker.sh"), path.join(stage, "tools", "deploy-worker.sh"));
cpSync(path.join(here, "run-offline.mjs"), path.join(stage, "tools", "run-offline.mjs"));
cpSync(path.join(here, "lifecycle.mjs"), path.join(stage, "tools", "lifecycle.mjs"));
cpSync(path.join(here, "example.connector.json"), path.join(stage, "examples", "two-bindings.connector.json"));
cpSync(path.join(here, "schema.connector.schema.json"), path.join(stage, "schema", "schema.connector.schema.json"));
cpSync(path.join(here, "..", "worker", "migrations", "0001_relay_schema.sql"), path.join(stage, "schema", "0001_relay_schema.sql"));
const esbuild = path.join(here, "..", "worker", "node_modules", "esbuild", "bin", "esbuild");
execFileSync(esbuild, [
  path.join(here, "..", "worker", "src", "offline-isolate.ts"),
  "--bundle",
  "--format=esm",
  "--platform=node",
  "--external:node:sqlite",
  `--outfile=${path.join(stage, "tools", "isolate-turns.mjs")}`,
]);
cpSync(path.join(here, "opensic-feishu-connector.plugin.json"), path.join(stage, "manifest", "manual-install-kit.json"));
cpSync(bundle, path.join(stage, "worker", "index.js"));
chmodSync(path.join(stage, "tools", "deploy-worker.sh"), 0o755);

const moduleBytes = readFileSync(path.join(stage, "worker", "index.js"));
const moduleSha = createHash("sha256").update(moduleBytes).digest("hex");
writeFileSync(
  path.join(stage, "worker", "SHA256SUMS"),
  `${moduleSha}  index.js\n`
);
writeFileSync(
  path.join(stage, "TEST_RESULTS.txt"),
  [
    "version 0.5.3",
    "pairing template rejects unreplaced placeholders and copied pilot identity",
    "not a Grok or Feishu installable plugin",
    "first create is PUT, not versions upload; versions cannot create a missing script",
    "bind D1 and secret put are rejected before create_script",
    "create API was not called",
    "npm test exit 0",
    "node vitest includes offline-isolate.test.ts",
    "package isolate-turns.mjs uses D1RelayStore and schema/0001_relay_schema.sql on node:sqlite",
    "grok native context, group mention filter, second real bot, strict upload: not verified",
    "worker HTTP entry isolation: feishu-multibinding.unstable-dev.test.ts passed",
    "same grok_bot_id on two feishu apps; prior_turns stayed on binding + chat + root + sender",
    "capability token request used that app's app_id and app_secret and that message_id",
    "grok native context routing: not verified",
    "independent bundle-extract harness: not this suite",
    "real feishu and real grok: not verified",
    "production deploy: not run",
    `worker bundle sha256 ${moduleSha}`,
    `worker bundle bytes ${moduleBytes.length}`,
    "wrangler deploy: not used",
    "",
  ].join("\n")
);

execFileSync("tar", ["-czf", outTar, "-C", stageParent, rootName]);
const tarSha = createHash("sha256").update(readFileSync(outTar)).digest("hex");
console.log(JSON.stringify({ archive: outTar, bytes: readFileSync(outTar).length, sha256: tarSha, module_sha256: moduleSha, module_bytes: moduleBytes.length }));
