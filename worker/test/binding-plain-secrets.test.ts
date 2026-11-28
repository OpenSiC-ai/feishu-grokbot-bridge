import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { loadRelayConfig, loadWorkerConfig } from "../src/config";
import type { Env } from "../src/env";
import { signedEncryptedBody, unsignedEncryptedBody, urlVerificationPlaintext } from "./feishu-fixtures";
import { handleFeishuEventsRequest } from "../src/feishu/ingress";
import { parseImMessageReceiveV1 } from "../src/feishu/message-parse";
import { describeFeishuIngress } from "../src/feishu/readiness";
import { SKIP_IF_NO_REPLY } from "../src/grok/dispatch-body";
import { safeJsonForLog } from "../src/lib/redact";
import { TIMEOUT_NOTICE_TEXT } from "../src/relay/status-notice";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { insertBindingSetting, insertPlainBinding } from "../src/store/binding-settings";
import { MemoryRelayStore } from "../src/store/memory-store";
import type { ParsedFeishuMessage } from "../src/types";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SETTINGS_SQL = readFileSync(new URL("../migrations/0006_binding_settings.sql", import.meta.url), "utf8");
const CIPHER_SQL = readFileSync(new URL("../migrations/0007_binding_secret_ciphertext.sql", import.meta.url), "utf8");
const PLAIN_SQL = readFileSync(new URL("../migrations/0008_binding_plain_secrets.sql", import.meta.url), "utf8");
const OPS_DOC = readFileSync(new URL("../../docs/BINDING_SECRETS_ZH.md", import.meta.url), "utf8");

const PILOT_SECRET = "pilot-app-secret-fixture";
const PILOT_ENCRYPT = "pilot-encrypt-fixture";
const PLAIN_APP = "fixture-plain-app-secret-value";
const PLAIN_ENCRYPT = "fixture-plain-encrypt-key";
const PLAIN_VERIFY = "fixture-plain-verify-token";
const PLAIN_URL = "https://grok.example/plain";
const PLAIN_BEARER = "fixture-plain-webhook-bearer";
const OTHER_APP = "fixture-plain-other-app-secret";
const OTHER_ENCRYPT = "fixture-plain-other-encrypt";
const OTHER_VERIFY = "fixture-plain-other-verify";
const OTHER_URL = "https://grok.example/other";
const OTHER_BEARER = "fixture-plain-other-bearer";

const SECRET_MARKERS = [
  PILOT_SECRET,
  PILOT_ENCRYPT,
  PLAIN_APP,
  PLAIN_ENCRYPT,
  PLAIN_VERIFY,
  PLAIN_URL,
  PLAIN_BEARER,
  OTHER_APP,
  OTHER_ENCRYPT,
  OTHER_VERIFY,
  OTHER_URL,
  OTHER_BEARER,
  "pilot-webhook-bearer",
  "pilot-verify-fixture",
];

function openDb(schema: "none" | "settings" | "plain"): { relay: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  if (schema !== "none") raw.exec(SETTINGS_SQL);
  if (schema === "plain") {
    raw.exec(CIPHER_SQL);
    raw.exec(PLAIN_SQL);
  }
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

const plainRow = {
  binding_id: "plain-fixture",
  grok_bot_id: "22222222-2222-4222-8222-222222222222",
  feishu_app_id: "cli_plainfixture",
  feishu_domain: "https://open.feishu.cn",
  bot_open_id: "ou_plainfixturebot",
  group_response: "all" as const,
};

const plainSecrets = {
  appSecret: PLAIN_APP,
  encryptKey: PLAIN_ENCRYPT,
  verificationToken: PLAIN_VERIFY,
  grokWebhookUrl: PLAIN_URL,
  grokWebhookBearer: PLAIN_BEARER,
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

function assertNoMarkers(text: string): void {
  for (const marker of SECRET_MARKERS) expect(text).not.toContain(marker);
}

describe("binding plaintext secrets", () => {
  it("documents plaintext columns and does not ask for a master key", () => {
    expect(PLAIN_SQL).toContain("Do not apply this file to production");
    expect(PLAIN_SQL).toContain("ALTER TABLE binding_settings ADD COLUMN app_secret TEXT");
    expect(PLAIN_SQL).toContain("ADD COLUMN encrypt_key TEXT");
    expect(PLAIN_SQL).toContain("ADD COLUMN verification_token TEXT");
    expect(PLAIN_SQL).toContain("ADD COLUMN grok_webhook_url TEXT");
    expect(PLAIN_SQL).toContain("ADD COLUMN grok_webhook_bearer TEXT");
    expect(PLAIN_SQL).not.toContain("DROP TABLE");
    expect(PLAIN_SQL.match(/;/g)).toHaveLength(5);
    expect(OPS_DOC).toContain("app_secret");
    expect(OPS_DOC).toContain("0008");
    expect(OPS_DOC).not.toContain("seal-binding-secrets");
    expect(OPS_DOC).not.toContain("wrangler secret put RELAY_BINDING_SECRETS_KEY");
    expect(OPS_DOC).toContain("不要补");
    const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
    expect(toml).not.toContain("RELAY_BINDING_SECRETS_KEY");
    expect(readFileSync(new URL("../src/env.ts", import.meta.url), "utf8")).not.toContain("RELAY_BINDING_SECRETS_KEY");
    assertNoMarkers(PLAIN_SQL + OPS_DOC + toml);
  });

  it("keeps the pilot on env secrets when plaintext columns are missing, empty, or the table cannot be read", async () => {
    const missing = openDb("none");
    const empty = openDb("plain");
    const missingConfig = await loadRelayConfig(pilotEnv(missing.relay));
    const emptyConfig = await loadRelayConfig(pilotEnv(empty.relay));
    expect(missingConfig.bindings).toEqual(loadWorkerConfig(pilotEnv(missing.relay)).bindings);
    expect(emptyConfig.bindings).toEqual(loadWorkerConfig(pilotEnv(empty.relay)).bindings);
    expect(emptyConfig.bindings[0]?.feishuAppSecret).toBe(PILOT_SECRET);
    expect(emptyConfig.bindings[0]?.ingressSecretsIsolated).toBeUndefined();
    expect(emptyConfig.feishuEncryptKey).toBe(PILOT_ENCRYPT);

    const namedOnly = openDb("settings");
    expect(
      (
        await insertBindingSetting(
          namedOnly.relay,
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
    const namedConfig = await loadRelayConfig(pilotEnv(namedOnly.relay, namedEnv));
    expect(namedConfig.bindings.map((item) => item.bindingId)).toEqual(["pilot-fixture", "named-fixture"]);
    expect(namedConfig.bindings[0]?.feishuAppSecret).toBe(PILOT_SECRET);
    expect(namedConfig.bindings[1]?.feishuAppSecret).toBe("named-app-secret-fixture");
    expect(namedConfig.bindings[1]?.ingressSecretsIsolated).toBe(true);

    const unreadable = {
      prepare() {
        throw new Error("d1 settings read failed");
      },
    } as unknown as D1Database;
    const failed = await loadRelayConfig(pilotEnv(unreadable));
    expect(failed.bindings).toHaveLength(1);
    expect(failed.bindings[0]?.feishuAppSecret).toBe(PILOT_SECRET);
  });

  it("loads plaintext columns for each binding and keeps dispatch, skip, and timeout apart from the pilot", async () => {
    const { relay, raw } = openDb("plain");
    expect((await insertPlainBinding(relay, plainRow, plainSecrets, 10)).ok).toBe(true);
    expect((await insertPlainBinding(relay, otherRow, otherSecrets, 11)).ok).toBe(true);
    expect((await insertPlainBinding(relay, { ...plainRow, app_secret: PLAIN_APP }, plainSecrets, 12)).ok).toBe(false);
    raw
      .prepare(
        `INSERT INTO binding_secret_ciphertext (binding_id, ciphertext, created_at_ms, updated_at_ms) VALUES (?,?,?,?)`
      )
      .run("plain-fixture", `v1.${"c".repeat(48)}`, 10, 10);

    const dumped = JSON.stringify(raw.prepare("SELECT * FROM binding_settings").all());
    expect(dumped).toContain(PLAIN_APP);
    expect(dumped).toContain(PLAIN_ENCRYPT);
    expect(dumped).toContain(OTHER_APP);
    expect(dumped).not.toContain(PILOT_SECRET);

    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line) => {
      logs.push(String(line));
    });
    const env = pilotEnv(relay);
    const baseline = loadWorkerConfig(env);
    const config = await loadRelayConfig(env);
    spy.mockRestore();
    assertNoMarkers(logs.join("\n"));
    expect(safeJsonForLog({ app_secret: PLAIN_APP, grok_webhook_url: PLAIN_URL, encrypt_key: PLAIN_ENCRYPT })).not.toContain(
      PLAIN_APP
    );
    expect(config.bindings[0]).toEqual(baseline.bindings[0]);
    expect(config.bindings.map((item) => item.bindingId)).toEqual(["pilot-fixture", "other-fixture", "plain-fixture"]);
    const plain = config.bindings.find((item) => item.bindingId === "plain-fixture");
    const other = config.bindings.find((item) => item.bindingId === "other-fixture");
    expect(plain?.ingressSecretsIsolated).toBe(true);
    expect(plain?.feishuAppSecret).toBe(PLAIN_APP);
    expect(plain?.encryptKey).toBe(PLAIN_ENCRYPT);
    expect(plain?.grokWebhookUrl).toBe(PLAIN_URL);
    expect(other?.feishuAppSecret).toBe(OTHER_APP);
    expect(plain?.encryptKey).not.toBe(config.feishuEncryptKey);
    expect(plain?.feishuAppSecret).not.toContain("v1.");
    expect(describeFeishuIngress(config).status).toBe("configured_unverified");
    expect(describeFeishuIngress(config, plain).status).toBe("configured_unverified");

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
    const plainFirst = await orch.handleFeishuMessage(
      "cli_plainfixture",
      message({ messageId: "om_plainmsg00001", text: "from-plain", ...scope })
    );
    const sharedOnPlain = await orch.handleFeishuMessage(
      "cli_plainfixture",
      message({ messageId: "om_sharedmsg0001", text: "shared-plain", ...scope })
    );
    const sharedOnPilot = await orch.handleFeishuMessage(
      "cli_pilotfixture",
      message({ messageId: "om_sharedmsg0001", text: "shared-pilot", ...scope })
    );
    expect(pilotFirst.action).toBe("dispatched");
    expect(plainFirst.action).toBe("dispatched");
    expect(sharedOnPlain.action).toBe("dispatched");
    expect(sharedOnPilot.action).toBe("dispatched");

    const grok = calls.filter((call) => call.url.includes("grok.example"));
    expect(grok.map((call) => call.url)).toEqual([
      "https://grok.example/pilot",
      PLAIN_URL,
      PLAIN_URL,
      "https://grok.example/pilot",
    ]);
    expect(grok[1]?.authorization).toBe(`Bearer ${PLAIN_BEARER}`);
    const plainEnvelope = JSON.parse(grok[1]!.body) as {
      binding_id: string;
      skip_if_no_reply: string;
      message: { text: string; prior_turns?: string[] };
    };
    const pilotEnvelope = JSON.parse(grok[0]!.body) as { skip_if_no_reply: string; message: { text: string } };
    expect(pilotEnvelope.skip_if_no_reply).toBe(SKIP_IF_NO_REPLY);
    expect(plainEnvelope.skip_if_no_reply).toBe(SKIP_IF_NO_REPLY);
    expect(plainEnvelope.binding_id).toBe("plain-fixture");
    expect(grok[1]!.body.indexOf('"skip_if_no_reply"')).toBeLessThan(grok[1]!.body.indexOf('"message"'));
    expect(plainEnvelope.message.text).not.toContain(SKIP_IF_NO_REPLY);
    expect(plainEnvelope.message.prior_turns ?? []).not.toContain("user:from-pilot");
    expect(await store.getTurns("pilot-fixture", scope.chatId, scope.senderOpenId, scope.rootId)).toEqual([
      "user:from-pilot",
      "user:shared-pilot",
    ]);
    expect(await store.getTurns("plain-fixture", scope.chatId, scope.senderOpenId, scope.rootId)).toEqual([
      "user:from-plain",
      "user:shared-plain",
    ]);

    const skipped = await orch.declineFeishuReply({ capabilityToken: pilotFirst.relayCapability! });
    expect(skipped.ok).toBe(true);
    expect(
      (await orch.completeFeishuReply({ capabilityToken: pilotFirst.relayCapability!, text: "should-not-send" })).ok
    ).toBe(false);

    now += 5 * 60 * 1000 + 1;
    const sweep = await orch.sweepTimeoutNotices();
    expect(sweep.noticed).toBeGreaterThan(0);
    const timeoutCall = calls.find((call) => call.url.includes("/reply") && call.body.includes(TIMEOUT_NOTICE_TEXT));
    expect(timeoutCall?.url).toContain("om_plainmsg00001");
    const plainToken = calls.find((call) => call.url.includes("tenant_access_token") && call.body.includes("cli_plainfixture"));
    const pilotToken = calls.find((call) => call.url.includes("tenant_access_token") && call.body.includes("cli_pilotfixture"));
    expect(plainToken?.body).toContain(PLAIN_APP);
    expect(plainToken?.body).not.toContain(PILOT_SECRET);
    expect(plainToken?.body).not.toContain(OTHER_APP);
    expect(pilotToken?.body).toContain(PILOT_SECRET);
    expect(pilotToken?.body).not.toContain(PLAIN_APP);

    const timestamp = String(Math.floor(now / 1000));
    const own = await signedEncryptedBody({
      plaintext: urlVerificationPlaintext("challenge_plain_ok", PLAIN_VERIFY),
      encryptKey: PLAIN_ENCRYPT,
      timestamp,
    });
    const accepted = await handleFeishuEventsRequest({
      request: new Request("https://relay.example/feishu/plain-fixture/events", {
        method: "POST",
        headers: own.headers,
        body: own.body,
      }),
      bindingIdFromPath: "plain-fixture",
      config,
      createOrchestrator: () => orch,
      nowMs: now,
    });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ challenge: "challenge_plain_ok" });
    const borrowed = await unsignedEncryptedBody(urlVerificationPlaintext("challenge_plain_ok", PLAIN_VERIFY), PILOT_ENCRYPT);
    const rejected = await handleFeishuEventsRequest({
      request: new Request("https://relay.example/feishu/plain-fixture/events", {
        method: "POST",
        headers: borrowed.headers,
        body: borrowed.body,
      }),
      bindingIdFromPath: "plain-fixture",
      config,
      createOrchestrator: () => orch,
      nowMs: now,
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: "decrypt_failed" });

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
      "ou_plainfixturebot"
    );
    expect(unmentioned).toEqual({ ok: false, reason: "group_not_mentioned" });
  });

  it("fails closed when a plaintext row is missing a required secret and does not borrow PILOT", async () => {
    const { relay, raw } = openDb("plain");
    expect(
      (
        await insertPlainBinding(
          relay,
          plainRow,
          { appSecret: PLAIN_APP, verificationToken: PLAIN_VERIFY, grokWebhookUrl: PLAIN_URL, grokWebhookBearer: PLAIN_BEARER },
          20
        )
      ).ok
    ).toBe(true);
    raw
      .prepare(
        `UPDATE binding_settings SET encrypt_key_env = 'PILOT_FEISHU_ENCRYPT_KEY' WHERE binding_id = 'plain-fixture'`
      )
      .run();
    const config = await loadRelayConfig(pilotEnv(relay));
    expect(config.bindings[0]?.feishuAppSecret).toBe(PILOT_SECRET);
    const plain = config.bindings.find((item) => item.bindingId === "plain-fixture");
    expect(plain?.ingressSecretsIsolated).toBe(true);
    expect(plain?.feishuAppSecret).toBe(PLAIN_APP);
    expect(plain?.encryptKey).toBeUndefined();
    expect(describeFeishuIngress(config).status).toBe("configured_unverified");
    expect(describeFeishuIngress(config, plain).status).toBe("fail_closed");
    expect(describeFeishuIngress(config, plain).blockers).toContain("binding_encrypt_key");
    expect(describeFeishuIngress(config, plain).blockers).not.toContain("PILOT_FEISHU_ENCRYPT_KEY");
    let dispatched = false;
    const response = await handleFeishuEventsRequest({
      request: new Request("https://relay.example/feishu/plain-fixture/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      bindingIdFromPath: "plain-fixture",
      config,
      createOrchestrator: () => {
        dispatched = true;
        throw new Error("should_not_dispatch");
      },
    });
    expect(response.status).toBe(503);
    expect(dispatched).toBe(false);
    assertNoMarkers(JSON.stringify(await response.json()));
  });

  it("does not let a plaintext row replace the pilot, and invalid JSON does not read the table", async () => {
    const { relay } = openDb("plain");
    expect(
      (
        await insertPlainBinding(
          relay,
          { ...plainRow, binding_id: "pilot-fixture", feishu_app_id: "cli_plainother" },
          plainSecrets,
          30
        )
      ).ok
    ).toBe(true);
    expect(
      (await insertPlainBinding(relay, { ...otherRow, feishu_app_id: "cli_pilotfixture" }, otherSecrets, 31)).ok
    ).toBe(true);
    const kept = await loadRelayConfig(pilotEnv(relay));
    expect(kept.bindings).toHaveLength(1);
    expect(kept.bindings[0]?.bindingId).toBe("pilot-fixture");
    expect(kept.bindings[0]?.feishuAppSecret).toBe(PILOT_SECRET);
    expect(kept.bindings[0]?.ingressSecretsIsolated).toBeUndefined();

    const { relay: jsonDb } = openDb("plain");
    expect((await insertPlainBinding(jsonDb, plainRow, plainSecrets, 32)).ok).toBe(true);
    expect((await loadRelayConfig(pilotEnv(jsonDb, { RELAY_BINDINGS_JSON: "{" }))).bindings).toEqual([]);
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
        RELAY_BINDINGS_JSON: document,
        JSON_APP_SECRET: "json-app-secret-fixture",
        JSON_ENCRYPT_KEY: "json-encrypt-fixture",
        JSON_VERIFICATION_TOKEN: "json-verify-fixture",
        JSON_WEBHOOK_URL: "https://grok.example/json",
        JSON_WEBHOOK_BEARER: "json-webhook-bearer",
      })
    );
    expect(valid.bindings.map((item) => item.bindingId)).toEqual(["json-fixture", "plain-fixture"]);
    expect(valid.bindings[0]?.feishuAppSecret).toBe("json-app-secret-fixture");
    expect(valid.bindings[1]?.feishuAppSecret).toBe(PLAIN_APP);
  });

  it("prints one plaintext INSERT from the environment and round-trips it", async () => {
    const script = readFileSync(path.join(ROOT, "scripts/print-binding-secrets-sql.ts"), "utf8");
    expect(script).not.toContain(PLAIN_APP);
    const { raw, relay } = openDb("plain");
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--disable-warning=ExperimentalWarning",
        path.join(ROOT, "scripts/print-binding-secrets-sql.ts"),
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
          BINDING_APP_SECRET: PLAIN_APP,
          BINDING_ENCRYPT_KEY: PLAIN_ENCRYPT,
          BINDING_VERIFICATION_TOKEN: PLAIN_VERIFY,
          BINDING_GROK_WEBHOOK_URL: PLAIN_URL,
          BINDING_GROK_WEBHOOK_BEARER: PLAIN_BEARER,
        },
      }
    );
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain(PLAIN_APP);
    expect(result.stdout).toContain("INSERT INTO binding_settings");
    expect(result.stdout).toContain(PLAIN_APP);
    expect(result.stdout).toContain("NULL, NULL, NULL, NULL, NULL");
    expect(result.stdout).not.toContain("binding_secret_ciphertext");
    raw.exec(result.stdout);
    const stored = await loadRelayConfig(pilotEnv(relay));
    const row = stored.bindings.find((item) => item.bindingId === "example-second-binding");
    expect(row?.feishuAppSecret).toBe(PLAIN_APP);
    expect(row?.encryptKey).toBe(PLAIN_ENCRYPT);
    expect(row?.ingressSecretsIsolated).toBe(true);
    expect(stored.bindings[0]?.feishuAppSecret).toBe(PILOT_SECRET);

    const rejected = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--disable-warning=ExperimentalWarning",
        path.join(ROOT, "scripts/print-binding-secrets-sql.ts"),
        "--binding-id",
        "example-second-binding",
        "--app-secret",
        PLAIN_APP,
      ],
      { cwd: ROOT, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } }
    );
    expect(rejected.status).toBe(1);
    expect(rejected.stdout).toBe("");
    expect(rejected.stderr).toContain("secret_on_argv");
    expect(rejected.stderr).not.toContain(PLAIN_APP);
  });
});
