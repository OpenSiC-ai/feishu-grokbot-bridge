import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("loadConfig fail-closed", () => {
  it("requires MCP bearer outside test mode", () => {
    expect(() =>
      loadConfig({
        env: {
          PILOT_FEISHU_VERIFICATION_TOKEN: "vt",
          PILOT_FEISHU_BOT_OPEN_ID: "ou_bot",
        },
      })
    ).toThrow(/RELAY_MCP_HTTP_BEARER/);
  });

  it("requires pilot verification and bot open id", () => {
    expect(() => loadConfig({ env: { RELAY_MCP_HTTP_BEARER: "x".repeat(16) } })).toThrow(
      /pilot_feishu/
    );
  });
});