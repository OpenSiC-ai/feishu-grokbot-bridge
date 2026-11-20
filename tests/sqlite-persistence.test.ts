import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SqliteRelayStore } from "../src/store/sqlite-store.js";
import type { RelayContext } from "../src/types.js";

describe("SqliteRelayStore persistence", () => {
  it("reopens and reads capability context", () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-sqlite-"));
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "relay.sqlite");
    const token = "rcap_persist_test";
    const ctx: RelayContext = {
      capabilityToken: token,
      bindingId: "pilot",
      feishuAppId: "app",
      chatId: "oc_x",
      chatKind: "p2p",
      messageId: "om_x",
      senderOpenId: "ou_x",
      userText: "hi",
      createdAtMs: 1,
      expiresAtMs: 9_999_999,
      mentionedBot: false,
    };

    const a = new SqliteRelayStore(path);
    a.putContext(ctx);
    a.close();

    const b = new SqliteRelayStore(path);
    expect(b.getContext(token, 100)?.userText).toBe("hi");
    b.close();
    rmSync(dir, { recursive: true, force: true });
  });
});