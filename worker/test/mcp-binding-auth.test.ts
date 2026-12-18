import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadRelayConfig } from "../src/config";
import type { BindingConfig, RelayConfig } from "../src/config";
import type { Env } from "../src/env";
import { isFeishuContactLookupUrl } from "../src/feishu/contact-lookup";
import { isFeishuJoinedChatListUrl } from "../src/feishu/joined-chat-lookup";
import { describeFeishuBindings } from "../src/feishu/readiness";
import worker from "../src/index";
import { INVALID_MCP_BEARER, resolveDirectSendCaller, resolveMcpCaller } from "../src/http/auth";
import { forbiddenDirectCallerFields } from "../src/relay/direct-target";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { insertPlainBinding } from "../src/store/binding-settings";
import { renderMcpBearerUpdateSql } from "../src/store/binding-plain-sql";
import { MemoryRelayStore } from "../src/store/memory-store";
import { safeJsonForLog } from "../src/lib/redact";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SETTINGS_SQL = readFileSync(new URL("../migrations/0006_binding_settings.sql", import.meta.url), "utf8");
const PLAIN_SQL = readFileSync(new URL("../migrations/0008_binding_plain_secrets.sql", import.meta.url), "utf8");
const MCP_SQL = readFileSync(new URL("../migrations/0009_binding_mcp_bearer.sql", import.meta.url), "utf8");

const SHARED = "test-mcp-bearer-secret-32chars";
const WU_BEARER = "fixture-wu-mcp-bearer-32chars";
const ANY_BEARER = "fixture-any-mcp-bearer-32chars";
const JIANG_APP = "cli_jiangfixtureapp";
const WU_APP = "cli_wufixtureapp01";
const ANY_APP = "cli_anybotfixture01";
const JIANG_SECRET = "jiang-app-secret-fixture";
const WU_SECRET = "wu-app-secret-fixture-value";
const ANY_SECRET = "any-app-secret-fixture-value";
const JIANG_OPEN = "ou_jiangknownuser0001";
const WU_OPEN = "ou_wuknownuser000001";
const ANY_OPEN = "ou_anyknownuser000001";
const WU_ALLOW = "ou_wuallowlisted0001";
const CONTACT_OPEN = "ou_wucontactuser0001";
const JIANG_CHAT = "oc_jiangknownchat0001";
const WU_CHAT = "oc_wuknownchat000001";
const JIANG_BOT = "ou_jiangbotopenhealth1";
const WU_BOT = "ou_wubotopenhealth0001";
const JIANG_ENCRYPT = "jiang-encrypt-key-fixture";
const JIANG_VERIFY = "jiang-verify-token-fixture";

const SECRET_MARKERS = [SHARED, WU_BEARER, ANY_BEARER, JIANG_SECRET, WU_SECRET, ANY_SECRET, JIANG_ENCRYPT, JIANG_VERIFY, JIANG_BOT, WU_BOT];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function openDb(schema: "plain" | "mcp"): { relay: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  raw.exec(SETTINGS_SQL);
  raw.exec(PLAIN_SQL);
  if (schema === "mcp") raw.exec(MCP_SQL);
  const relay = {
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
  return { relay, raw };
}

function pilotEnv(db: D1Database, extra: Record<string, string> = {}): Env {
  return {
    RELAY_DB: db,
    RELAY_MCP_HTTP_BEARER: SHARED,
    RELAY_DRY_RUN: "true",
    PILOT_BINDING_ID: "pilot-jiang-sicheng",
    PILOT_GROK_BOT_ID: "11111111-1111-4111-8111-111111111111",
    PILOT_FEISHU_APP_ID: JIANG_APP,
    PILOT_FEISHU_DOMAIN: "https://open.feishu.cn",
    PILOT_FEISHU_APP_SECRET: JIANG_SECRET,
    PILOT_FEISHU_ENCRYPT_KEY: JIANG_ENCRYPT,
    PILOT_FEISHU_VERIFICATION_TOKEN: JIANG_VERIFY,
    PILOT_FEISHU_BOT_OPEN_ID: JIANG_BOT,
    ...extra,
  } as Env;
}

const wuRow = {
  binding_id: "pilot-wu-sichun",
  grok_bot_id: "22222222-2222-4222-8222-222222222222",
  feishu_app_id: WU_APP,
  feishu_domain: "https://open.feishu.cn",
  bot_open_id: WU_BOT,
  group_response: "mention" as const,
};

function binding(partial: Partial<BindingConfig> & Pick<BindingConfig, "bindingId" | "feishuAppId">): BindingConfig {
  return {
    feishuDomain: "https://open.feishu.cn",
    directAllowlist: [],
    ...partial,
  };
}

function liveConfig(bindings: BindingConfig[], extra?: Partial<RelayConfig>): RelayConfig {
  return {
    masterDryRun: false,
    grokDispatchLive: false,
    feishuEgressLive: true,
    mcpHttpBearer: SHARED,
    enablePilotSyntheticIngress: false,
    capabilityTtlMs: 60_000,
    dedupTtlMs: 86_400_000,
    liveUntilMs: null,
    directHourlyLimit: 10,
    bindings,
    ...extra,
  };
}

function request(bearer: string, path = "/mcp"): Request {
  return new Request(`https://relay.example${path}`, { headers: { authorization: `Bearer ${bearer}` } });
}

type Recorded = { url: string; body: string; authorization: string };

function feishuFetch() {
  const calls: Recorded[] = [];
  const issued = new Map<string, { app_id: string; app_secret: string }>();
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = String(init?.body ?? "");
    const authorization = new Headers(init?.headers).get("authorization") ?? "";
    calls.push({ url, body, authorization });
    if (url.includes("/open-apis/search/v1/user")) throw new Error(`official user search is forbidden: ${url}`);
    if (url.includes("/tenant_access_token/internal")) {
      const parsed = JSON.parse(body) as { app_id: string; app_secret: string };
      const token = `t-${parsed.app_id}`;
      issued.set(token, parsed);
      return jsonResponse({ code: 0, tenant_access_token: token, expire: 7200 });
    }
    if (isFeishuJoinedChatListUrl(url)) return jsonResponse({ code: 0, data: { items: [], has_more: false } });
    if (url.includes("/open-apis/contact/v3/scopes")) {
      const token = authorization.replace(/^Bearer /, "");
      const app = issued.get(token);
      if (app?.app_id !== WU_APP) return jsonResponse({ code: 0, data: { user_ids: [], department_ids: [] } });
      return jsonResponse({ code: 0, data: { user_ids: [CONTACT_OPEN], department_ids: [] } });
    }
    if (url.includes("/open-apis/contact/v3/users/find_by_department")) {
      return jsonResponse({ code: 0, data: { items: [] } });
    }
    if (/\/open-apis\/contact\/v3\/departments\/[^/]+\/children/.test(url)) {
      return jsonResponse({ code: 0, data: { items: [] } });
    }
    if (/\/open-apis\/contact\/v3\/users\//.test(url)) {
      const openId = decodeURIComponent(url.split("/open-apis/contact/v3/users/")[1]?.split("?")[0] ?? "");
      return jsonResponse({ code: 0, data: { user: { open_id: openId, name: openId === CONTACT_OPEN ? "通讯录甲" : "" } } });
    }
    if (url.includes("/open-apis/im/v1/messages")) {
      return jsonResponse({ code: 0, data: { message_id: "om_directsent0000001", chat_id: "oc_directchat00000001" } });
    }
    throw new Error(`unexpected url ${url}`);
  });
  return { fetchImpl, calls };
}

function tokenBodies(calls: Recorded[]): Array<{ app_id: string; app_secret: string }> {
  return calls.filter((call) => call.url.includes("/tenant_access_token/internal")).map((call) => JSON.parse(call.body));
}

function messageBodies(calls: Recorded[]): Array<{ receive_id: string }> {
  return calls
    .filter((call) => /\/open-apis\/im\/v1\/messages\?receive_id_type=/.test(call.url))
    .map((call) => JSON.parse(call.body));
}

function executionContext(): ExecutionContext {
  return { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("per-binding MCP bearer", () => {
  it("documents 0009 as schema only and keeps the shared bearer off the new column", () => {
    expect(MCP_SQL).toContain("Do not apply this file to production");
    expect(MCP_SQL).toContain("ALTER TABLE binding_settings ADD COLUMN mcp_http_bearer TEXT");
    expect(MCP_SQL).toContain("CREATE UNIQUE INDEX IF NOT EXISTS idx_binding_settings_mcp_bearer");
    expect(MCP_SQL).not.toContain("DROP TABLE");
    expect(MCP_SQL.match(/;/g)).toHaveLength(2);
    const doc = readFileSync(new URL("../../docs/BINDING_SECRETS_ZH.md", import.meta.url), "utf8");
    expect(doc).toContain("0009_binding_mcp_bearer.sql");
    expect(doc).toContain("mcp_http_bearer");
    expect(doc).toContain("pilot-wu-sichun");
    expect(doc).toContain("一次一条");
    expect(doc).not.toContain(WU_BEARER);
    expect(doc).not.toContain(SHARED);
    const stage = readFileSync(new URL("../../docs/STAGE_FEISHU_CHAT_ZH.md", import.meta.url), "utf8");
    expect(stage).not.toContain("交叉会话规则尚未部署");
    expect(stage).not.toContain("交叉会话规则只存在于当前仓库");
    expect(stage).not.toContain("当前试点绑定");
    expect(stage).not.toContain("范围锁在");
    expect(stage).toContain("use_feishu_send_reply");
    expect(stage).toContain("mcp_http_bearer");
    expect(stage).toContain("mcp_bearer");
    expect(stage).toContain("只填自己的钥匙");
    expect(stage).toContain("invalid_mcp_bearer");
    expect(stage).toContain("私聊");
    expect(doc).toContain("mcp_bearer");
    expect(doc).toContain("记忆");
    expect(doc).toContain("私聊");
    expect(doc).toContain("invalid_mcp_bearer");
    const connector = readFileSync(new URL("../../connector/README_ZH.md", import.meta.url), "utf8");
    expect(connector).toContain("mcp_bearer");
    expect(connector).toContain("只填自己的钥匙");
    expect(connector).not.toContain(WU_BEARER);
    expect(connector).not.toContain(SHARED);
    const tool = readFileSync(new URL("../src/mcp/create-mcp-server.ts", import.meta.url), "utf8");
    expect(tool).not.toContain("尚未部署");
    expect(tool).not.toContain("当前试点绑定");
    expect(tool).toContain("headerBindingId: callerBindingId");
    expect(tool).toContain("resolveDirectSendCaller");
    const replyAt = tool.indexOf('server.registerTool(\n    "feishu_send_reply"');
    const skipAt = tool.indexOf('server.registerTool(\n    "feishu_skip_reply"');
    const directAt = tool.indexOf('server.registerTool(\n    "feishu_send_direct"');
    expect(replyAt).toBeGreaterThan(0);
    expect(skipAt).toBeGreaterThan(replyAt);
    expect(directAt).toBeGreaterThan(skipAt);
    expect(tool.slice(replyAt, skipAt)).not.toContain("resolveDirectSendCaller");
    expect(tool.slice(replyAt, skipAt)).not.toContain("mcp_bearer");
    expect(tool.slice(skipAt, directAt)).not.toContain("mcp_bearer");
    expect(tool.slice(directAt)).toContain("mcp_bearer");
    const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    expect(index).toContain("buildMcpServer(orchestrator, caller.bindingId, config)");
    expect(index).not.toContain("PILOT_DIRECT_BINDING_ID");
    expect(readFileSync(new URL("../src/relay/orchestrator.ts", import.meta.url), "utf8")).not.toContain("PILOT_DIRECT_BINDING_ID");
    const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
    expect(toml).toContain("[observability]\nenabled = true");
    expect(toml).toContain('"* * * * *"');
    expect(toml).toContain('"0 * * * *"');
    expect(toml).not.toContain("RELAY_WU_MCP");
  });

  it("loads a stored MCP bearer without taking the pilot's env secrets, and still loads secrets before 0009", async () => {
    const older = openDb("plain");
    expect((await insertPlainBinding(older.relay, wuRow, { appSecret: WU_SECRET }, 10)).ok).toBe(true);
    const olderConfig = await loadRelayConfig(pilotEnv(older.relay));
    expect(olderConfig.bindings.map((item) => item.bindingId)).toEqual(["pilot-jiang-sicheng", "pilot-wu-sichun"]);
    expect(olderConfig.bindings[0]?.feishuAppSecret).toBe(JIANG_SECRET);
    expect(olderConfig.bindings[1]?.feishuAppSecret).toBe(WU_SECRET);
    expect(olderConfig.bindings[1]?.mcpHttpBearer).toBeUndefined();

    const { relay, raw } = openDb("mcp");
    expect((await insertPlainBinding(relay, wuRow, { appSecret: WU_SECRET }, 10)).ok).toBe(true);
    raw.exec(renderMcpBearerUpdateSql("pilot-wu-sichun", `  ${WU_BEARER}\n`, 11));
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line) => {
      logs.push(String(line));
    });
    const config = await loadRelayConfig(pilotEnv(relay));
    spy.mockRestore();
    expect(logs.join("\n")).not.toContain(WU_BEARER);
    expect(safeJsonForLog({ mcp_http_bearer: WU_BEARER, mcpHttpBearer: WU_BEARER })).not.toContain(WU_BEARER);
    expect(config.bindings[0]?.mcpHttpBearer).toBeUndefined();
    expect(config.bindings[0]?.feishuAppSecret).toBe(JIANG_SECRET);
    expect(config.bindings[1]?.bindingId).toBe("pilot-wu-sichun");
    expect(config.bindings[1]?.mcpHttpBearer).toBe(WU_BEARER);
    expect(config.bindings[1]?.feishuAppSecret).toBe(WU_SECRET);
    expect(config.mcpHttpBearer).toBe(SHARED);

    const clash = openDb("mcp");
    expect((await insertPlainBinding(clash.relay, wuRow, { appSecret: WU_SECRET }, 1)).ok).toBe(true);
    expect(
      (
        await insertPlainBinding(
          clash.relay,
          { ...wuRow, binding_id: "pilot-any-bot", feishu_app_id: ANY_APP, bot_open_id: "ou_anybotopenhealth01" },
          { appSecret: ANY_SECRET },
          2
        )
      ).ok
    ).toBe(true);
    clash.raw.exec(renderMcpBearerUpdateSql("pilot-wu-sichun", WU_BEARER, 3));
    expect(() => clash.raw.exec(renderMcpBearerUpdateSql("pilot-any-bot", WU_BEARER, 4))).toThrow();

    raw.exec(`UPDATE binding_settings SET mcp_http_bearer = 'short' WHERE binding_id = 'pilot-wu-sichun'`);
    const ignored = await loadRelayConfig(pilotEnv(relay));
    expect(ignored.bindings[1]?.mcpHttpBearer).toBeUndefined();
    expect(ignored.bindings[1]?.feishuAppSecret).toBe(WU_SECRET);
  });

  it("rejects a caller-supplied binding and keeps each bearer on its own Feishu app", async () => {
    expect(forbiddenDirectCallerFields({ text: "hi", binding_id: "pilot-wu-sichun", chat_id: "oc_x" })).toEqual([
      "chat_id",
      "binding_id",
    ]);
    const jiang = binding({
      bindingId: "pilot-jiang-sicheng",
      feishuAppId: JIANG_APP,
      feishuAppSecret: JIANG_SECRET,
    });
    const wu = binding({
      bindingId: "pilot-wu-sichun",
      feishuAppId: WU_APP,
      feishuAppSecret: WU_SECRET,
      mcpHttpBearer: WU_BEARER,
      directAllowlist: [{ alias: "吴同事", kind: "p2p", receiveIdType: "open_id", receiveId: WU_ALLOW }],
    });
    const anyBot = binding({
      bindingId: "pilot-any-bot",
      feishuAppId: ANY_APP,
      feishuAppSecret: ANY_SECRET,
      mcpHttpBearer: ANY_BEARER,
    });
    const config = liveConfig([jiang, wu, anyBot]);
    expect(resolveMcpCaller(request(SHARED), config)?.bindingId).toBe("pilot-jiang-sicheng");
    expect(resolveMcpCaller(request(WU_BEARER), config)?.bindingId).toBe("pilot-wu-sichun");
    expect(resolveMcpCaller(request(ANY_BEARER), config)?.bindingId).toBe("pilot-any-bot");
    expect(resolveMcpCaller(request("not-a-real-bearer"), config)).toBeUndefined();
    expect(resolveMcpCaller(request(SHARED, "/mcp/pilot-wu-sichun"), config)?.bindingId).toBe("pilot-jiang-sicheng");

    const copied = liveConfig([
      jiang,
      binding({ ...wu, mcpHttpBearer: SHARED }),
      anyBot,
    ]);
    expect(resolveMcpCaller(request(SHARED), copied)?.bindingId).toBe("pilot-jiang-sicheng");
    expect(resolveMcpCaller(request(ANY_BEARER), copied)?.bindingId).toBe("pilot-any-bot");

    const duplicated = liveConfig([
      jiang,
      wu,
      binding({ ...anyBot, mcpHttpBearer: WU_BEARER }),
    ]);
    expect(resolveMcpCaller(request(WU_BEARER), duplicated)).toBeUndefined();

    const renamed = liveConfig([
      binding({ bindingId: "pilot-renamed", feishuAppId: ANY_APP, feishuAppSecret: ANY_SECRET, mcpHttpBearer: ANY_BEARER }),
    ]);
    expect(resolveMcpCaller(request(SHARED), renamed)?.bindingId).toBe("pilot-jiang-sicheng");
    const missing = new RelayOrchestrator({ config: renamed, store: new MemoryRelayStore(), now: () => 5_000 });
    const notJiang = await missing.completeFeishuDirect({
      bindingId: resolveMcpCaller(request(SHARED), renamed)!.bindingId,
      text: "不该发给别人",
      idempotencyKey: "missing-jiang",
    });
    expect(notJiang).toEqual({ ok: false, error: "binding_not_found" });

    const { fetchImpl, calls } = feishuFetch();
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config, store, fetchImpl, now: () => 5_000 });
    await store.upsertKnownDirectTarget({
      bindingId: "pilot-jiang-sicheng",
      kind: "p2p",
      receiveId: JIANG_OPEN,
      receiveIdType: "open_id",
      displayName: "蒋的会话",
      chatId: JIANG_CHAT,
      updatedAtMs: 1,
    });
    await store.upsertKnownDirectTarget({
      bindingId: "pilot-wu-sichun",
      kind: "p2p",
      receiveId: WU_OPEN,
      receiveIdType: "open_id",
      displayName: "吴的会话",
      chatId: WU_CHAT,
      updatedAtMs: 1,
    });
    await store.upsertKnownDirectTarget({
      bindingId: "pilot-any-bot",
      kind: "p2p",
      receiveId: ANY_OPEN,
      receiveIdType: "open_id",
      displayName: "其他会话",
      chatId: "oc_anyknownchat000001",
      updatedAtMs: 1,
    });

    async function send(bearer: string, idempotencyKey: string, target?: string) {
      const caller = resolveMcpCaller(request(bearer), config);
      expect(caller).toBeTruthy();
      const before = calls.length;
      const result = await orch.completeFeishuDirect({
        bindingId: caller!.bindingId,
        text: "你好",
        idempotencyKey,
        target,
      });
      return { result, fresh: calls.slice(before) };
    }

    const asJiang = await send(SHARED, "direct-jiang", "蒋的会话");
    expect(asJiang.result).toMatchObject({ ok: true, dryRun: false });
    expect(tokenBodies(asJiang.fresh)).toEqual([{ app_id: JIANG_APP, app_secret: JIANG_SECRET }]);
    expect(messageBodies(asJiang.fresh)[0]).toMatchObject({
      receive_id: JIANG_OPEN,
      msg_type: "text",
      content: JSON.stringify({ text: "你好" }),
    });

    const asWu = await send(WU_BEARER, "direct-wu", "吴的会话");
    expect(asWu.result.ok).toBe(true);
    expect(tokenBodies(asWu.fresh)).toEqual([{ app_id: WU_APP, app_secret: WU_SECRET }]);
    expect(messageBodies(asWu.fresh)[0]?.receive_id).toBe(WU_OPEN);

    const crossed = await send(WU_BEARER, "direct-wu-not-jiang", "蒋的会话");
    expect(crossed.result).toEqual({ ok: false, error: "target_not_found" });
    expect(tokenBodies(crossed.fresh).every((token) => token.app_id === WU_APP)).toBe(true);
    expect(messageBodies(crossed.fresh)).toEqual([]);

    const asAny = await send(ANY_BEARER, "direct-any", "其他会话");
    expect(asAny.result.ok).toBe(true);
    expect(tokenBodies(asAny.fresh)).toEqual([{ app_id: ANY_APP, app_secret: ANY_SECRET }]);
    expect(messageBodies(asAny.fresh)[0]?.receive_id).toBe(ANY_OPEN);

    const allow = await send(WU_BEARER, "direct-wu-allow", "吴同事");
    expect(allow.result.ok).toBe(true);
    expect(allow.fresh.some((call) => isFeishuContactLookupUrl(call.url))).toBe(false);
    expect(messageBodies(allow.fresh)[0]?.receive_id).toBe(WU_ALLOW);

    const jiangMiss = await send(SHARED, "direct-jiang-miss", "吴同事");
    expect(jiangMiss.result).toEqual({ ok: false, error: "target_not_found" });
    expect(tokenBodies(jiangMiss.fresh).every((token) => token.app_id === JIANG_APP && token.app_secret === JIANG_SECRET)).toBe(true);
    expect(messageBodies(jiangMiss.fresh)).toEqual([]);

    const contact = await send(WU_BEARER, "direct-wu-contact", "通讯录甲");
    expect(contact.result.ok).toBe(true);
    expect(tokenBodies(contact.fresh).every((token) => token.app_id === WU_APP && token.app_secret === WU_SECRET)).toBe(true);
    expect(messageBodies(contact.fresh)[0]?.receive_id).toBe(CONTACT_OPEN);

    await store.putContext({
      capabilityToken: "rcap_wu_open",
      bindingId: "pilot-wu-sichun",
      feishuAppId: WU_APP,
      chatId: WU_CHAT,
      chatKind: "p2p",
      messageId: "om_wuinbound00000001",
      senderOpenId: WU_OPEN,
      userText: "在吗",
      createdAtMs: 1_000,
      expiresAtMs: 9_000,
      mentionedBot: false,
      replyCompleted: false,
    });
    const wuBlocked = await send(WU_BEARER, "direct-wu-open");
    expect(wuBlocked.result).toEqual({ ok: false, error: "use_feishu_send_reply" });
    expect(messageBodies(wuBlocked.fresh)).toEqual([]);
    const jiangStill = await send(SHARED, "direct-jiang-while-wu-open", "蒋的会话");
    expect(jiangStill.result.ok).toBe(true);
    expect(tokenBodies(jiangStill.fresh)[0]).toEqual({ app_id: JIANG_APP, app_secret: JIANG_SECRET });

    const quotaWu = binding({
      bindingId: "pilot-wu-sichun",
      feishuAppId: WU_APP,
      feishuAppSecret: WU_SECRET,
      mcpHttpBearer: WU_BEARER,
    });
    const limitedStore = new MemoryRelayStore();
    const limitedOrch = new RelayOrchestrator({
      config: liveConfig([jiang, quotaWu], { directHourlyLimit: 1 }),
      store: limitedStore,
      fetchImpl: feishuFetch().fetchImpl,
      now: () => 5_000,
    });
    await limitedStore.upsertKnownDirectTarget({
      bindingId: "pilot-jiang-sicheng",
      kind: "p2p",
      receiveId: JIANG_OPEN,
      receiveIdType: "open_id",
      chatId: JIANG_CHAT,
      updatedAtMs: 1,
    });
    await limitedStore.upsertKnownDirectTarget({
      bindingId: "pilot-wu-sichun",
      kind: "p2p",
      receiveId: WU_OPEN,
      receiveIdType: "open_id",
      chatId: WU_CHAT,
      updatedAtMs: 1,
    });
    expect(
      (
        await limitedOrch.completeFeishuDirect({
          bindingId: "pilot-jiang-sicheng",
          text: "一",
          idempotencyKey: "quota-jiang-1",
        })
      ).ok
    ).toBe(true);
    expect(
      await limitedOrch.completeFeishuDirect({
        bindingId: "pilot-jiang-sicheng",
        text: "二",
        idempotencyKey: "quota-jiang-2",
      })
    ).toEqual({ ok: false, error: "direct_rate_limited" });
    expect(
      (
        await limitedOrch.completeFeishuDirect({
          bindingId: "pilot-wu-sichun",
          text: "吴仍可发",
          idempotencyKey: "quota-wu-1",
        })
      ).ok
    ).toBe(true);
  });

  it("reports ingress readiness for every loaded binding and does not echo secrets", async () => {
    const { relay, raw } = openDb("mcp");
    expect((await insertPlainBinding(relay, wuRow, { appSecret: WU_SECRET }, 10)).ok).toBe(true);
    raw.exec(renderMcpBearerUpdateSql("pilot-wu-sichun", WU_BEARER, 11));
    const env = pilotEnv(relay, { ENABLE_PILOT_SYNTHETIC_INGRESS: "true" });
    const config = await loadRelayConfig(env);
    const listed = describeFeishuBindings(config);
    expect(listed.map((item) => item.binding_id)).toEqual(["pilot-jiang-sicheng", "pilot-wu-sichun"]);
    expect(listed[0]?.feishu_crypto_ingress.status).toBe("configured_unverified");
    expect(listed[1]?.feishu_crypto_ingress.status).toBe("fail_closed");
    expect(listed[1]?.feishu_crypto_ingress.blockers).toContain("binding_encrypt_key");
    expect(listed[1]?.feishu_crypto_ingress.blockers).not.toContain("PILOT_FEISHU_ENCRYPT_KEY");
    expect(listed[1]?.feishu_app_secret_present).toBe(true);

    const health = await worker.fetch(new Request("https://relay.example/healthz"), env, executionContext());
    expect(health.status).toBe(200);
    const body = await health.json() as {
      feishu_crypto_ingress: { status: string };
      feishu_bindings: typeof listed;
    };
    expect(body.feishu_crypto_ingress.status).toBe("configured_unverified");
    expect(body.feishu_bindings).toEqual(listed);
    const text = JSON.stringify(body);
    for (const marker of SECRET_MARKERS) expect(text).not.toContain(marker);
    expect(Object.keys(body.feishu_bindings[0] ?? {}).sort()).toEqual([
      "binding_id",
      "feishu_app_secret_present",
      "feishu_crypto_ingress",
    ]);

    const wrong = await worker.fetch(
      new Request("https://relay.example/mcp", { method: "POST", headers: { authorization: "Bearer not-a-real-bearer" }, body: "{}" }),
      env,
      executionContext()
    );
    expect(wrong.status).toBe(401);
    const impersonatePath = await worker.fetch(
      new Request("https://relay.example/mcp/pilot-wu-sichun", {
        method: "POST",
        headers: { authorization: `Bearer ${SHARED}` },
        body: "{}",
      }),
      env,
      executionContext()
    );
    expect(impersonatePath.status).toBe(404);

    const pilotAsWu = await worker.fetch(
      new Request("https://relay.example/pilot/synthetic-ingress", {
        method: "POST",
        headers: { authorization: `Bearer ${WU_BEARER}`, "content-type": "application/json" },
        body: "{}",
      }),
      env,
      executionContext()
    );
    expect(pilotAsWu.status).toBe(401);
    const pilotAsJiang = await worker.fetch(
      new Request("https://relay.example/pilot/synthetic-ingress", {
        method: "POST",
        headers: { authorization: `Bearer ${SHARED}`, "content-type": "application/json" },
        body: "not-json",
      }),
      env,
      executionContext()
    );
    expect(pilotAsJiang.status).toBe(400);

    const seen: string[] = [];
    const spy = vi.spyOn(RelayOrchestrator.prototype, "completeFeishuDirect").mockImplementation(async (args) => {
      seen.push(args.bindingId);
      return { ok: true, dryRun: true };
    });
    const wuClient = await connect(env, WU_BEARER);
    const wuTools = await wuClient.listTools();
    const direct = wuTools.tools.find((tool) => tool.name === "feishu_send_direct");
    expect(direct?.description).toContain("pilot-jiang-sicheng");
    expect(direct?.description).not.toContain("尚未部署");
    expect(direct?.description).not.toContain("当前试点绑定");
    const wuCall = await wuClient.callTool({
      name: "feishu_send_direct",
      arguments: { text: "吴的主动消息", idempotency_key: "mcp-wu" },
    });
    expect(wuCall.isError).not.toBe(true);
    expect(seen).toEqual(["pilot-wu-sichun"]);
    await wuClient.close();

    seen.length = 0;
    const jiangClient = await connect(env, SHARED);
    const jiangCall = await jiangClient.callTool({
      name: "feishu_send_direct",
      arguments: { text: "蒋的主动消息", idempotency_key: "mcp-jiang", binding_id: "pilot-wu-sichun" },
    });
    expect(seen.every((id) => id === "pilot-jiang-sicheng")).toBe(true);
    expect(seen).not.toContain("pilot-wu-sichun");
    if (seen.length === 0) expect(jiangCall.isError).toBe(true);
    await jiangClient.close();
    spy.mockRestore();
  });

  it("prints one UPDATE from the environment and refuses a bearer on argv", () => {
    const script = path.join(ROOT, "scripts/print-binding-mcp-bearer-sql.ts");
    expect(readFileSync(script, "utf8")).not.toContain(WU_BEARER);
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", script, "--binding-id", "pilot-wu-sichun", "--now-ms", "1700000000000"],
      { cwd: ROOT, encoding: "utf8", env: { PATH: process.env.PATH ?? "", BINDING_MCP_HTTP_BEARER: WU_BEARER } }
    );
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain(WU_BEARER);
    expect(result.stdout).toContain("UPDATE binding_settings");
    expect(result.stdout).toContain(WU_BEARER);
    expect(result.stdout).toContain("pilot-wu-sichun");
    const { raw } = openDb("mcp");
    raw.exec(
      `INSERT INTO binding_settings (
        binding_id, feishu_app_id, feishu_domain, group_response, created_at_ms, updated_at_ms
      ) VALUES ('pilot-wu-sichun', '${WU_APP}', 'https://open.feishu.cn', 'mention', 1, 1)`
    );
    raw.exec(result.stdout.split("\n").filter((line) => !line.startsWith("--")).join("\n"));
    const row = raw.prepare(`SELECT mcp_http_bearer FROM binding_settings WHERE binding_id = ?`).get("pilot-wu-sichun") as {
      mcp_http_bearer: string;
    };
    expect(row.mcp_http_bearer).toBe(WU_BEARER);

    const rejected = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", script, "--binding-id", "pilot-wu-sichun", "--bearer", WU_BEARER],
      { cwd: ROOT, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } }
    );
    expect(rejected.status).not.toBe(0);
    expect(rejected.stderr).toContain("secret_on_argv");
    expect(rejected.stderr).not.toContain(WU_BEARER);
    expect(rejected.stdout).not.toContain(WU_BEARER);
  });

  it("selects feishu_send_direct from the body bearer and fail-closes a bad one", async () => {
    const jiang = binding({
      bindingId: "pilot-jiang-sicheng",
      feishuAppId: JIANG_APP,
      feishuAppSecret: JIANG_SECRET,
    });
    const wu = binding({
      bindingId: "pilot-wu-sichun",
      feishuAppId: WU_APP,
      feishuAppSecret: WU_SECRET,
      mcpHttpBearer: WU_BEARER,
    });
    const anyBot = binding({
      bindingId: "pilot-any-bot",
      feishuAppId: ANY_APP,
      feishuAppSecret: ANY_SECRET,
      mcpHttpBearer: ANY_BEARER,
    });
    const config = liveConfig([jiang, wu, anyBot]);
    expect(resolveDirectSendCaller({ headerBindingId: "pilot-wu-sichun", bodyBearer: undefined, config })).toEqual({
      ok: true,
      bindingId: "pilot-wu-sichun",
    });
    expect(resolveDirectSendCaller({ headerBindingId: "pilot-wu-sichun", bodyBearer: SHARED, config })).toEqual({
      ok: true,
      bindingId: "pilot-jiang-sicheng",
    });
    expect(resolveDirectSendCaller({ headerBindingId: "pilot-jiang-sicheng", bodyBearer: `  ${WU_BEARER}  `, config })).toEqual({
      ok: true,
      bindingId: "pilot-wu-sichun",
    });
    for (const bodyBearer of ["", "   ", "short-bearer", "Bearer " + WU_BEARER, JIANG_APP, "pilot-wu-sichun", ANY_SECRET, null]) {
      expect(resolveDirectSendCaller({ headerBindingId: "pilot-jiang-sicheng", bodyBearer, config })).toEqual({
        ok: false,
        error: INVALID_MCP_BEARER,
      });
    }
    const duplicated = liveConfig([jiang, wu, binding({ ...anyBot, mcpHttpBearer: WU_BEARER })]);
    expect(resolveDirectSendCaller({ headerBindingId: "pilot-jiang-sicheng", bodyBearer: WU_BEARER, config: duplicated })).toEqual({
      ok: false,
      error: INVALID_MCP_BEARER,
    });
    const copied = liveConfig([jiang, binding({ ...wu, mcpHttpBearer: SHARED })]);
    expect(resolveDirectSendCaller({ headerBindingId: "pilot-wu-sichun", bodyBearer: SHARED, config: copied })).toEqual({
      ok: true,
      bindingId: "pilot-jiang-sicheng",
    });
    expect(resolveMcpCaller(request("short-bearer"), liveConfig([jiang, binding({ ...wu, mcpHttpBearer: "short-bearer" })]))).toBeUndefined();
    const renamed = liveConfig([
      binding({ bindingId: "pilot-renamed", feishuAppId: ANY_APP, feishuAppSecret: ANY_SECRET, mcpHttpBearer: ANY_BEARER }),
    ]);
    const sharedOnRenamed = resolveDirectSendCaller({ headerBindingId: "pilot-renamed", bodyBearer: SHARED, config: renamed });
    expect(sharedOnRenamed).toEqual({ ok: true, bindingId: "pilot-jiang-sicheng" });
    const missing = new RelayOrchestrator({ config: renamed, store: new MemoryRelayStore(), now: () => 5_000 });
    expect(
      await missing.completeFeishuDirect({
        bindingId: sharedOnRenamed.ok ? sharedOnRenamed.bindingId : "pilot-renamed",
        text: "不该发给改名后的绑定",
        idempotencyKey: "body-shared-missing-jiang",
      })
    ).toEqual({ ok: false, error: "binding_not_found" });

    const { relay, raw } = openDb("mcp");
    expect((await insertPlainBinding(relay, wuRow, { appSecret: WU_SECRET }, 10)).ok).toBe(true);
    raw.exec(renderMcpBearerUpdateSql("pilot-wu-sichun", WU_BEARER, 11));
    const env = pilotEnv(relay);
    const loaded = await loadRelayConfig(env);
    expect(loaded.bindings[0]?.mcpHttpBearer).toBeUndefined();
    expect(loaded.bindings[1]?.mcpHttpBearer).toBe(WU_BEARER);

    const directSeen: string[] = [];
    const replySeen: string[] = [];
    const skipSeen: string[] = [];
    vi.spyOn(RelayOrchestrator.prototype, "completeFeishuDirect").mockImplementation(async (args) => {
      directSeen.push(args.bindingId);
      return { ok: true, dryRun: true };
    });
    vi.spyOn(RelayOrchestrator.prototype, "completeFeishuReply").mockImplementation(async (args) => {
      replySeen.push(args.capabilityToken);
      return { ok: true, dryRun: true };
    });
    vi.spyOn(RelayOrchestrator.prototype, "declineFeishuReply").mockImplementation(async (args) => {
      skipSeen.push(args.capabilityToken);
      return { ok: true, dryRun: true };
    });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => {
      logs.push(String(line));
    });
    vi.spyOn(console, "error").mockImplementation((line) => {
      logs.push(String(line));
    });

    const denied = await worker.fetch(
      new Request("https://relay.example/mcp", {
        method: "POST",
        headers: { authorization: "Bearer not-a-real-bearer", "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "feishu_send_direct", arguments: { text: "进不了门", idempotency_key: "denied", mcp_bearer: WU_BEARER } },
        }),
      }),
      env,
      executionContext()
    );
    expect(denied.status).toBe(401);
    expect(await denied.text()).toBe('{"error":"unauthorized"}');

    const headerWu = await connect(env, WU_BEARER);
    const tools = await headerWu.listTools();
    const direct = tools.tools.find((tool) => tool.name === "feishu_send_direct");
    const replyTool = tools.tools.find((tool) => tool.name === "feishu_send_reply");
    const skipTool = tools.tools.find((tool) => tool.name === "feishu_skip_reply");
    expect(direct?.description).toContain("只填自己的钥匙");
    expect(direct?.description).toContain("pilot-jiang-sicheng");
    expect(JSON.stringify(direct?.inputSchema)).toContain("mcp_bearer");
    expect(JSON.stringify(replyTool?.inputSchema)).not.toContain("mcp_bearer");
    expect(JSON.stringify(skipTool?.inputSchema)).not.toContain("mcp_bearer");

    const asJiang = await headerWu.callTool({
      name: "feishu_send_direct",
      arguments: { text: "按请求体认蒋", idempotency_key: "body-shared", mcp_bearer: SHARED },
    });
    expect(directSeen).toEqual(["pilot-jiang-sicheng"]);
    expect(toolText(asJiang)).not.toContain(SHARED);
    expect(toolText(asJiang)).not.toContain(WU_BEARER);

    directSeen.length = 0;
    const fallback = await headerWu.callTool({
      name: "feishu_send_direct",
      arguments: { text: "沿用请求头", idempotency_key: "header-wu" },
    });
    expect(directSeen).toEqual(["pilot-wu-sichun"]);
    expect(toolText(fallback)).not.toContain(WU_BEARER);

    directSeen.length = 0;
    const bad = await headerWu.callTool({
      name: "feishu_send_direct",
      arguments: { text: "无效钥匙", idempotency_key: "body-bad", mcp_bearer: "fixture-unknown-bearer-32" },
    });
    expect(bad.isError).toBe(true);
    expect(directSeen).toEqual([]);
    expect(toolText(bad)).toBe(JSON.stringify({ ok: false, error: INVALID_MCP_BEARER }));
    expect(toolText(bad)).not.toContain("fixture-unknown-bearer-32");

    const empty = await headerWu.callTool({
      name: "feishu_send_direct",
      arguments: { text: "空钥匙", idempotency_key: "body-empty", mcp_bearer: "" },
    });
    expect(toolText(empty)).toBe(JSON.stringify({ ok: false, error: INVALID_MCP_BEARER }));
    expect(directSeen).toEqual([]);

    const spoof = await headerWu.callTool({
      name: "feishu_send_direct",
      arguments: { text: "自报绑定", idempotency_key: "body-spoof", mcp_bearer: WU_BEARER, binding_id: "pilot-jiang-sicheng" },
    });
    expect(directSeen).toEqual([]);
    expect(toolText(spoof)).not.toContain(WU_BEARER);
    await headerWu.close();

    directSeen.length = 0;
    const headerJiang = await connect(env, SHARED);
    const asWu = await headerJiang.callTool({
      name: "feishu_send_direct",
      arguments: { text: "按请求体认吴", idempotency_key: "body-wu", mcp_bearer: WU_BEARER },
    });
    expect(directSeen).toEqual(["pilot-wu-sichun"]);
    expect(toolText(asWu)).not.toContain(WU_BEARER);
    expect(toolText(asWu)).not.toContain(SHARED);

    const reply = await headerJiang.callTool({
      name: "feishu_send_reply",
      arguments: { relay_capability: "rcap_fixture_reply_token", text: "仍按 capability", mcp_bearer: WU_BEARER },
    });
    expect(replySeen).toEqual(["rcap_fixture_reply_token"]);
    expect(toolText(reply)).not.toContain(WU_BEARER);
    const skip = await headerJiang.callTool({
      name: "feishu_skip_reply",
      arguments: { relay_capability: "rcap_fixture_skip_token" },
    });
    expect(skipSeen).toEqual(["rcap_fixture_skip_token"]);
    expect(skip.isError).not.toBe(true);
    await headerJiang.close();

    expect(logs.join("\n")).not.toContain(WU_BEARER);
    expect(logs.join("\n")).not.toContain(SHARED);
    expect(safeJsonForLog({ mcp_bearer: WU_BEARER })).not.toContain(WU_BEARER);
  });
});

function toolText(result: { content?: Array<{ type: string; text?: string }> }): string {
  const block = result.content?.find((item) => item.type === "text");
  return block?.type === "text" ? block.text ?? "" : "";
}

async function connect(env: Env, bearer: string): Promise<Client> {
  const previous = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? new Request(input, init) : new Request(input, init);
    if (new URL(request.url).hostname === "relay.example") {
      return worker.fetch(request, env, executionContext());
    }
    return previous(input, init);
  });
  const transport = new StreamableHTTPClientTransport(new URL("https://relay.example/mcp"), {
    requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
  });
  const client = new Client({ name: "vitest-mcp-binding", version: "0.0.0" });
  await client.connect(transport);
  return client;
}
