import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

describe("connector install drill", () => {
  it("accepts the no-secret example and rejects a pasted secret", () => {
    const output = execFileSync("node", ["../connector/drill-install.mjs"], {
      cwd: new URL("..", import.meta.url),
      encoding: "utf8",
    });
    const report = JSON.parse(output) as {
      ok: boolean;
      real_account_config_verified: boolean;
      bad_secret_rejected: boolean;
      example_errors: string[];
    };
    expect(report.ok).toBe(true);
    expect(report.real_account_config_verified).toBe(false);
    expect(report.bad_secret_rejected).toBe(true);
    expect(report.example_errors).toEqual([]);
    expect(output).not.toContain("supersecretvalue");
  });
});