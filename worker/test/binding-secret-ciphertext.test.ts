import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { loadRelayConfig, loadWorkerConfig } from "../src/config";
import type { Env } from "../src/env";
import { BINDING_SECRETS_MASTER_ENV } from "../src/env";
import { signedEncryptedBody, unsignedEncryptedBody, urlVerificationPlaintext } from "./feishu-fixtures";
import { handleFeishuEventsRequest } from "../src/feishu/ingress";
import { parseImMessageReceiveV1 } from "../src/feishu/message-parse";
import { describeFeishuIngress } from "../src/feishu/readiness";
import { SKIP_IF_NO_REPLY } from "../src/grok/dispatch-body";
import { safeJsonForLog } from "../src/lib/redact";
import { TIMEOUT_NOTICE_TEXT } from "../src/relay/status-notice";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { openBindingSecrets, sealBindingSecrets } from "../src/store/binding-secrets";
import { insertBindingSetting, insertSealedBinding, readStoredBindings } from "../src/store/binding-settings";
import { MemoryRelayStore } from "../src/store/memory-store";
import type { ParsedFeishuMessage } from "../src/types";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SETTINGS_SQL = readFileSync(new URL("../migrations/0006_binding_settings.sql", import.meta.url), "utf8");
const CIPHER_SQL = readFileSync(new URL("../migrations/0007_binding_secret_ciphertext.sql", import.meta.url), "utf8");
const OPS_DOC = readFileSync(new URL("../../docs/BINDING_SECRETS_ZH.md", import.meta.url), "utf8");

const PILOT_SECRET = "pilot-app-secret-fixture";
const PILOT_ENCRYPT = "pilot-encrypt-fixture";
const SEALED_APP = "fixture-seal-app-secret-value";
const SEALED_ENCRYPT = "fixture-seal-encrypt-key";
const SEALED_VERIFY = "fixture-seal-verify-token";
const SEALED_URL = "https://grok.example/sealed";
const SEALED_BEARER = "fixture-seal-webhook-bearer";
const OTHER_APP = "fixture-seal-other-app-secret";
const OTHER_ENCRYPT = "fixture-seal-other-encrypt";
const OTHER_VERIFY = "fixture-seal-other-verify";
const OTHER_URL = "https://grok.example/other";
const OTHER_BEARER = "fixture-seal-other-bearer";

const SECRET_MARKERS = [
  PILOT_SECRET,
  PILOT_ENCRYPT,
  SEALED_APP,
  SEALED_ENCRYPT,
  SEALED_VERIFY,
  SEALED_URL,
  SEALED_BEARER,
  OTHER_APP,
  OTHER_ENCRYPT,
  OTHER_VERIFY,
  OTHER_URL,
  OTHER_BEARER,
  "pilot-webhook-bearer",
  "pilot-verify-fixture",
];

function fixtureMasterKey(fill: number): string {
  const bytes = new Uint8Array(32);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7 + fill) & 0xff;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const MASTER_A = fixtureMasterKey(3);
const MASTER_B = fixtureMasterKey(9);

function openDb(apply: "none" | "settings" | "both"): { relay: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  if (apply === "settings" || apply === "both") raw.exec(SETTINGS_SQL);
  if (apply === "both") raw.exec(CIPHER_SQL);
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
    RELAY_FEISHU_EGRESS_LIVE: "true",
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

const sealedRow = {
  binding_id: "sealed-fixture",
  grok_bot_id: "22222222-2222-4222-8222-222222222222",
  feishu_app_id: "cli_sealedfixtu",
  feishu_domain: "https://open.feishu.cn",
  bot_open_id: "ou_sealedfixturebot",
  group_response: "all" as const,
};

const sealedSecrets = {
  appSecret: SEALED_APP,
  encryptKey: SEALED_ENCRYPT,
  verificationToken: SEALED_VERIFY,
  grokWebhookUrl: SEALED_URL,
  grokWebhookBearer: SEALED_BEARER,
};

const otherRow = {
  binding_id: "other-fixture",
  grok_bot_id: "33333333-3333-4333-8333-333333333333",
  feishu_app_id: "cli_otherfixture",
  feishu_domain: "https://open.feishu.cn",
  bot_open_id: "ou_otherfixturebot",
  group_response: "mention" as const,
};

const otherSecrets = {
  appSecret: OTHER_APP,
  encryptKey: OTHER_ENCRYPT,
  verificationToken: OTHER_VERIFY,
  grokWebhookUrl: OTHER_URL,
  grokWebhookBearer: OTHER_BEARER,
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

function assertNoMarkers(text: string, extra: string[] = []): void {
  for (const marker of [...SECRET_MARKERS, ...extra, MASTER_A, MASTER_B]) {
    expect(text).not.toContain(marker);
  }
}

function dump(raw: DatabaseSync): string {
  const settings = JSON.stringify(raw.prepare("SELECT * FROM binding_settings").all());
  const cipher = JSON.stringify(raw.prepare("SELECT * FROM binding_secret_ciphertext").all());
  return settings + cipher;
}

describe("binding secret ciphertext", () => {
  it("describes a single query-api migration and keeps plaintext out of the repo samples", () => {
    expect(CIPHER_SQL).toContain("Do not apply this file to production");
    expect(CIPHER_SQL).toContain("CREATE TABLE IF NOT EXISTS binding_secret_ciphertext");
    expect(CIPHER_SQL).toContain("RELAY_BINDING_SECRETS_KEY");
    expect(CIPHER_SQL).toContain("ciphertext LIKE 'v1.%'");
    expect(CIPHER_SQL.match(/;/g)).toHaveLength(1);
    expect(OPS_DOC).toContain("RELAY_BINDING_SECRETS_KEY");
    expect(OPS_DOC).toContain("D1");
    expect(OPS_DOC).toContain("不要");
    expect(OPS_DOC).not.toContain("fixture-seal-");
    expect(CIPHER_SQL).not.toContain("fixture-seal-");
    const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
    expect(toml).toContain("RELAY_BINDING_SECRETS_KEY");
    expect(toml).not.toMatch(/^\s*RELAY_BINDING_SECRETS_KEY\s*=/m);
    assertNoMarkers(CIPHER_SQL + OPS_DOC + toml);
  });

  it("keeps the pilot on env secrets when the ciphertext table is missing, empty, or unreadable", async () => {
    const missing = openDb("none");
    const empty = openDb("both");
    const missingConfig = await loadRelayConfig(pilotEnv(missing.relay));
    const emptyConfig = await loadRelayConfig(pilotEnv(empty.relay));
    expect(missingConfig.bindings).toEqual(loadWorkerConfig(pilotEnv(missing.relay)).bindings);
    expect(emptyConfig.bindings).toEqual(loadWorkerConfig(pilotEnv(empty.relay)).bindings);
    expect(emptyConfig.bindings).toHaveLength(1);
    expect(emptyConfig.bindings[0]?.feishuAppSecret).toBe(PILOT_SECRET);
    expect(emptyConfig.bindings[0]?.ingressSecretsIsolated).toBeUndefined();
    expect(emptyConfig.feishuEncryptKey).toBe(PILOT_ENCRYPT);

    const { relay, raw } = openDb("both");
    expect(
      (
        await insertBindingSetting(
          relay,
          {
            binding_id: "named-fixture",
            grok_bot_id: "44444444-4444-4444-8444-444444444444",
            feishu_app_id: "cli_namedfixtur",
            feishu_domain: "https://open.feishu.cn",
            bot_open_id: "ou_namedfixturebot",
            app_secret_env: "NAMED_FEISHU_APP_SECRET",
            encrypt_key_env: "NAMED_FEISHU_ENCRYPT_KEY",
            verification_token_env: "NAMED_FEISHU_VERIFICATION_TOKEN",
            grok_webhook_url_env: "NAMED_GROK_WEBHOOK_URL",
            grok_webhook_bearer_env: "NAMED_GROK_WEBHOOK_BEARER",
          },
          1
        )
      ).ok
    ).toBe(true);
    const namedEnv = {
      NAMED_FEISHU_APP_SECRET: "named-app-secret-fixture",
      NAMED_FEISHU_ENCRYPT_KEY: "named-encrypt-fixture",
      NAMED_FEISHU_VERIFICATION_TOKEN: "named-verify-fixture",
      NAMED_GROK_WEBHOOK_URL: "https://grok.example/named",
      NAMED_GROK_WEBHOOK_BEARER: "named-webhook-bearer",
    };
    const unreadable = {
      prepare(sql: string) {
        if (sql.includes("binding_secret_ciphertext")) {
          return {
            bind() {
              return this;
            },
            async all() {
              throw new Error("d1 ciphertext read failed");
            },
          };
        }
        return relay.prepare(sql);
      },
    } as unknown as D1Database;
    const loaded = await loadRelayConfig(pilotEnv(unreadable, namedEnv));
    expect(loaded.bindings.map((item) => item.bindingId)).toEqual(["pilot-fixture", "named-fixture"]);
    expect(loaded.bindings[0]?.feishuAppSecret).toBe(PILOT_SECRET);
    expect(loaded.bindings[1]?.feishuAppSecret).toBe("named-app-secret-fixture");
    expect(loaded.bindings[1]?.ingressSecretsIsolated).toBe(true);
    expect(dump(raw)).not.toContain("named-app-secret-fixture");
  });

  it("routes sealed bindings apart from each other and from the pilot", async () => {
    const { relay, raw } = openDb("both");
    expect((await insertSealedBinding(relay, sealedRow, sealedSecrets, MASTER_A, 10)).ok).toBe(true);
    expect((await insertSealedBinding(relay, otherRow, otherSecrets, MASTER_A, 11)).ok).toBe(true);
    expect((await insertSealedBinding(relay, { ...sealedRow, app_secret: SEALED_APP }, sealedSecrets, MASTER_A, 12)).ok).toBe(
      false
    );
    const dumped = dump(raw);
    assertNoMarkers(dumped);
    expect(dumped).toContain("v1.");
    expect(dumped).not.toMatch(/"app_secret":/);

    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line) => {
      logs.push(String(line));
    });
    const env = pilotEnv(relay, { [BINDING_SECRETS_MASTER_ENV]: MASTER_A });
    const baseline = loadWorkerConfig(env);
    const config = await loadRelayConfig(env);
    spy.mockRestore();
    assertNoMarkers(logs.join("\n"));
    expect(config.bindings[0]).toEqual(baseline.bindings[0]);
    expect(config.bindings.map((item) => item.bindingId)).toEqual(["pilot-fixture", "other-fixture", "sealed-fixture"]);
    const sealed = config.bindings.find((item) => item.bindingId === "sealed-fixture");
    const other = config.bindings.find((item) => item.bindingId === "other-fixture");
    expect(sealed?.ingressSecretsIsolated).toBe(true);
    expect(sealed?.feishuAppSecret).toBe(SEALED_APP);
    expect(sealed?.encryptKey).toBe(SEALED_ENCRYPT);
    expect(sealed?.grokWebhookUrl).toBe(SEALED_URL);
    expect(other?.feishuAppSecret).toBe(OTHER_APP);
    expect(sealed?.encryptKey).not.toBe(config.feishuEncryptKey);
    expect(other?.encryptKey).not.toBe(sealed?.encryptKey);
    expect(describeFeishuIngress(config).status).toBe("configured_unverified");
    expect(describeFeishuIngress(config, sealed).status).toBe("configured_unverified");

    const calls: Array<{ url: string; body: string; authorization: string }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = typeof init?.body === "string" ? init.body : "";
      calls.push({ url, body, authorization: new Headers(init?.headers).get("authorization") ?? "" });
      if (url.includes("tenant_access_token")) {
        const appId = JSON.parse(body).app_id as string;
        return Response.json({ code: 0, tenant_access_token: `t-${appId}`, expire: 7200 });
      }
      if (url.includes("/reactions")) return Response.json({ code: 0, data: { reaction_id: "react_fixture_0001" } });
      if (url.includes("/reply")) return Response.json({ code: 0, data: { message_id: "om_outfixture0001" } });
      return new Response("ok", { status: 200 });
    });
    const store = new MemoryRelayStore();
    let now = 1_700_000_000_000;
    const orch = new RelayOrchestrator({ config, store, fetchImpl, now: () => now });
    const scope = { chatId: "oc_sharedfixture", senderOpenId: "ou_samefixtureuser", rootId: "om_rootfixture" };
    const pilotFirst = await orch.handleFeishuMessage("cli_pilotfixture", message({ text: "from-pilot", ...scope }));
    const sealedFirst = await orch.handleFeishuMessage(
      "cli_sealedfixtu",
      message({ messageId: "om_sealedmsg0001", text: "from-sealed", ...scope })
    );
    const sharedOnSealed = await orch.handleFeishuMessage(
      "cli_sealedfixtu",
      message({ messageId: "om_sharedmsg0001", text: "shared-sealed", ...scope })
    );
    const sharedOnPilot = await orch.handleFeishuMessage(
      "cli_pilotfixture",
      message({ messageId: "om_sharedmsg0001", text: "shared-pilot", ...scope })
    );
    expect(pilotFirst.action).toBe("dispatched");
    expect(sealedFirst.action).toBe("dispatched");
    expect(sharedOnSealed.action).toBe("dispatched");
    expect(sharedOnPilot.action).toBe("dispatched");

    const grok = calls.filter((call) => call.url.includes("grok.example"));
    expect(grok.map((call) => call.url)).toEqual([
      "https://grok.example/pilot",
      SEALED_URL,
      SEALED_URL,
      "https://grok.example/pilot",
    ]);
    expect(grok[0]?.authorization).toBe("Bearer pilot-webhook-bearer");
    expect(grok[1]?.authorization).toBe(`Bearer ${SEALED_BEARER}`);
    const sealedEnvelope = JSON.parse(grok[1]!.body) as {
      binding_id: string;
      skip_if_no_reply: string;
      message: { text: string; prior_turns?: string[] };
    };
    const pilotEnvelope = JSON.parse(grok[0]!.body) as { skip_if_no_reply: string; message: { text: string } };
    expect(pilotEnvelope.skip_if_no_reply).toBe(SKIP_IF_NO_REPLY);
    expect(sealedEnvelope.skip_if_no_reply).toBe(SKIP_IF_NO_REPLY);
    expect(sealedEnvelope.binding_id).toBe("sealed-fixture");
    expect(grok[1]!.body.indexOf('"skip_if_no_reply"')).toBeLessThan(grok[1]!.body.indexOf('"message"'));
    expect(sealedEnvelope.message.text).not.toContain(SKIP_IF_NO_REPLY);
    expect(sealedEnvelope.message.prior_turns ?? []).not.toContain("user:from-pilot");
    expect(await store.getTurns("pilot-fixture", scope.chatId, scope.senderOpenId, scope.rootId)).toEqual([
      "user:from-pilot",
      "user:shared-pilot",
    ]);
    expect(await store.getTurns("sealed-fixture", scope.chatId, scope.senderOpenId, scope.rootId)).toEqual([
      "user:from-sealed",
      "user:shared-sealed",
    ]);

    const skipped = await orch.declineFeishuReply({ capabilityToken: pilotFirst.relayCapability! });
    expect(skipped.ok).toBe(true);
    const skippedReply = await orch.completeFeishuReply({
      capabilityToken: pilotFirst.relayCapability!,
      text: "should-not-send",
    });
    expect(skippedReply.ok).toBe(false);

    now += 5 * 60 * 1000 + 1;
    const sweep = await orch.sweepTimeoutNotices();
    expect(sweep.noticed).toBeGreaterThan(0);
    const timeoutCall = calls.find((call) => call.url.includes("/reply") && call.body.includes(TIMEOUT_NOTICE_TEXT));
    expect(timeoutCall?.url).toContain("om_sealedmsg0001");
    const sealedToken = calls.find(
      (call) => call.url.includes("tenant_access_token") && call.body.includes("cli_sealedfixtu")
    );
    const pilotToken = calls.find(
      (call) => call.url.includes("tenant_access_token") && call.body.includes("cli_pilotfixture")
    );
    expect(sealedToken?.body).toContain(SEALED_APP);
    expect(sealedToken?.body).not.toContain(PILOT_SECRET);
    expect(sealedToken?.body).not.toContain(OTHER_APP);
    expect(pilotToken?.body).toContain(PILOT_SECRET);
    expect(pilotToken?.body).not.toContain(SEALED_APP);

    const timestamp = String(Math.floor(now / 1000));
    const sealedChallenge = await signedEncryptedBody({
      plaintext: urlVerificationPlaintext("challenge_sealed_ok", SEALED_VERIFY),
      encryptKey: SEALED_ENCRYPT,
      timestamp,
    });
    const accepted = await handleFeishuEventsRequest({
      request: new Request("https://relay.example/feishu/sealed-fixture/events", {
        method: "POST",
        headers: sealedChallenge.headers,
        body: sealedChallenge.body,
      }),
      bindingIdFromPath: "sealed-fixture",
      config,
      createOrchestrator: () => orch,
      nowMs: now,
    });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ challenge: "challenge_sealed_ok" });
    const borrowed = await signedEncryptedBody({
      plaintext: urlVerificationPlaintext("challenge_sealed_ok", SEALED_VERIFY),
      encryptKey: PILOT_ENCRYPT,
      timestamp,
    });
    const rejected = await handleFeishuEventsRequest({
      request: new Request("https://relay.example/feishu/sealed-fixture/events", {
        method: "POST",
        headers: borrowed.headers,
        body: borrowed.body,
      }),
      bindingIdFromPath: "sealed-fixture",
      config,
      createOrchestrator: () => orch,
      nowMs: now,
    });
    expect(rejected.status).toBe(401);
    expect(await rejected.json()).toEqual({ error: "signature_invalid" });
    const unsigned = await unsignedEncryptedBody(
      urlVerificationPlaintext("challenge_sealed_ok", SEALED_VERIFY),
      PILOT_ENCRYPT
    );
    const undecrypted = await handleFeishuEventsRequest({
      request: new Request("https://relay.example/feishu/sealed-fixture/events", {
        method: "POST",
        headers: unsigned.headers,
        body: unsigned.body,
      }),
      bindingIdFromPath: "sealed-fixture",
      config,
      createOrchestrator: () => orch,
      nowMs: now,
    });
    expect(undecrypted.status).toBe(400);
    expect(await undecrypted.json()).toEqual({ error: "decrypt_failed" });
    expect(describeFeishuIngress(config, sealed).blockers).not.toContain("PILOT_FEISHU_ENCRYPT_KEY");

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
      "ou_sealedfixturebot"
    );
    expect(unmentioned).toEqual({ ok: false, reason: "group_not_mentioned" });
  });

  it("fails closed without the master key or a usable ciphertext and does not borrow PILOT secrets", async () => {
    const { relay, raw } = openDb("both");
    expect((await insertSealedBinding(relay, sealedRow, sealedSecrets, MASTER_A, 20)).ok).toBe(true);
    raw
      .prepare(
        `UPDATE binding_settings
         SET app_secret_env = 'PILOT_FEISHU_APP_SECRET',
             encrypt_key_env = 'PILOT_FEISHU_ENCRYPT_KEY',
             verification_token_env = 'PILOT_FEISHU_VERIFICATION_TOKEN'
         WHERE binding_id = 'sealed-fixture'`
      )
      .run();

    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line) => {
      logs.push(String(line));
    });
    const missingKey = await loadRelayConfig(pilotEnv(relay));
    const wrongKey = await loadRelayConfig(pilotEnv(relay, { [BINDING_SECRETS_MASTER_ENV]: MASTER_B }));
    spy.mockRestore();
    assertNoMarkers(logs.join("\n"));
    expect(logs.join("\n")).toContain("master_key_missing");
    expect(logs.join("\n")).toContain("decrypt_failed");
    expect(safeJsonForLog({ ciphertext: "v1.not-a-real-secret", [BINDING_SECRETS_MASTER_ENV]: MASTER_A })).not.toContain(
      MASTER_A
    );

    for (const config of [missingKey, wrongKey]) {
      expect(config.bindings[0]?.feishuAppSecret).toBe(PILOT_SECRET);
      expect(config.bindings[0]?.encryptKey).toBeUndefined();
      const sealed = config.bindings.find((item) => item.bindingId === "sealed-fixture");
      expect(sealed?.ingressSecretsIsolated).toBe(true);
      expect(sealed?.feishuAppSecret).toBeUndefined();
      expect(sealed?.encryptKey).toBeUndefined();
      expect(sealed?.verificationToken).toBeUndefined();
      expect(describeFeishuIngress(config).status).toBe("configured_unverified");
      expect(describeFeishuIngress(config, sealed).status).toBe("fail_closed");
      expect(describeFeishuIngress(config, sealed).blockers).toContain("binding_encrypt_key");
      expect(describeFeishuIngress(config, sealed).blockers).not.toContain("PILOT_FEISHU_ENCRYPT_KEY");
      let dispatched = false;
      const response = await handleFeishuEventsRequest({
        request: new Request("https://relay.example/feishu/sealed-fixture/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
        bindingIdFromPath: "sealed-fixture",
        config,
        createOrchestrator: () => {
          dispatched = true;
          throw new Error("should_not_dispatch");
        },
      });
      expect(response.status).toBe(503);
      expect(dispatched).toBe(false);
      const body = await response.json();
      assertNoMarkers(JSON.stringify(body));
    }

    raw.prepare(`UPDATE binding_secret_ciphertext SET ciphertext = ? WHERE binding_id = 'sealed-fixture'`).run(
      `v1.${"a".repeat(48)}`
    );
    const garbage = await loadRelayConfig(pilotEnv(relay, { [BINDING_SECRETS_MASTER_ENV]: MASTER_A }));
    const garbageBinding = garbage.bindings.find((item) => item.bindingId === "sealed-fixture");
    expect(garbageBinding?.feishuAppSecret).toBeUndefined();
    expect(garbageBinding?.encryptKey).not.toBe(PILOT_ENCRYPT);

    const { relay: partialDb } = openDb("both");
    expect(
      (
        await insertSealedBinding(
          partialDb,
          sealedRow,
          { appSecret: SEALED_APP, verificationToken: SEALED_VERIFY, grokWebhookUrl: SEALED_URL, grokWebhookBearer: SEALED_BEARER },
          MASTER_A,
          21
        )
      ).ok
    ).toBe(true);
    const partial = await loadRelayConfig(pilotEnv(partialDb, { [BINDING_SECRETS_MASTER_ENV]: MASTER_A }));
    const partialBinding = partial.bindings.find((item) => item.bindingId === "sealed-fixture");
    expect(partialBinding?.feishuAppSecret).toBe(SEALED_APP);
    expect(partialBinding?.encryptKey).toBeUndefined();
    expect(describeFeishuIngress(partial, partialBinding).blockers).toContain("binding_encrypt_key");
    expect(describeFeishuIngress(partial, partialBinding).blockers).not.toContain("PILOT_FEISHU_ENCRYPT_KEY");
  });

  it("does not let a sealed row replace the pilot, and invalid JSON does not read the table", async () => {
    const { relay } = openDb("both");
    expect(
      (
        await insertSealedBinding(
          relay,
          { ...sealedRow, binding_id: "pilot-fixture", feishu_app_id: "cli_sealedother" },
          sealedSecrets,
          MASTER_A,
          30
        )
      ).ok
    ).toBe(true);
    expect(
      (
        await insertSealedBinding(
          relay,
          { ...otherRow, feishu_app_id: "cli_pilotfixture" },
          otherSecrets,
          MASTER_A,
          31
        )
      ).ok
    ).toBe(true);
    const kept = await loadRelayConfig(pilotEnv(relay, { [BINDING_SECRETS_MASTER_ENV]: MASTER_A }));
    expect(kept.bindings).toHaveLength(1);
    expect(kept.bindings[0]?.bindingId).toBe("pilot-fixture");
    expect(kept.bindings[0]?.feishuAppSecret).toBe(PILOT_SECRET);
    expect(kept.bindings[0]?.ingressSecretsIsolated).toBeUndefined();

    const { relay: jsonDb } = openDb("both");
    expect((await insertSealedBinding(jsonDb, sealedRow, sealedSecrets, MASTER_A, 32)).ok).toBe(true);
    const invalid = await loadRelayConfig(
      pilotEnv(jsonDb, { [BINDING_SECRETS_MASTER_ENV]: MASTER_A, RELAY_BINDINGS_JSON: "{" })
    );
    expect(invalid.bindings).toEqual([]);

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
    const valid = await loadRelayConfig(
      pilotEnv(jsonDb, {
        [BINDING_SECRETS_MASTER_ENV]: MASTER_A,
        RELAY_BINDINGS_JSON: document,
        JSON_APP_SECRET: "json-app-secret-fixture",
        JSON_ENCRYPT_KEY: "json-encrypt-fixture",
        JSON_VERIFICATION_TOKEN: "json-verify-fixture",
        JSON_WEBHOOK_URL: "https://grok.example/json",
        JSON_WEBHOOK_BEARER: "json-webhook-bearer",
      })
    );
    expect(valid.bindings.map((item) => item.bindingId)).toEqual(["json-fixture", "sealed-fixture"]);
    expect(valid.bindings[0]?.feishuAppSecret).toBe("json-app-secret-fixture");
    expect(valid.bindings[1]?.feishuAppSecret).toBe(SEALED_APP);
    expect(valid.bindings[0]?.bindingId).not.toBe("pilot-fixture");
  });

  it("refuses to treat the master key as a binding secret and rejects swapped ciphertext", async () => {
    const { relay } = openDb("both");
    expect(
      (
        await insertBindingSetting(
          relay,
          {
            binding_id: "borrow-fixture",
            feishu_app_id: "cli_borrowfixtu",
            feishu_domain: "https://open.feishu.cn",
            bot_open_id: "ou_borrowfixturebot",
            app_secret_env: BINDING_SECRETS_MASTER_ENV,
            encrypt_key_env: BINDING_SECRETS_MASTER_ENV,
            verification_token_env: BINDING_SECRETS_MASTER_ENV,
          },
          40
        )
      ).ok
    ).toBe(true);
    const borrowed = await loadRelayConfig(pilotEnv(relay, { [BINDING_SECRETS_MASTER_ENV]: MASTER_A }));
    const row = borrowed.bindings.find((item) => item.bindingId === "borrow-fixture");
    expect(row?.feishuAppSecret).toBeUndefined();
    expect(row?.encryptKey).toBeUndefined();
    expect(row?.encryptKey).not.toBe(PILOT_ENCRYPT);

    const sealed = await sealBindingSecrets(MASTER_A, "sealed-fixture", sealedSecrets);
    expect(sealed.ok).toBe(true);
    if (!sealed.ok) return;
    expect(sealed.ciphertext.startsWith("v1.")).toBe(true);
    assertNoMarkers(sealed.ciphertext);
    const opened = await openBindingSecrets(MASTER_A, "sealed-fixture", sealed.ciphertext);
    expect(opened.ok).toBe(true);
    const swapped = await openBindingSecrets(MASTER_A, "other-fixture", sealed.ciphertext);
    expect(swapped.ok).toBe(false);
    const wrong = await openBindingSecrets(MASTER_B, "sealed-fixture", sealed.ciphertext);
    expect(wrong.ok).toBe(false);
    expect((await sealBindingSecrets("too-short", "sealed-fixture", sealedSecrets)).ok).toBe(false);
    expect((await sealBindingSecrets(MASTER_A, "sealed-fixture", {})).ok).toBe(false);

    const { raw } = openDb("both");
    expect(() =>
      raw.prepare(`INSERT INTO binding_secret_ciphertext (binding_id, ciphertext, created_at_ms, updated_at_ms) VALUES (?,?,?,?)`).run(
        "plain-fixture",
        SEALED_APP,
        1,
        1
      )
    ).toThrow();
  });

  it("prints ciphertext SQL from the environment and round-trips it without echoing secrets", () => {
    const { raw, relay } = openDb("both");
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--disable-warning=ExperimentalWarning",
        path.join(ROOT, "scripts/seal-binding-secrets.ts"),
        "--binding-id",
        "example-second-binding",
        "--grok-bot-id",
        "22222222-2222-4222-8222-222222222222",
        "--feishu-app-id",
        "cli_exampleappid",
        "--feishu-domain",
        "https://open.feishu.cn",
        "--bot-open-id",
        "ou_examplebotopenid",
        "--group-response",
        "mention",
        "--now-ms",
        "1700000000000",
      ],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          [BINDING_SECRETS_MASTER_ENV]: MASTER_A,
          BINDING_APP_SECRET: SEALED_APP,
          BINDING_ENCRYPT_KEY: SEALED_ENCRYPT,
          BINDING_VERIFICATION_TOKEN: SEALED_VERIFY,
          BINDING_GROK_WEBHOOK_URL: SEALED_URL,
          BINDING_GROK_WEBHOOK_BEARER: SEALED_BEARER,
        },
      }
    );
    expect(result.status).toBe(0);
    assertNoMarkers(`${result.stdout}\n${result.stderr}`);
    expect(result.stdout).toContain("INSERT INTO binding_secret_ciphertext");
    expect(result.stdout).toContain("NULL, NULL, NULL, NULL, NULL");
    expect(result.stdout).toContain("v1.");
    raw.exec(result.stdout);
    const storedPromise = readStoredBindings(relay, { [BINDING_SECRETS_MASTER_ENV]: MASTER_A });
    return storedPromise.then((stored) => {
      expect(stored).toHaveLength(1);
      expect(stored[0]?.binding.bindingId).toBe("example-second-binding");
      expect(stored[0]?.binding.feishuAppSecret).toBe(SEALED_APP);
      expect(stored[0]?.binding.encryptKey).toBe(SEALED_ENCRYPT);
      expect(stored[0]?.binding.ingressSecretsIsolated).toBe(true);
      assertNoMarkers(dump(raw));
    });
  });

  it("rejects secret values passed on argv", () => {
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--disable-warning=ExperimentalWarning",
        path.join(ROOT, "scripts/seal-binding-secrets.ts"),
        "--binding-id",
        "example-second-binding",
        "--app-secret",
        SEALED_APP,
      ],
      { cwd: ROOT, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } }
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("secret_on_argv");
    expect(result.stderr).not.toContain(SEALED_APP);
  });
});
