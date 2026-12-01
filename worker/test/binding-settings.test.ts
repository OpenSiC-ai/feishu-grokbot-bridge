import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { loadRelayConfig, loadWorkerConfig, type RelayConfig } from "../src/config";
import type { Env } from "../src/env";
import { handleFeishuEventsRequest } from "../src/feishu/ingress";
import { parseImMessageReceiveV1 } from "../src/feishu/message-parse";
import { describeFeishuIngress } from "../src/feishu/readiness";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { insertBindingSetting, readStoredBindings } from "../src/store/binding-settings";
import { MemoryRelayStore } from "../src/store/memory-store";
import type { ParsedFeishuMessage } from "../src/types";

const SCHEMA = readFileSync(new URL("../migrations/0006_binding_settings.sql", import.meta.url), "utf8");
const PILOT_SECRET = "pilot-app-secret-fixture";
const SECOND_SECRET = "second-app-secret-fixture";
const PILOT_ENCRYPT = "pilot-encrypt-fixture";
const SECOND_ENCRYPT = "second-encrypt-fixture";

function openDb(applySchema: boolean): { relay: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  if (applySchema) raw.exec(SCHEMA);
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
    RELAY_MCP_HTTP_BEARER: "test-mcp-bearer-secret-32chars",
    RELAY_DRY_RUN: "false",
    RELAY_GROK_DISPATCH_LIVE: "true",
    RELAY_FEISHU_EGRESS_LIVE: "false",
    PILOT_BINDING_ID: "pilot-fixture",
    PILOT_GROK_BOT_ID: "11111111-1111-4111-8111-111111111111",
    PILOT_FEISHU_APP_ID: "cli_pilotfixture",
    PILOT_FEISHU_DOMAIN: "https://open.feishu.cn",
    PILOT_GROK_WEBHOOK_URL: "https://grok.example/pilot",
    PILOT_GROK_WEBHOOK_BEARER: "pilot-webhook-bearer",
    PILOT_FEISHU_APP_SECRET: PILOT_SECRET,
    PILOT_FEISHU_ENCRYPT_KEY: PILOT_ENCRYPT,
    PILOT_FEISHU_VERIFICATION_TOKEN: "pilot-verify-fixture",
    PILOT_FEISHU_BOT_OPEN_ID: "ou_pilotfixturebot",
    ...extra,
  } as Env;
}

const secondRow = {
  binding_id: "second-fixture",
  grok_bot_id: "22222222-2222-4222-8222-222222222222",
  feishu_app_id: "cli_secondfixtu",
  feishu_domain: "https://open.feishu.cn",
  bot_open_id: "ou_secondfixturebot",
  app_secret_env: "SECOND_FEISHU_APP_SECRET",
  encrypt_key_env: "SECOND_FEISHU_ENCRYPT_KEY",
  verification_token_env: "SECOND_FEISHU_VERIFICATION_TOKEN",
  grok_webhook_url_env: "SECOND_GROK_WEBHOOK_URL",
  grok_webhook_bearer_env: "SECOND_GROK_WEBHOOK_BEARER",
  group_response: "all" as const,
};

const secondSecrets = {
  SECOND_FEISHU_APP_SECRET: SECOND_SECRET,
  SECOND_FEISHU_ENCRYPT_KEY: SECOND_ENCRYPT,
  SECOND_FEISHU_VERIFICATION_TOKEN: "second-verify-fixture",
  SECOND_GROK_WEBHOOK_URL: "https://grok.example/second",
  SECOND_GROK_WEBHOOK_BEARER: "second-webhook-bearer",
};

function message(partial: Partial<ParsedFeishuMessage>): ParsedFeishuMessage {
  return {
    messageId: "om_pilotmsg0001",
    chatId: "oc_sharedfixture",
    chatKind: "p2p",
    senderOpenId: "ou_samefixtureuser",
    text: "from-pilot",
    mentionedBot: false,
    rootId: "om_rootfixture",
    ...partial,
  };
}

describe("binding settings", () => {
  it("keeps the single env binding when the settings table is missing or empty", async () => {
    const missing = openDb(false);
    const empty = openDb(true);
    const missingEnv = pilotEnv(missing.relay);
    const emptyEnv = pilotEnv(empty.relay);
    const missingConfig = await loadRelayConfig(missingEnv);
    const emptyConfig = await loadRelayConfig(emptyEnv);
    expect(missingConfig.bindings).toEqual(loadWorkerConfig(missingEnv).bindings);
    expect(emptyConfig.bindings).toEqual(loadWorkerConfig(emptyEnv).bindings);
    expect(missingConfig.bindings).toHaveLength(1);
    expect(missingConfig.bindings[0]?.bindingId).toBe("pilot-fixture");
    expect(missingConfig.bindings[0]?.ingressSecretsIsolated).toBeUndefined();

    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response("ok", { status: 200 });
    });
    async function once(config: RelayConfig) {
      const orch = new RelayOrchestrator({
        config,
        store: new MemoryRelayStore(),
        fetchImpl,
        now: () => 1_700_000_000_000,
      });
      return orch.handleFeishuMessage("cli_pilotfixture", message({}));
    }
    const fromEnv = await once(loadWorkerConfig(emptyEnv));
    const fromEmptyTable = await once(emptyConfig);
    expect(fromEnv.action).toBe("dispatched");
    expect(fromEmptyTable.action).toBe("dispatched");
    expect(fromEnv.detail).toBe(fromEmptyTable.detail);
    expect(urls.filter((url) => url.includes("grok.example"))).toEqual([
      "https://grok.example/pilot",
      "https://grok.example/pilot",
    ]);
    expect(urls.filter((url) => !url.includes("grok.example")).every((url) => url.includes("tenant_access_token"))).toBe(true);
  });

  it("routes two bindings apart and does not let the settings row replace the pilot", async () => {
    const { relay } = openDb(true);
    const env = pilotEnv(relay, { ...secondSecrets, RELAY_FEISHU_EGRESS_LIVE: "true" });
    expect((await insertBindingSetting(relay, secondRow, 1_700_000_000_000)).ok).toBe(true);
    const baseline = loadWorkerConfig(env);
    const config = await loadRelayConfig(env);
    expect(config.bindings[0]).toEqual(baseline.bindings[0]);
    expect(config.bindings.map((item) => item.bindingId)).toEqual(["pilot-fixture", "second-fixture"]);
    expect(config.bindings[1]?.ingressSecretsIsolated).toBe(true);
    expect(config.bindings[1]?.feishuAppSecret).toBe(SECOND_SECRET);
    expect(config.bindings[1]?.encryptKey).not.toBe(config.feishuEncryptKey);
    expect(describeFeishuIngress(config).status).toBe("configured_unverified");
    expect(describeFeishuIngress(config, config.bindings[1]).status).toBe("configured_unverified");

    const calls: Array<{ url: string; body: string; authorization: string }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = typeof init?.body === "string" ? init.body : "";
      calls.push({ url, body, authorization: new Headers(init?.headers).get("authorization") ?? "" });
      if (url.includes("tenant_access_token")) {
        const appId = JSON.parse(body).app_id as string;
        return Response.json({ code: 0, tenant_access_token: `t-${appId}`, expire: 7200 });
      }
      if (url.includes("/reactions")) {
        return Response.json({ code: 0, data: { reaction_id: "react_fixture_0001" } });
      }
      if (url.includes("/reply")) return Response.json({ code: 0, data: { message_id: "om_outfixture0001" } });
      return new Response("ok", { status: 200 });
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({ config, store, fetchImpl, now: () => 1_700_000_000_000 });
    const scope = { chatId: "oc_sharedfixture", senderOpenId: "ou_samefixtureuser", rootId: "om_rootfixture" };
    const pilotFirst = await orch.handleFeishuMessage("cli_pilotfixture", message({ text: "from-pilot", ...scope }));
    const secondFirst = await orch.handleFeishuMessage(
      "cli_secondfixtu",
      message({ messageId: "om_secondmsg0001", text: "from-second", ...scope })
    );
    const sharedOnSecond = await orch.handleFeishuMessage(
      "cli_secondfixtu",
      message({ messageId: "om_sharedmsg0001", text: "shared-second", ...scope })
    );
    const sharedOnPilot = await orch.handleFeishuMessage(
      "cli_pilotfixture",
      message({ messageId: "om_sharedmsg0001", text: "shared-pilot", ...scope })
    );
    const sharedAgain = await orch.handleFeishuMessage(
      "cli_pilotfixture",
      message({ messageId: "om_sharedmsg0001", text: "shared-pilot", ...scope })
    );
    expect(pilotFirst.action).toBe("dispatched");
    expect(secondFirst.action).toBe("dispatched");
    expect(sharedOnSecond.action).toBe("dispatched");
    expect(sharedOnPilot.action).toBe("dispatched");
    expect(sharedAgain.action).toBe("duplicate");

    const grok = calls.filter((call) => call.url.includes("grok.example"));
    expect(grok.map((call) => call.url)).toEqual([
      "https://grok.example/pilot",
      "https://grok.example/second",
      "https://grok.example/second",
      "https://grok.example/pilot",
    ]);
    expect(grok[0]?.authorization).toBe("Bearer pilot-webhook-bearer");
    expect(grok[1]?.authorization).toBe("Bearer second-webhook-bearer");
    const secondEnvelope = JSON.parse(grok[1]!.body) as { binding_id: string; message: { prior_turns?: string[] } };
    const pilotAgain = JSON.parse(grok[3]!.body) as { binding_id: string; message: { prior_turns?: string[] } };
    expect(secondEnvelope.binding_id).toBe("second-fixture");
    expect(secondEnvelope.message.prior_turns ?? []).not.toContain("user:from-pilot");
    expect(pilotAgain.binding_id).toBe("pilot-fixture");
    expect(pilotAgain.message.prior_turns ?? []).toContain("user:from-pilot");
    expect(pilotAgain.message.prior_turns ?? []).not.toContain("user:from-second");
    expect(await store.getTurns("pilot-fixture", scope.chatId, scope.senderOpenId, scope.rootId)).toEqual([
      "user:from-pilot",
      "user:shared-pilot",
    ]);
    expect(await store.getTurns("second-fixture", scope.chatId, scope.senderOpenId, scope.rootId)).toEqual([
      "user:from-second",
      "user:shared-second",
    ]);

    const pilotReply = await orch.completeFeishuReply({ capabilityToken: pilotFirst.relayCapability!, text: "pilot-reply" });
    const secondReply = await orch.completeFeishuReply({
      capabilityToken: secondFirst.relayCapability!,
      text: "second-reply",
    });
    expect(pilotReply.ok).toBe(true);
    expect(secondReply.ok).toBe(true);
    const tokenCalls = calls.filter((call) => call.url.includes("tenant_access_token"));
    const pilotToken = tokenCalls.find((call) => call.body.includes("cli_pilotfixture"));
    const secondToken = tokenCalls.find((call) => call.body.includes("cli_secondfixtu"));
    expect(pilotToken?.body).toContain(PILOT_SECRET);
    expect(pilotToken?.body).not.toContain(SECOND_SECRET);
    expect(secondToken?.body).toContain(SECOND_SECRET);
    expect(secondToken?.body).not.toContain(PILOT_SECRET);
    const replyUrls = calls.filter((call) => call.url.includes("/reply")).map((call) => call.url);
    expect(replyUrls).toContain("https://open.feishu.cn/open-apis/im/v1/messages/om_pilotmsg0001/reply");
    expect(replyUrls).toContain("https://open.feishu.cn/open-apis/im/v1/messages/om_secondmsg0001/reply");
    expect(replyUrls.filter((url) => url.includes("om_secondmsg0001"))).toHaveLength(1);
  });

  it("stores secret names only and does not apply the reserved group switch", async () => {
    expect(SCHEMA).toContain("Do not apply this file to production");
    expect(SCHEMA).toContain("app_secret_env");
    expect(SCHEMA).toContain("group_response");
    expect(SCHEMA).not.toMatch(/^\s+app_secret\s+TEXT/m);
    expect(SCHEMA).not.toMatch(/^\s+encrypt_key\s+TEXT/m);
    expect(SCHEMA).not.toMatch(/^\s+verification_token\s+TEXT/m);
    expect(SCHEMA).not.toMatch(/^\s+webhook_url\s+TEXT/m);
    expect(SCHEMA).not.toMatch(/^\s+webhook_bearer\s+TEXT/m);

    const { relay, raw } = openDb(true);
    const pasted = await insertBindingSetting(
      relay,
      { ...secondRow, app_secret: SECOND_SECRET },
      1
    );
    expect(pasted.ok).toBe(false);
    const badName = await insertBindingSetting(relay, { ...secondRow, app_secret_env: SECOND_SECRET }, 1);
    expect(badName.ok).toBe(false);
    expect((await insertBindingSetting(relay, secondRow, 1)).ok).toBe(true);
    const conflict = await insertBindingSetting(
      relay,
      { ...secondRow, binding_id: "another-fixture", grok_bot_id: "44444444-4444-4444-8444-444444444444" },
      2
    );
    expect(conflict).toEqual({ ok: false, error: "binding_settings_conflict" });

    const dumped = JSON.stringify(raw.prepare("SELECT * FROM binding_settings").all());
    expect(dumped).toContain("SECOND_FEISHU_APP_SECRET");
    expect(dumped).toContain("SECOND_GROK_WEBHOOK_BEARER");
    expect(dumped).not.toContain(PILOT_SECRET);
    expect(dumped).not.toContain(SECOND_SECRET);
    expect(dumped).not.toContain(PILOT_ENCRYPT);
    expect(dumped).not.toContain(SECOND_ENCRYPT);
    expect(dumped).not.toContain("pilot-webhook-bearer");
    expect(dumped).not.toContain("second-webhook-bearer");
    expect(dumped).not.toContain("https://grok.example/second");

    raw
      .prepare(
        `INSERT INTO binding_settings (
          binding_id, grok_bot_id, feishu_app_id, feishu_domain, bot_open_id,
          app_secret_env, encrypt_key_env, verification_token_env,
          grok_webhook_url_env, grok_webhook_bearer_env, group_response, created_at_ms, updated_at_ms
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        "poison-binding",
        "33333333-3333-4333-8333-333333333333",
        "cli_poisonfixtu",
        "https://open.feishu.cn",
        "ou_poisonfixturebot",
        "super-secret-plaintext",
        "SECOND_FEISHU_ENCRYPT_KEY",
        "SECOND_FEISHU_VERIFICATION_TOKEN",
        "SECOND_GROK_WEBHOOK_URL",
        "SECOND_GROK_WEBHOOK_BEARER",
        "mention",
        3,
        3
      );

    const env = pilotEnv(relay, secondSecrets);
    const stored = await readStoredBindings(relay, secondSecrets);
    expect(stored.map((item) => item.binding.bindingId)).toEqual(["second-fixture"]);
    expect(stored[0]?.groupResponse).toBe("all");
    expect(stored[0]?.binding.feishuAppSecret).toBe(SECOND_SECRET);
    expect("groupResponse" in stored[0]!.binding).toBe(false);
    const loaded = await loadRelayConfig(env);
    expect(loaded.bindings.some((item) => item.bindingId === "poison-binding")).toBe(false);
    expect(loaded.bindings.every((item) => item.feishuAppSecret !== "super-secret-plaintext")).toBe(true);

    const unmentioned = parseImMessageReceiveV1(
      {
        message: {
          message_id: "om_groupmsg0001",
          chat_id: "oc_groupfixture",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({ text: "hello" }),
          mentions: [{ id: { open_id: "ou_someoneelse0001" } }],
        },
        sender: { sender_id: { open_id: "ou_samefixtureuser" } },
      },
      "ou_secondfixturebot"
    );
    expect(unmentioned).toEqual({ ok: false, reason: "group_not_mentioned" });

    const { relay: partialDb } = openDb(true);
    const partial = { ...secondRow, encrypt_key_env: undefined };
    expect((await insertBindingSetting(partialDb, partial, 4)).ok).toBe(true);
    const partialConfig = await loadRelayConfig(pilotEnv(partialDb, secondSecrets));
    const second = partialConfig.bindings.find((item) => item.bindingId === "second-fixture");
    expect(describeFeishuIngress(partialConfig).status).toBe("configured_unverified");
    expect(describeFeishuIngress(partialConfig, second).status).toBe("fail_closed");
    expect(describeFeishuIngress(partialConfig, second).blockers).toContain("binding_encrypt_key");
    expect(describeFeishuIngress(partialConfig, second).blockers).not.toContain("PILOT_FEISHU_ENCRYPT_KEY");
    let dispatched = false;
    const response = await handleFeishuEventsRequest({
      request: new Request("https://relay.example/feishu/second-fixture/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      bindingIdFromPath: "second-fixture",
      config: partialConfig,
      createOrchestrator: () => {
        dispatched = true;
        throw new Error("should_not_dispatch");
      },
    });
    expect(response.status).toBe(503);
    expect(dispatched).toBe(false);
  });

  it("keeps an existing bindings document fail-closed and does not let a row override it", async () => {
    const { relay } = openDb(true);
    const document = JSON.stringify({
      bindings: [
        {
          binding_id: "json-fixture",
          grok_bot_id: "55555555-5555-4555-8555-555555555555",
          feishu_app_id: "cli_jsonfixture",
          feishu_domain: "https://open.feishu.cn",
          bot_open_id: "ou_jsonfixturebot",
          secret_env: {
            app_secret: "JSON_APP_SECRET",
            encrypt_key: "JSON_ENCRYPT_KEY",
            verification_token: "JSON_VERIFICATION_TOKEN",
            grok_webhook_url: "JSON_WEBHOOK_URL",
            grok_webhook_bearer: "JSON_WEBHOOK_BEARER",
          },
        },
      ],
    });
    const secrets = {
      JSON_APP_SECRET: "json-app-secret-fixture",
      JSON_ENCRYPT_KEY: "json-encrypt-fixture",
      JSON_VERIFICATION_TOKEN: "json-verify-fixture",
      JSON_WEBHOOK_URL: "https://grok.example/json",
      JSON_WEBHOOK_BEARER: "json-webhook-bearer",
    };
    const emptyEnv = pilotEnv(relay, { ...secrets, RELAY_BINDINGS_JSON: document });
    expect((await loadRelayConfig(emptyEnv)).bindings).toEqual(loadWorkerConfig(emptyEnv).bindings);
    expect((await loadRelayConfig(emptyEnv)).bindings[0]?.bindingId).toBe("json-fixture");

    expect((await insertBindingSetting(relay, secondRow, 5)).ok).toBe(true);
    const withExtra = await loadRelayConfig(pilotEnv(relay, { ...secrets, ...secondSecrets, RELAY_BINDINGS_JSON: document }));
    expect(withExtra.bindings.map((item) => item.bindingId)).toEqual(["json-fixture", "second-fixture"]);
    expect(withExtra.bindings[0]?.feishuAppSecret).toBe("json-app-secret-fixture");

    const sameId = {
      ...secondRow,
      binding_id: "json-fixture",
      feishu_app_id: "cli_otherfixtu",
      app_secret_env: "SECOND_FEISHU_APP_SECRET",
    };
    const { relay: overrideDb } = openDb(true);
    expect((await insertBindingSetting(overrideDb, sameId, 6)).ok).toBe(true);
    const kept = await loadRelayConfig(
      pilotEnv(overrideDb, { ...secrets, ...secondSecrets, RELAY_BINDINGS_JSON: document })
    );
    expect(kept.bindings).toHaveLength(1);
    expect(kept.bindings[0]?.feishuAppSecret).toBe("json-app-secret-fixture");
    expect(kept.bindings[0]?.ingressSecretsIsolated).toBeUndefined();

    const invalid = pilotEnv(relay, { RELAY_BINDINGS_JSON: "{" });
    expect((await loadRelayConfig(invalid)).bindings).toEqual([]);
  });
});
