/**
 * from_whom on the dispatch envelope. Ids and names here are fixtures.
 */
import { describe, expect, it, vi } from "vitest";
import type { BindingConfig, RelayConfig } from "../src/config";
import { usableSpeakerName } from "../src/feishu/contact-lookup";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { MemoryRelayStore } from "../src/store/memory-store";
import type { ParsedFeishuMessage } from "../src/types";

const PILOT = "pilot-jiang-sicheng";
const APP = "cli_whomfixtureapp01";
const SECRET = "fixture-app-secret-value";
const WEBHOOK = "https://grok.example/routine";
const OWNER = "ou_whomowner00000001";
const OTHER = "ou_whomother00000001";
const CHAT = "oc_whomchat000000001";

type Envelope = {
  from_owner?: boolean;
  from_whom: { open_id: string; name?: string; is_owner: boolean };
  feishu: { sender_open_id: string };
  message: { text: string; prior_turns?: string[]; earlier_summary?: string };
  owner_bind?: { code?: string };
};

function binding(): BindingConfig {
  return {
    bindingId: PILOT,
    feishuAppId: APP,
    feishuDomain: "https://open.feishu.cn",
    feishuAppSecret: SECRET,
    grokWebhookUrl: WEBHOOK,
    grokWebhookBearer: "whsec_vitest_only",
    directAllowlist: [],
  };
}

function config(): RelayConfig {
  return {
    masterDryRun: false,
    grokDispatchLive: true,
    feishuEgressLive: false,
    mcpHttpBearer: "test-mcp-bearer-secret-32chars",
    enablePilotSyntheticIngress: false,
    capabilityTtlMs: 60_000,
    dedupTtlMs: 86_400_000,
    liveUntilMs: null,
    bindings: [binding()],
  };
}

function message(partial: Partial<ParsedFeishuMessage> & Pick<ParsedFeishuMessage, "messageId" | "text" | "senderOpenId">): ParsedFeishuMessage {
  return {
    chatId: CHAT,
    chatKind: "p2p",
    mentionedBot: false,
    ...partial,
  };
}

type UserBody = { code: number; data?: { user?: { open_id: string; name?: string; en_name?: string } } };

function contactFetch(opts?: {
  users?: Record<string, { name?: string; enName?: string } | "permission" | "throw" | "empty">;
  status?: number;
}) {
  const calls: string[] = [];
  const users = opts?.users ?? {};
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url === WEBHOOK) return new Response("ok", { status: 200 });
    if (url.includes("tenant_access_token")) {
      return Response.json({ code: 0, tenant_access_token: "t-fixture", expire: 7200 });
    }
    if (url.includes("/contact/v3/scopes") || url.includes("/departments/") || url.includes("find_by_department")) {
      throw new Error(`directory walk is not used for one display name: ${url}`);
    }
    if (url.includes("/contact/v3/users/")) {
      const openId = decodeURIComponent(url.split("/contact/v3/users/")[1]?.split("?")[0] ?? "");
      const spec = users[openId] ?? "empty";
      if (spec === "throw") throw new Error("contact down");
      if (spec === "permission" || opts?.status === 403) {
        return Response.json({ code: 99991672, msg: "forbidden" }, { status: opts?.status ?? 403 });
      }
      if (spec === "empty") return Response.json({ code: 0, data: { user: { open_id: openId } } });
      const body: UserBody = {
        code: 0,
        data: { user: { open_id: openId, name: spec.name, en_name: spec.enName } },
      };
      return Response.json(body);
    }
    return Response.json({ code: 0, data: { message_id: "om_ackfixture0000001" } });
  });
  return { fetchImpl, calls };
}

function envelopes(calls: string[], fetchImpl: ReturnType<typeof contactFetch>["fetchImpl"]): Envelope[] {
  return fetchImpl.mock.calls
    .map((call, index) => ({ url: String(call[0]), body: String(call[1]?.body ?? "") }))
    .filter((call) => call.url === WEBHOOK)
    .map((call) => JSON.parse(call.body) as Envelope)
    .filter(() => calls.length >= 0);
}

describe("usable speaker names", () => {
  it("keeps a directory name and drops ids and truncations", () => {
    expect(usableSpeakerName("  张  三  ", OWNER)).toBe("张 三");
    expect(usableSpeakerName(OWNER, OWNER)).toBeUndefined();
    expect(usableSpeakerName(OWNER.slice(0, 10), OWNER)).toBeUndefined();
    expect(usableSpeakerName(`${OWNER.slice(0, 8)}…`, OWNER)).toBeUndefined();
    expect(usableSpeakerName("ou_abc", OWNER)).toBeUndefined();
    expect(usableSpeakerName("", OWNER)).toBeUndefined();
  });
});

describe("from_whom dispatch", () => {
  it("marks the owner and another person, with and without a display name", async () => {
    const store = new MemoryRelayStore();
    await store.setBindingOwner(PILOT, OWNER, 5_000);
    const { fetchImpl, calls } = contactFetch({
      users: {
        [OWNER]: { name: "所有者" },
        [OTHER]: "empty",
      },
    });
    const orch = new RelayOrchestrator({ config: config(), store, fetchImpl, now: () => 5_000 });

    const owned = await orch.handleFeishuMessage(APP, message({ messageId: "om_whom000000000001", text: "是我", senderOpenId: OWNER }));
    const other = await orch.handleFeishuMessage(APP, message({ messageId: "om_whom000000000002", text: "不是我", senderOpenId: OTHER }));
    expect(owned.action).toBe("dispatched");
    expect(other.action).toBe("dispatched");

    const bodies = envelopes(calls, fetchImpl);
    expect(bodies[0]?.from_owner).toBeUndefined();
    expect(bodies[0]?.from_whom).toEqual({ open_id: OWNER, name: "所有者", is_owner: true });
    expect(bodies[0]?.feishu.sender_open_id).toBe(OWNER);
    expect(bodies[1]?.from_whom).toEqual({ open_id: OTHER, is_owner: false });
    expect(bodies[1]?.from_whom).not.toHaveProperty("name");
    expect(calls.some((url) => url.includes("/contact/v3/scopes") || url.includes("find_by_department"))).toBe(false);
    expect(calls.filter((url) => url.includes("/contact/v3/users/"))).toHaveLength(2);
  });

  it("uses an event display name and does not call the directory", async () => {
    const store = new MemoryRelayStore();
    await store.setBindingOwner(PILOT, OWNER, 5_000);
    const { fetchImpl, calls } = contactFetch({ users: { [OTHER]: { name: "不该用接口名" } } });
    const orch = new RelayOrchestrator({ config: config(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.handleFeishuMessage(
      APP,
      message({
        messageId: "om_whom000000000003",
        text: "群里的人",
        senderOpenId: OTHER,
        senderName: "事件里的名字",
        chatKind: "group",
        chatId: "oc_whomgroup00000001",
        mentionedBot: true,
      })
    );
    expect(result.action).toBe("dispatched");
    const body = envelopes(calls, fetchImpl).at(-1);
    expect(body?.from_whom).toEqual({ open_id: OTHER, name: "事件里的名字", is_owner: false });
    expect(calls.some((url) => url.includes("/contact/"))).toBe(false);
  });

  it("omits a name that is the open_id or a truncation, including from the event", async () => {
    const store = new MemoryRelayStore();
    await store.setBindingOwner(PILOT, OWNER, 5_000);
    const { fetchImpl, calls } = contactFetch({
      users: {
        [OWNER]: { name: OWNER },
        [OTHER]: { name: `${OTHER.slice(0, 8)}…`, enName: "同事乙" },
      },
    });
    const orch = new RelayOrchestrator({ config: config(), store, fetchImpl, now: () => 5_000 });
    await orch.handleFeishuMessage(
      APP,
      message({ messageId: "om_whom000000000004", text: "别念id", senderOpenId: OWNER, senderName: OWNER.slice(0, 12) })
    );
    await orch.handleFeishuMessage(APP, message({ messageId: "om_whom000000000005", text: "英文名", senderOpenId: OTHER }));
    const bodies = envelopes(calls, fetchImpl);
    expect(bodies[0]?.from_whom).toEqual({ open_id: OWNER, is_owner: true });
    expect(bodies[0]?.from_whom).not.toHaveProperty("name");
    expect(bodies[1]?.from_whom).toEqual({ open_id: OTHER, name: "同事乙", is_owner: false });
  });

  it("still dispatches when the name lookup is forbidden or throws", async () => {
    const store = new MemoryRelayStore();
    await store.setBindingOwner(PILOT, OWNER, 5_000);
    const denied = contactFetch({ users: { [OWNER]: "permission" } });
    const deniedOrch = new RelayOrchestrator({ config: config(), store, fetchImpl: denied.fetchImpl, now: () => 5_000 });
    const first = await deniedOrch.handleFeishuMessage(
      APP,
      message({ messageId: "om_whom000000000006", text: "权限不够也要派", senderOpenId: OWNER })
    );
    expect(first.action).toBe("dispatched");
    const deniedBody = envelopes(denied.calls, denied.fetchImpl).at(-1);
    expect(deniedBody?.from_whom).toEqual({ open_id: OWNER, is_owner: true });
    expect(deniedBody?.message.text).toBe("权限不够也要派");

    const thrown = contactFetch({ users: { [OTHER]: "throw" } });
    const thrownOrch = new RelayOrchestrator({ config: config(), store, fetchImpl: thrown.fetchImpl, now: () => 6_000 });
    const second = await thrownOrch.handleFeishuMessage(
      APP,
      message({ messageId: "om_whom000000000007", text: "接口挂了也要派", senderOpenId: OTHER })
    );
    expect(second.action).toBe("dispatched");
    const thrownBody = envelopes(thrown.calls, thrown.fetchImpl).at(-1);
    expect(thrownBody?.from_whom).toEqual({ open_id: OTHER, is_owner: false });
    expect(thrownBody?.from_whom).not.toHaveProperty("name");
  });

  it("keeps prior_turns isolated by sender while from_whom changes", async () => {
    const store = new MemoryRelayStore();
    await store.setBindingOwner(PILOT, OWNER, 5_000);
    const { fetchImpl, calls } = contactFetch({
      users: {
        [OWNER]: { name: "所有者" },
        [OTHER]: { name: "同事甲" },
      },
    });
    const orch = new RelayOrchestrator({ config: config(), store, fetchImpl, now: () => 5_000 });
    const rootId = "om_whomroot00000001";
    await orch.handleFeishuMessage(
      APP,
      message({ messageId: "om_whom000000000008", text: "只有我", senderOpenId: OWNER, rootId })
    );
    await orch.handleFeishuMessage(
      APP,
      message({ messageId: "om_whom000000000009", text: "别人的话", senderOpenId: OTHER, rootId })
    );
    await orch.handleFeishuMessage(
      APP,
      message({ messageId: "om_whom000000000010", text: "又是我", senderOpenId: OWNER, rootId })
    );
    const bodies = envelopes(calls, fetchImpl);
    expect(bodies[1]?.message.prior_turns ?? []).not.toContain("user:只有我");
    expect(bodies[1]?.from_whom).toEqual({ open_id: OTHER, name: "同事甲", is_owner: false });
    expect(bodies[2]?.message.prior_turns).toEqual(["user:只有我"]);
    expect(bodies[2]?.message.prior_turns).not.toContain("user:别人的话");
    expect(bodies[2]?.from_whom).toEqual({ open_id: OWNER, name: "所有者", is_owner: true });
    expect(await store.getTurns(PILOT, CHAT, OWNER, rootId)).toEqual(["user:只有我", "user:又是我"]);
    expect(await store.getTurns(PILOT, CHAT, OTHER, rootId)).toEqual(["user:别人的话"]);
  });

  it("leaves is_owner false when nobody is bound, and still attaches a looked-up name", async () => {
    const store = new MemoryRelayStore();
    const { fetchImpl, calls } = contactFetch({ users: { [OTHER]: { name: "还没绑定的人" } } });
    const orch = new RelayOrchestrator({ config: config(), store, fetchImpl, now: () => 5_000 });
    const result = await orch.handleFeishuMessage(
      APP,
      message({ messageId: "om_whom000000000011", text: "先说话", senderOpenId: OTHER })
    );
    expect(result.action).toBe("dispatched");
    const body = envelopes(calls, fetchImpl).at(-1);
    expect(body?.from_whom).toEqual({ open_id: OTHER, name: "还没绑定的人", is_owner: false });
    expect(body?.owner_bind?.code).toMatch(/^[0-9]{6}$/);
  });
});
