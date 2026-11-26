import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const VITEST_WRANGLER_CONFIGS = [
  "wrangler.vitest.toml",
  "wrangler.vitest-ttl.toml",
  "wrangler.vitest-ingress-off.toml",
  "wrangler.vitest-feishu-on.toml",
  "wrangler.vitest-feishu-ingress.toml",
];

export function applyVitestD1Migrations(): void {
  for (const config of VITEST_WRANGLER_CONFIGS) {
    execFileSync(
      "npx",
      ["wrangler", "d1", "migrations", "apply", "RELAY_DB", "--local", "--config", config],
      { cwd: ROOT, stdio: "pipe", encoding: "utf8" }
    );
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  applyVitestD1Migrations();
  console.log("vitest D1 migrations applied for", VITEST_WRANGLER_CONFIGS.length, "configs");
}