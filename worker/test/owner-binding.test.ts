/**
 * Binding owner. Digits and ids here are fixtures, not live codes or Feishu users.
 */
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { BindingConfig, RelayConfig } from "../src/config";
import { handleOwnerCodeCall } from "../src/mcp/create-mcp-server";
import {
  containsOpenOwnerCode,
  OWNER_CODE_MAX_ATTEMPTS,
  OWNER_CODE_TTL_MS,
  OWNER_BOUND_TEXT,
  redactOpenOwnerCode,
} from "../src/relay/owner-code";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { D1RelayStore } from "../src/store/d1-store";
import { MemoryRelayStore } from "../src/store/memory-store";
import type { ParsedFeishuMessage } from "../src/types";

const PILOT = "pilot-jiang-sicheng";
const OTHER = "pilot-wu-sichun";
const PILOT_APP = "cli_pilotfixtureapp";
const OTHER_APP = "cli_wufixtureapp01";
const SHARED = "test-mcp-bearer-secret-32chars";
const WU_BEARER = "fixture-wu-mcp-bearer-32chars";
const BAD_BEARER = "fixture-bad-mcp-bearer-32ch";
const OWNER = "ou_ownerfixture000001";
const OTHER_USER = "ou_otherfixture000001";
const APP_SECRET = "fixture-app-secret-value";
const WEBHOOK = "https://grok.example/routine";

function binding(partial: Partial<BindingConfig> & Pick<BindingConfig, "bindingId" | "feishuAppId">): BindingConfig {
  return {
    feishuDomain: "https://open.feishu.cn",
    feishuAppSecret: APP_SECRET,
    grokWebhookUrl: WEBHOOK,
    grokWebhookBearer: "whsec_vitest_only",
    directAllowlist: [],
    ...partial,
  };
}

function config(bindings: BindingConfig[], extra?: Partial<RelayConfig>): RelayConfig {
  return {
    masterDryRun: false,
    grokDispatchLive: true,
    feishuEgressLive: false,
    mcpHttpBearer: SHARED,
    enablePilotSyntheticIngress: false,
    capabilityTtlMs: 60_000,
    dedupTtlMs: 86_400_000,
    liveUntilMs: null,
    bindings,
    ...extra,
  };
}

function message(partial: Partial<ParsedFeishuMessage> & Pick<ParsedFeishuMessage, "messageId" | "text">): ParsedFeishuMessage {
  return {
    chatId: "oc_ownerchat000001",
    chatKind: "p2p",
    senderOpenId: OWNER,
    mentionedBot: false,
    ...partial,
  };
}

function wrongDigits(code: string): string {
  return String((Number(code) + 1) % 1_000_000).padStart(6, "0");
}

function recorder() {
  const calls: Array<{ url: string; body: string }> = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = String(init?.body ?? "");
    calls.push({ url, body });
    if (url.includes("tenant_access_token")) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: "t-fixture", expire: 7200 }), { status: 200 });
    }
    if (url.includes("/reply")) {
      return new Response(JSON.stringify({ code: 0, data: { message_id: "om_replyfixture0001" } }), { status: 200 });
    }
    return new Response("ok", { status: 200 });
  });
  return { calls, fetchImpl };
}

function grokBodies(calls: Array<{ url: string; body: string }>): string[] {
  return calls.filter((call) => call.url === WEBHOOK).map((call) => call.body);
}

function asD1(raw: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      const statement = raw.prepare(sql);
      const bound = (...values: unknown[]) => {
        const args = values.map((value) => (value === undefined ? null : value));
        return {
          async run() {
            const result = statement.run(...(args as Array<string | number | null>));
            return { meta: { changes: result.changes } };
          },
          async first() {
            return statement.get(...(args as Array<string | number | null>)) ?? null;
          },
          async all() {
            return { results: statement.all(...(args as Array<string | number | null>)) };
          },
        };
      };
      return { bind: bound, ...bound() };
    },
  } as unknown as D1Database;
}

function sqliteWithMigrations(includeOwner: boolean): { raw: DatabaseSync; db: D1Database } {
  const raw = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .filter((name) => includeOwner || (!name.startsWith("0010_") && !name.startsWith("0011_")))
    .sort();
  for (const name of files) raw.exec(readFileSync(new URL(name, dir), "utf8"));
  return { raw, db: asD1(raw) };
}

describe("binding owner", () => {
  it("issues one code, keeps it for the turn, and binds only a p2p submit", async () => {
    const store = new MemoryRelayStore();
    const now = 1_700_000_000_000;
    const { calls, fetchImpl } = recorder();
    const orch = new RelayOrchestrator({
      config: config([binding({ bindingId: PILOT, feishuAppId: PILOT_APP })]),
      store,
      fetchImpl,
      now: () => now,
    });

    const first = await orch.issueOwnerCode({ bindingId: PILOT, replaceOwner: false });
    expect(first.ok).toBe(true);
    if (!first.ok || !("code" in first)) throw new Error("expected a code");
    expect(first.code).toMatch(/^[0-9]{6}$/);
    expect(first.still_valid).toBe(false);
    expect(first.expires_in_sec).toBe(600);
    expect(first.instruction).toContain("单聊");
    expect(first.instruction).toContain("不要把验证码发到飞书");
    expect(first.owner_bound).toBe(false);

    const again = await orch.issueOwnerCode({ bindingId: PILOT, replaceOwner: true });
    expect(again).toMatchObject({ ok: true, code: first.code, still_valid: true });

    const sentence = await orch.handleFeishuMessage(
      PILOT_APP,
      message({ messageId: "om_ownercode0000001", text: `请看 ${first.code}` })
    );
    expect(sentence.action).toBe("dispatched");
    expect(await store.getBindingOwner(PILOT)).toBeUndefined();

    const grouped = await orch.handleFeishuMessage(PILOT_APP, {
      ...message({ messageId: "om_ownercode0000002", text: first.code }),
      chatKind: "group",
      chatId: "oc_ownergroup00001",
      mentionedBot: true,
    });
    expect(grouped.action).toBe("dispatched");
    expect(await store.getBindingOwner(PILOT)).toBeUndefined();
    const groupBody = JSON.parse(grokBodies(calls).at(-1) ?? "{}") as {
      from_owner?: boolean;
      from_whom: { is_owner: boolean };
      message: { text: string };
    };
    expect(groupBody.from_owner).toBeUndefined();
    expect(groupBody.from_whom.is_owner).toBe(false);
    expect(groupBody.message.text).toBe(first.code);

    const spaced = await orch.handleFeishuMessage(
      PILOT_APP,
      message({ messageId: "om_ownercode0000003", text: `  ${first.code}  ` })
    );
    expect(spaced).toMatchObject({ action: "consumed", detail: "owner_bound" });
    expect(grokBodies(calls)).toHaveLength(2);
    expect(await store.getBindingOwner(PILOT)).toBe(OWNER);
    expect(await store.getTurns(PILOT, "oc_ownerchat000001", OWNER, undefined)).toEqual([`user:请看 ${first.code}`]);
    expect(calls.some((call) => call.body.includes(first.code) && call.url !== WEBHOOK)).toBe(false);

    const retry = await orch.handleFeishuMessage(
      PILOT_APP,
      message({ messageId: "om_ownercode0000003", text: first.code })
    );
    expect(retry.action).toBe("duplicate");
    const used = await orch.handleFeishuMessage(
      PILOT_APP,
      message({ messageId: "om_ownercode0000004", text: first.code })
    );
    expect(used.action).toBe("dispatched");
    expect(await store.getBindingOwner(PILOT)).toBe(OWNER);
  });

  it("rejects a wrong or expired code without dispatching, then issues a new one", async () => {
    const store = new MemoryRelayStore();
    let now = 1_700_000_000_000;
    const { calls, fetchImpl } = recorder();
    const orch = new RelayOrchestrator({
      config: config([binding({ bindingId: PILOT, feishuAppId: PILOT_APP })]),
      store,
      fetchImpl,
      now: () => now,
    });
    const issued = await orch.issueOwnerCode({ bindingId: PILOT, replaceOwner: false });
    if (!issued.ok || !("code" in issued)) throw new Error("expected a code");
    const wrong = wrongDigits(issued.code);

    const missed = await orch.handleFeishuMessage(PILOT_APP, message({ messageId: "om_ownercode0000011", text: wrong }));
    expect(missed).toMatchObject({ action: "consumed", detail: "owner_code_rejected" });
    expect(await store.getBindingOwner(PILOT)).toBeUndefined();
    expect(grokBodies(calls)).toHaveLength(0);

    now += OWNER_CODE_TTL_MS;
    const expired = await orch.handleFeishuMessage(
      PILOT_APP,
      message({ messageId: "om_ownercode0000012", text: issued.code })
    );
    expect(expired).toMatchObject({ action: "consumed", detail: "owner_code_expired" });
    expect(await store.getBindingOwner(PILOT)).toBeUndefined();
    expect(grokBodies(calls)).toHaveLength(0);

    const unrelated = await orch.handleFeishuMessage(
      PILOT_APP,
      message({ messageId: "om_ownercode0000013", text: wrong })
    );
    expect(unrelated.action).toBe("dispatched");
    const prompted = JSON.parse(grokBodies(calls).at(-1) ?? "{}") as {
      owner_bind?: { show_code?: boolean; code?: string };
      message: { text: string };
    };
    expect(prompted.message.text).toBe(wrong);
    expect(prompted.owner_bind?.show_code).toBe(true);
    expect(prompted.owner_bind?.code).toMatch(/^[0-9]{6}$/);
    expect(prompted.owner_bind?.code).not.toBe(issued.code);

    const next = await orch.issueOwnerCode({ bindingId: PILOT, replaceOwner: false });
    if (!next.ok || !("code" in next)) throw new Error("expected the code the inbound just issued");
    expect(next).toMatchObject({ still_valid: true, code: prompted.owner_bind?.code });
    const bound = await orch.handleFeishuMessage(PILOT_APP, message({ messageId: "om_ownercode0000014", text: next.code }));
    expect(bound).toMatchObject({ action: "consumed", detail: "owner_bound" });
    expect(await store.getBindingOwner(PILOT)).toBe(OWNER);
  });

  it("locks the code after repeated misses and requires an explicit replace to change the owner", async () => {
    const store = new MemoryRelayStore();
    const now = 1_700_000_000_000;
    const { calls, fetchImpl } = recorder();
    const orch = new RelayOrchestrator({
      config: config([binding({ bindingId: PILOT, feishuAppId: PILOT_APP })]),
      store,
      fetchImpl,
      now: () => now,
    });
    const issued = await orch.issueOwnerCode({ bindingId: PILOT, replaceOwner: false });
    if (!issued.ok || !("code" in issued)) throw new Error("expected a code");
    const wrong = wrongDigits(issued.code);

    for (let attempt = 1; attempt <= OWNER_CODE_MAX_ATTEMPTS; attempt += 1) {
      const result = await orch.handleFeishuMessage(
        PILOT_APP,
        message({ messageId: `om_ownercode00000${20 + attempt}`, text: wrong })
      );
      expect(result.action).toBe("consumed");
      expect(result.detail).toBe(attempt === OWNER_CODE_MAX_ATTEMPTS ? "owner_code_locked" : "owner_code_rejected");
    }
    const late = await orch.handleFeishuMessage(
      PILOT_APP,
      message({ messageId: "om_ownercode0000030", text: issued.code })
    );
    expect(late).toMatchObject({ action: "consumed", detail: "owner_code_locked" });
    expect(await store.getBindingOwner(PILOT)).toBeUndefined();
    expect(grokBodies(calls)).toHaveLength(0);

    const replacement = await orch.issueOwnerCode({ bindingId: PILOT, replaceOwner: false });
    if (!replacement.ok || !("code" in replacement)) throw new Error("expected a replacement code");
    await orch.handleFeishuMessage(PILOT_APP, message({ messageId: "om_ownercode0000031", text: replacement.code }));
    expect(await store.getBindingOwner(PILOT)).toBe(OWNER);

    const quiet = await orch.issueOwnerCode({ bindingId: PILOT, replaceOwner: false });
    expect(quiet).toEqual({ ok: true, owner_bound: true, code_issued: false });
    expect(JSON.stringify(quiet)).not.toMatch(/[0-9]{6}/);

    const rotate = await orch.issueOwnerCode({ bindingId: PILOT, replaceOwner: true });
    if (!rotate.ok || !("code" in rotate)) throw new Error("expected a rotate code");
    const same = await orch.issueOwnerCode({ bindingId: PILOT, replaceOwner: true });
    expect(same).toMatchObject({ ok: true, code: rotate.code, still_valid: true, owner_bound: true });

    const changed = await orch.handleFeishuMessage(
      PILOT_APP,
      message({ messageId: "om_ownercode0000032", text: rotate.code, senderOpenId: OTHER_USER })
    );
    expect(changed).toMatchObject({ action: "consumed", detail: "owner_bound" });
    expect(await store.getBindingOwner(PILOT)).toBe(OTHER_USER);

    calls.length = 0;
    const fromNext = await orch.handleFeishuMessage(
      PILOT_APP,
      message({ messageId: "om_ownercode0000033", text: "你好", senderOpenId: OTHER_USER })
    );
    const fromPrev = await orch.handleFeishuMessage(
      PILOT_APP,
      message({ messageId: "om_ownercode0000034", text: "你好", senderOpenId: OWNER })
    );
    expect(fromNext.action).toBe("dispatched");
    expect(fromPrev.action).toBe("dispatched");
    const bodies = grokBodies(calls).map(
      (body) => JSON.parse(body) as { from_owner?: boolean; from_whom: { is_owner: boolean }; feishu: { sender_open_id: string } }
    );
    expect(bodies.every((body) => body.from_owner === undefined)).toBe(true);
    expect(bodies.map((body) => [body.feishu.sender_open_id, body.from_whom.is_owner])).toEqual([
      [OTHER_USER, true],
      [OWNER, false],
    ]);
  });

  it("marks from_whom.is_owner on later inbound and does not gate an unbound chat", async () => {
    const store = new MemoryRelayStore();
    const { calls, fetchImpl } = recorder();
    const orch = new RelayOrchestrator({
      config: config([binding({ bindingId: PILOT, feishuAppId: PILOT_APP })]),
      store,
      fetchImpl,
      now: () => 5_000,
    });
    const open = await orch.handleFeishuMessage(PILOT_APP, message({ messageId: "om_ownercode0000041", text: "还没绑定" }));
    expect(open.action).toBe("dispatched");
    expect(JSON.parse(grokBodies(calls)[0] ?? "{}")).toMatchObject({ from_whom: { open_id: OWNER, is_owner: false } });
    expect(JSON.parse(grokBodies(calls)[0] ?? "{}")).not.toHaveProperty("from_owner");

    const issued = await orch.issueOwnerCode({ bindingId: PILOT, replaceOwner: false });
    if (!issued.ok || !("code" in issued)) throw new Error("expected a code");
    await orch.handleFeishuMessage(PILOT_APP, message({ messageId: "om_ownercode0000042", text: issued.code }));
    const owned = await orch.handleFeishuMessage(PILOT_APP, message({ messageId: "om_ownercode0000043", text: "是我" }));
    expect(owned.action).toBe("dispatched");
    expect(JSON.parse(grokBodies(calls).at(-1) ?? "{}")).toMatchObject({
      from_whom: { open_id: OWNER, is_owner: true },
    });
    expect(JSON.parse(grokBodies(calls).at(-1) ?? "{}")).not.toHaveProperty("from_owner");
  });

  it("keeps a code on its own binding and fail-closes a bad mcp_bearer", async () => {
    const store = new MemoryRelayStore();
    const cfg = config([
      binding({ bindingId: PILOT, feishuAppId: PILOT_APP }),
      binding({ bindingId: OTHER, feishuAppId: OTHER_APP, mcpHttpBearer: WU_BEARER }),
    ]);
    const orch = new RelayOrchestrator({
      config: cfg,
      store,
      fetchImpl: async () => new Response("ok", { status: 200 }),
      now: () => 5_000,
    });
    const bad = await handleOwnerCodeCall(orch, OTHER, cfg, { mcp_bearer: BAD_BEARER });
    expect(bad).toEqual({ ok: false, error: "invalid_mcp_bearer" });
    expect(JSON.stringify(bad)).not.toContain(BAD_BEARER);
    expect(await store.getOwnerChallenge(PILOT)).toBeUndefined();
    expect(await store.getOwnerChallenge(OTHER)).toBeUndefined();

    const empty = await handleOwnerCodeCall(orch, OTHER, cfg, { mcp_bearer: "" });
    expect(empty).toEqual({ ok: false, error: "invalid_mcp_bearer" });
    expect(await store.getOwnerChallenge(OTHER)).toBeUndefined();

    const spoof = await handleOwnerCodeCall(orch, OTHER, cfg, { mcp_bearer: WU_BEARER, open_id: OWNER });
    expect(spoof).toEqual({ ok: false, error: "unexpected_field" });

    const forPilot = await handleOwnerCodeCall(orch, OTHER, cfg, { mcp_bearer: SHARED });
    if (!forPilot.ok || !("code" in forPilot)) throw new Error("expected a pilot code");
    expect(await store.getOwnerChallenge(OTHER)).toBeUndefined();
    expect((await store.getOwnerChallenge(PILOT))?.code).toBe(forPilot.code);

    const crossed = await orch.handleFeishuMessage(
      OTHER_APP,
      message({ messageId: "om_ownercode0000051", text: forPilot.code, senderOpenId: OTHER_USER })
    );
    expect(crossed.action).toBe("dispatched");
    expect(await store.getBindingOwner(PILOT)).toBeUndefined();
    expect(await store.getBindingOwner(OTHER)).toBeUndefined();

    const bound = await orch.handleFeishuMessage(
      PILOT_APP,
      message({ messageId: "om_ownercode0000052", text: forPilot.code })
    );
    expect(bound).toMatchObject({ action: "consumed", detail: "owner_bound" });
    expect(await store.getBindingOwner(PILOT)).toBe(OWNER);
    expect(await store.getBindingOwner(OTHER)).toBeUndefined();
  });

  it("replies in the p2p chat without sending the code or waking the bot", async () => {
    const store = new MemoryRelayStore();
    const { calls, fetchImpl } = recorder();
    const orch = new RelayOrchestrator({
      config: config([binding({ bindingId: PILOT, feishuAppId: PILOT_APP })], { feishuEgressLive: true }),
      store,
      fetchImpl,
      now: () => 5_000,
    });
    const issued = await orch.issueOwnerCode({ bindingId: PILOT, replaceOwner: false });
    if (!issued.ok || !("code" in issued)) throw new Error("expected a code");
    const result = await orch.handleFeishuMessage(
      PILOT_APP,
      message({ messageId: "om_ownercode0000061", text: issued.code })
    );
    expect(result).toMatchObject({ action: "consumed", detail: "owner_bound" });
    expect(grokBodies(calls)).toHaveLength(0);
    const replies = calls.filter((call) => call.url.includes("/reply"));
    expect(replies).toHaveLength(1);
    expect(replies[0]?.body).toContain(OWNER_BOUND_TEXT);
    expect(replies[0]?.body).not.toContain(issued.code);
    expect(calls.some((call) => call.body.includes(issued.code))).toBe(false);
  });

  it("stores a PILOT owner outside binding_settings and survives a missing owner table", async () => {
    const missing = sqliteWithMigrations(false);
    const missingStore = new D1RelayStore(missing.db);
    const missingOrch = new RelayOrchestrator({
      config: config([binding({ bindingId: PILOT, feishuAppId: PILOT_APP })]),
      store: missingStore,
      fetchImpl: async () => new Response("ok", { status: 200 }),
      now: () => 5_000,
    });
    expect(await missingOrch.issueOwnerCode({ bindingId: PILOT, replaceOwner: false })).toEqual({
      ok: false,
      error: "owner_store_unavailable",
    });
    const stillTalks = await missingOrch.handleFeishuMessage(
      PILOT_APP,
      message({ messageId: "om_ownercode0000071", text: "表还没建也能说话" })
    );
    expect(stillTalks.action).toBe("dispatched");

    const ready = sqliteWithMigrations(true);
    const store = new D1RelayStore(ready.db);
    const { calls, fetchImpl } = recorder();
    const orch = new RelayOrchestrator({
      config: config([binding({ bindingId: PILOT, feishuAppId: PILOT_APP })], { feishuEgressLive: false }),
      store,
      fetchImpl,
      now: () => 8_000,
    });
    const issued = await orch.issueOwnerCode({ bindingId: PILOT, replaceOwner: false });
    if (!issued.ok || !("code" in issued)) throw new Error("expected a code");
    const bound = await orch.handleFeishuMessage(PILOT_APP, message({ messageId: "om_ownercode0000072", text: issued.code }));
    expect(bound).toMatchObject({ action: "consumed", detail: "owner_bound" });
    const ownerRow = ready.raw.prepare(`SELECT binding_id, owner_open_id FROM binding_owner`).get() as {
      binding_id: string;
      owner_open_id: string;
    };
    expect(ownerRow).toEqual({ binding_id: PILOT, owner_open_id: OWNER });
    const settings = ready.raw.prepare(`SELECT COUNT(*) AS c FROM binding_settings`).get() as { c: number };
    expect(settings.c).toBe(0);
    const owned = await orch.handleFeishuMessage(PILOT_APP, message({ messageId: "om_ownercode0000073", text: "试点也认" }));
    expect(owned.action).toBe("dispatched");
    expect(JSON.parse(grokBodies(calls).at(-1) ?? "{}")).toMatchObject({
      from_whom: { open_id: OWNER, is_owner: true },
      binding_id: PILOT,
    });
    expect(JSON.parse(grokBodies(calls).at(-1) ?? "{}")).not.toHaveProperty("from_owner");
  });

  it("shows the code once on an unbound Feishu wake, including a group, then stops", async () => {
    const store = new MemoryRelayStore();
    let now = 1_700_000_000_000;
    const { calls, fetchImpl } = recorder();
    const orch = new RelayOrchestrator({
      config: config([binding({ bindingId: PILOT, feishuAppId: PILOT_APP })]),
      store,
      fetchImpl,
      now: () => now,
    });

    const first = await orch.handleFeishuMessage(PILOT_APP, message({ messageId: "om_ownerprompt000001", text: "还没绑定，先说话" }));
    expect(first.action).toBe("dispatched");
    const opened = JSON.parse(grokBodies(calls).at(-1) ?? "{}") as {
      from_owner?: boolean;
      from_whom: { is_owner: boolean };
      owner_bind: { show_code: boolean; already_notified: boolean; code?: string; instruction: string };
      message: { text: string };
    };
    expect(opened.from_owner).toBeUndefined();
    expect(opened.from_whom.is_owner).toBe(false);
    expect(opened.message.text).toBe("还没绑定，先说话");
    expect(opened.owner_bind.show_code).toBe(true);
    expect(opened.owner_bind.already_notified).toBe(false);
    expect(opened.owner_bind.code).toMatch(/^[0-9]{6}$/);
    expect(opened.owner_bind.instruction).not.toMatch(/[0-9]{6}/);
    const code = opened.owner_bind.code ?? "";
    expect(calls.filter((call) => call.url !== WEBHOOK).every((call) => !call.body.includes(code))).toBe(true);

    const again = await orch.handleFeishuMessage(PILOT_APP, message({ messageId: "om_ownerprompt000002", text: "第二句仍要派发" }));
    expect(again.action).toBe("dispatched");
    const quiet = JSON.parse(grokBodies(calls).at(-1) ?? "{}") as {
      from_owner?: boolean;
      from_whom: { is_owner: boolean };
      owner_bind: { show_code: boolean; already_notified: boolean; code?: string };
      message: { text: string };
    };
    expect(quiet.from_owner).toBeUndefined();
    expect(quiet.from_whom.is_owner).toBe(false);
    expect(quiet.message.text).toBe("第二句仍要派发");
    expect(quiet.owner_bind).toMatchObject({ show_code: false, already_notified: true });
    expect(quiet.owner_bind.code).toBeUndefined();
    expect(JSON.stringify(quiet.owner_bind)).not.toContain(code);
    expect((await store.getOwnerChallenge(PILOT))?.code).toBe(code);

    const grouped = await orch.handleFeishuMessage(PILOT_APP, {
      ...message({ messageId: "om_ownerprompt000003", text: code }),
      chatKind: "group",
      chatId: "oc_ownerpromptgrp01",
      mentionedBot: true,
    });
    expect(grouped.action).toBe("dispatched");
    expect(await store.getBindingOwner(PILOT)).toBeUndefined();
    const groupBody = JSON.parse(grokBodies(calls).at(-1) ?? "{}") as {
      owner_bind: { already_notified: boolean; code?: string };
      message: { text: string };
    };
    expect(groupBody.message.text).toBe(code);
    expect(groupBody.owner_bind.already_notified).toBe(true);
    expect(groupBody.owner_bind.code).toBeUndefined();

    const native = await orch.issueOwnerCode({ bindingId: PILOT, replaceOwner: false });
    expect(native).toMatchObject({ ok: true, still_valid: true, code });

    now += OWNER_CODE_TTL_MS;
    const renewed = await orch.handleFeishuMessage(PILOT_APP, message({ messageId: "om_ownerprompt000004", text: "过期后再说一句" }));
    expect(renewed.action).toBe("dispatched");
    const next = JSON.parse(grokBodies(calls).at(-1) ?? "{}") as { owner_bind: { show_code: boolean; code?: string } };
    expect(next.owner_bind.show_code).toBe(true);
    expect(next.owner_bind.code).toMatch(/^[0-9]{6}$/);
    expect(next.owner_bind.code).not.toBe(code);

    const bound = await orch.handleFeishuMessage(
      PILOT_APP,
      message({ messageId: "om_ownerprompt000005", text: next.owner_bind.code ?? "" })
    );
    expect(bound).toMatchObject({ action: "consumed", detail: "owner_bound" });
    const owned = await orch.handleFeishuMessage(PILOT_APP, message({ messageId: "om_ownerprompt000006", text: "绑定之后照常说" }));
    expect(owned.action).toBe("dispatched");
    const after = JSON.parse(grokBodies(calls).at(-1) ?? "{}") as {
      from_owner?: boolean;
      from_whom: { is_owner: boolean };
      owner_bind?: { code?: string };
    };
    expect(after.from_owner).toBeUndefined();
    expect(after.from_whom.is_owner).toBe(true);
    expect(after.owner_bind).toBeUndefined();
    expect(JSON.stringify(after)).not.toContain(next.owner_bind.code);
  });

  it("does not count a failed or suppressed dispatch as the one reminder", async () => {
    const store = new MemoryRelayStore();
    const now = 1_700_000_000_000;
    const calls: Array<{ url: string; body: string }> = [];
    let failWebhook = true;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: String(init?.body ?? "") });
      if (url === WEBHOOK && failWebhook) {
        failWebhook = false;
        return new Response("no", { status: 500 });
      }
      return new Response("ok", { status: 200 });
    });
    const orch = new RelayOrchestrator({
      config: config([binding({ bindingId: PILOT, feishuAppId: PILOT_APP })]),
      store,
      fetchImpl,
      now: () => now,
    });
    const failed = await orch.handleFeishuMessage(PILOT_APP, message({ messageId: "om_ownerprompt000011", text: "第一次没送到" }));
    expect(failed.action).toBe("failed");
    const retry = await orch.handleFeishuMessage(PILOT_APP, message({ messageId: "om_ownerprompt000012", text: "再送一次" }));
    expect(retry.action).toBe("dispatched");
    const bodies = grokBodies(calls).map((body) => JSON.parse(body) as { owner_bind: { show_code: boolean; code?: string } });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.owner_bind.show_code).toBe(true);
    expect(bodies[1]?.owner_bind).toMatchObject({ show_code: true, code: bodies[0]?.owner_bind.code });

    const quietStore = new MemoryRelayStore();
    const quiet = new RelayOrchestrator({
      config: config([binding({ bindingId: PILOT, feishuAppId: PILOT_APP })], { grokDispatchLive: false }),
      store: quietStore,
      fetchImpl: async () => new Response("ok", { status: 200 }),
      now: () => now,
    });
    expect((await quiet.handleFeishuMessage(PILOT_APP, message({ messageId: "om_ownerprompt000013", text: "出站关着" }))).action).toBe(
      "dispatched"
    );
    const liveCalls: string[] = [];
    const live = new RelayOrchestrator({
      config: config([binding({ bindingId: PILOT, feishuAppId: PILOT_APP })]),
      store: quietStore,
      fetchImpl: async (_input: RequestInfo | URL, init?: RequestInit) => {
        liveCalls.push(String(init?.body ?? ""));
        return new Response("ok", { status: 200 });
      },
      now: () => now,
    });
    await live.handleFeishuMessage(PILOT_APP, message({ messageId: "om_ownerprompt000014", text: "打开后再说" }));
    const shown = JSON.parse(liveCalls.at(-1) ?? "{}") as { owner_bind: { show_code: boolean; code?: string } };
    expect(shown.owner_bind.show_code).toBe(true);
    expect(shown.owner_bind.code).toBe((await quietStore.getOwnerChallenge(PILOT))?.code);
  });

  it("strips the open code from Feishu reply and direct send, and blocks a code-only body", async () => {
    const store = new MemoryRelayStore();
    const now = 1_700_000_000_000;
    const calls: Array<{ url: string; body: string }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = String(init?.body ?? "");
      calls.push({ url, body });
      if (url.includes("tenant_access_token")) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: "t-fixture", expire: 7200 }), { status: 200 });
      }
      if (url.includes("/reactions")) {
        return new Response(JSON.stringify({ code: 0, data: { reaction_id: "react_owner0001" } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, data: { message_id: "om_createdfixture01", chat_id: "oc_directchat000001" } }), {
        status: 200,
      });
    });
    const orch = new RelayOrchestrator({
      config: config(
        [
          binding({
            bindingId: PILOT,
            feishuAppId: PILOT_APP,
            directAllowlist: [{ alias: "另一位", kind: "p2p", receiveIdType: "open_id", receiveId: "ou_directfixture0001" }],
          }),
        ],
        { feishuEgressLive: true }
      ),
      store,
      fetchImpl,
      now: () => now,
    });
    const inbound = await orch.handleFeishuMessage(PILOT_APP, message({ messageId: "om_ownerprompt000021", text: "先聊聊" }));
    const envelope = JSON.parse(grokBodies(calls).at(-1) ?? "{}") as { owner_bind: { code: string } };
    const code = envelope.owner_bind.code;
    expect(inbound.relayCapability).toBeTruthy();

    const blocked = await orch.completeFeishuReply({ capabilityToken: inbound.relayCapability ?? "", text: code });
    expect(blocked).toEqual({ ok: false, error: "owner_code_blocked" });
    expect(calls.filter((call) => call.url.includes("/reply")).every((call) => !call.body.includes(code))).toBe(true);

    const spaced = `${code.slice(0, 3)} ${code.slice(3)}`;
    const fullwidth = code.replace(/\d/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0x30 + 0xff10));
    const reply = await orch.completeFeishuReply({
      capabilityToken: inbound.relayCapability ?? "",
      text: `**先回答** 验证码 ${spaced} 以及 ${fullwidth}`,
      format: "markdown",
    });
    expect(reply).toMatchObject({ ok: true, owner_code_removed: true });
    const replyBodies = calls.filter((call) => call.url.includes("/reply")).map((call) => call.body);
    expect(replyBodies.length).toBeGreaterThan(0);
    for (const body of replyBodies) {
      const content = (JSON.parse(body) as { content: string }).content;
      expect(content).not.toContain(code);
      expect(content).not.toContain(spaced);
      expect(content).not.toContain(fullwidth);
      expect(containsOpenOwnerCode(content, code)).toBe(false);
    }
    expect(replyBodies.some((body) => body.includes("先回答"))).toBe(true);
    const turns = await store.getTurns(PILOT, "oc_ownerchat000001", OWNER, undefined);
    expect(turns.some((turn) => turn.startsWith("assistant:") && containsOpenOwnerCode(turn, code))).toBe(false);

    const direct = await orch.completeFeishuDirect({
      bindingId: PILOT,
      text: `另发一句 ${code}`,
      idempotencyKey: "owner-direct-1",
      target: "另一位",
    });
    expect(direct).toMatchObject({ ok: true, owner_code_removed: true });
    const directBodies = calls.filter((call) => call.url.includes("/messages?") && !call.url.includes("/reply"));
    expect(directBodies.length).toBeGreaterThan(0);
    for (const call of directBodies) {
      const content = (JSON.parse(call.body) as { content: string }).content;
      expect(content).toContain("另发一句");
      expect(containsOpenOwnerCode(content, code)).toBe(false);
    }
    const onlyCode = await orch.completeFeishuDirect({
      bindingId: PILOT,
      text: ` ${code} `,
      idempotencyKey: "owner-direct-2",
      target: "另一位",
    });
    expect(onlyCode).toEqual({ ok: false, error: "owner_code_blocked" });
  });

  it("redacts a code that reappears when overlapping digits are removed", () => {
    const code = "123456";
    const redacted = redactOpenOwnerCode(`前${code.slice(0, 3)}${code}后`, code);
    expect(redacted.removed).toBe(true);
    expect(containsOpenOwnerCode(redacted.text, code)).toBe(false);
    expect(redacted.text.startsWith("前")).toBe(true);
    expect(redacted.text.endsWith("后")).toBe(true);
    const rejoined = redactOpenOwnerCode(`${code.slice(0, 3)}${code}${code.slice(3)}`, code);
    expect(containsOpenOwnerCode(rejoined.text, code)).toBe(false);
    expect(rejoined.text).toBe("");
  });

  it("documents the owner tool without a sample code", () => {
    const tool = readFileSync(new URL("../src/mcp/create-mcp-server.ts", import.meta.url), "utf8");
    expect(tool).toContain("feishu_owner_code");
    expect(tool).toContain("replace_owner");
    expect(tool).toContain("still_valid");
    expect(tool).toContain("不要把验证码发到飞书");
    expect(tool).toContain("owner_bind");
    expect(tool).toContain("already_notified");
    expect(tool).toContain("feishu_send_direct");
    expect(tool).toContain("resolveDirectSendCaller");
    expect(tool).toContain("明确要求查询是否已绑定所有者");
    expect(tool).toContain("不要主动提起绑定");
    expect(tool).toContain("恰好 6 位数字");
    expect(tool).not.toContain("只在绑定已经建好、还没有所有者，并且这一轮是你在 Grok Bot 里和用户说话时调用");
    expect(tool).not.toContain("不要为了自动发码而调用");
    const replyAt = tool.indexOf('server.registerTool(\n    "feishu_send_reply"');
    const skipAt = tool.indexOf('server.registerTool(\n    "feishu_skip_reply"');
    expect(tool.slice(replyAt, skipAt)).not.toContain("mcp_bearer");
    const stage = readFileSync(new URL("../../docs/STAGE_FEISHU_CHAT_ZH.md", import.meta.url), "utf8");
    const contract = readFileSync(new URL("../../docs/WORKER_DEPLOYMENT_CONTRACT.md", import.meta.url), "utf8");
    const connector = readFileSync(new URL("../../docs/FEISHU_CONNECTOR_TEMPLATE_ZH.md", import.meta.url), "utf8");
    const connectorReadme = readFileSync(new URL("../../connector/README_ZH.md", import.meta.url), "utf8");
    const install = readFileSync(new URL("../../docs/INSTALL_ACCEPTANCE_ZH.md", import.meta.url), "utf8");
    const workerReadme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    for (const doc of [stage, contract, connector, connectorReadme, install]) {
      expect(doc).toContain("绑定所有者");
      expect(doc).toContain("from_whom");
      expect(doc).toContain("is_owner");
      expect(doc).toContain("分身");
      expect(doc).not.toContain("from_owner");
      expect(doc).toContain("明确要求查询是否已绑定所有者");
      expect(doc).not.toContain("认主人");
      expect(doc).not.toContain("自动调用的条件");
      expect(doc).not.toContain("只在绑定已经建好、还没有所有者");
      expect(doc).not.toContain("已有所有者时不要自动发码");
      expect(doc).not.toContain("原生 Grok 对话仍用");
      expect(doc).not.toContain("Grok Bot 原生对话仍可用");
      expect(doc).not.toContain("仍给对应的那个 Bot 在自己的 Grok Bot 原生对话里取码");
    }
    expect(stage).toContain("feishu_owner_code");
    expect(stage).toContain("owner_bind");
    expect(stage).toContain("already_notified");
    expect(stage).toContain("不要主动提起绑定");
    expect(contract).toContain("0010_binding_owner.sql");
    expect(contract).toContain("0011_binding_owner_challenge.sql");
    expect(contract).toContain("一次一条");
    expect(contract).toContain("does not inject a code into a native turn");
    expect(workerReadme).toContain("explicitly asks whether an owner is bound");
    expect(workerReadme).toContain("does not inject a code into a native turn");
    expect(workerReadme).toContain("from_whom");
    expect(workerReadme).not.toContain("from_owner");
    expect(stage).toContain("不要自己比对飞书 open_id");
    expect(stage).toContain("原生私聊");
    expect(stage).toContain("不要把 open_id 念出来");
  });
});
