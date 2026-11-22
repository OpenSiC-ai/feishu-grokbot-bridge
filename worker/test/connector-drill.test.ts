import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

describe("connector install drill", () => {
  it("rejects the unreplaced template and a copied pilot identity", () => {
    const output = execFileSync("node", ["../connector/drill-install.mjs"], {
      cwd: new URL("..", import.meta.url),
      encoding: "utf8",
    });
    const report = JSON.parse(output) as {
      ok: boolean;
      real_account_config_verified: boolean;
      bad_secret_rejected: boolean;
      template_unreplaced: boolean;
      copied_pilot_rejected: boolean;
      filled_pairing_ok: boolean;
      platform_plugin_install: boolean;
    };
    expect(report.ok).toBe(true);
    expect(report.real_account_config_verified).toBe(false);
    expect(report.platform_plugin_install).toBe(false);
    expect(report.bad_secret_rejected).toBe(true);
    expect(report.template_unreplaced).toBe(true);
    expect(report.copied_pilot_rejected).toBe(true);
    expect(report.filled_pairing_ok).toBe(true);
    expect(output).not.toContain("supersecretvalue");
    expect(output).not.toContain("3d97dad9-8a42-4cce-8c47-45d2bb72906d");
  });
});