import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runTurnIsolation } from "../src/offline-isolate";

describe("offline store prior_turns", () => {
  it("keeps webhook envelopes apart for one bot and two bindings", async () => {
    const schema = [
      readFileSync(new URL("../migrations/0001_relay_schema.sql", import.meta.url), "utf8"),
      readFileSync(new URL("../migrations/0002_placeholder_message.sql", import.meta.url), "utf8"),
      readFileSync(new URL("../migrations/0003_thinking_reaction.sql", import.meta.url), "utf8"),
      readFileSync(new URL("../migrations/0004_direct_targets.sql", import.meta.url), "utf8"),
      readFileSync(new URL("../migrations/0005_status_notice.sql", import.meta.url), "utf8"),
      readFileSync(new URL("../migrations/0013_inbound_images.sql", import.meta.url), "utf8"),
    ].join("\n");
    const report = await runTurnIsolation(schema);
    expect(report.ok).toBe(true);
    expect(report.store).toBe("D1RelayStore");
    expect(report.remote_d1).toBe(false);
    expect(report.grok_native_context_verified).toBe(false);
    expect(report.group_mention_filter_verified).toBe(false);
    expect(JSON.stringify(report)).not.toContain("fixture-app-secret");
  });
});