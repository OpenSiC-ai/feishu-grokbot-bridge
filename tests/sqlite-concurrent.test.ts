import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SqliteRelayStore } from "../src/store/sqlite-store.js";

describe("SqliteRelayStore concurrent claim", () => {
  it("only one outbound claim wins across connections", () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-sqlite-cc-"));
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "relay.sqlite");
    const record = {
      idempotencyKey: "out:rcap_same:single",
      capabilityToken: "rcap_same",
      status: "pending" as const,
      atMs: 100,
    };

    const a = new SqliteRelayStore(path);
    const b = new SqliteRelayStore(path);
    const c1 = a.tryClaimOutbound(record);
    const c2 = b.tryClaimOutbound(record);
    expect([c1, c2].filter((x) => x === "claimed")).toHaveLength(1);
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  });
});