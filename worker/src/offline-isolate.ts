/**
 * Offline prior_turns check. Uses D1RelayStore against the shipped SQL schema
 * on node:sqlite, then the real RelayOrchestrator webhook envelope.
 * This is not the workerd HTTP entry, not remote D1, and not a Grok routine.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_CAPABILITY_TTL_MS, type RelayConfig } from "./config";
import { RelayOrchestrator } from "./relay/orchestrator";
import { D1RelayStore } from "./store/d1-store";
import type { ParsedFeishuMessage } from "./types";

const GROK_BOT = "00000000-0000-4000-8000-0000000000aa";
const ORIGIN = "http://127.0.0.1:9";

type Hit = { url: string; body: string; authorization: string };

export async function runTurnIsolation(schemaSql: string): Promise<Record<string, unknown>> {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("network_forbidden");
  };
  const hits: Hit[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? init.body : "";
    const authorization = new Headers(init?.headers).get("authorization") ?? "";
    hits.push({ url, body, authorization });
    if (url.includes("tenant_access_token")) {
      const appId = JSON.parse(body).app_id as string;
      return Response.json({ code: 0, tenant_access_token: `t-${appId}`, expire: 7200 });
    }
    if (url.includes("/reply")) {
      const created = `om_ack${String(hits.length).padStart(8, "0")}`;
      return Response.json({ code: 0, data: { message_id: created } });
    }
    if (url.includes("/reactions")) {
      return Response.json({ code: 0, data: { reaction_id: "react_isolate_0001" } });
    }
    return Response.json({ code: 0 });
  };

  try {
    if (!schemaSql.includes("conversation_turns")) return fail("schema_missing_turns");
    const store = new D1RelayStore(openSchema(schemaSql));
    const orchestrator = new RelayOrchestrator({
      config: fixtureConfig(),
      store,
      fetchImpl,
    });

    const sent: Array<{ prior?: string[]; binding: string; bot?: string; capability?: string; url?: string }> = [];
    async function post(appId: string, message: ParsedFeishuMessage) {
      const before = hits.length;
      const result = await orchestrator.handleFeishuMessage(appId, message);
      const webhook = hits.slice(before).find((hit) => hit.url.includes("/grok/"));
      if (!webhook || result.action !== "dispatched" || !result.relayCapability) return fail("dispatch");
      const envelope = JSON.parse(webhook.body) as {
        binding_id: string;
        grok_bot_id?: string;
        message: { prior_turns?: string[]; text: string };
      };
      sent.push({
        prior: envelope.message.prior_turns,
        binding: envelope.binding_id,
        bot: envelope.grok_bot_id,
        capability: result.relayCapability,
        url: webhook.url,
      });
      return { ok: true as const };
    }

    const thread = { chatId: "oc_groupone", rootId: "om_threadone", senderOpenId: "ou_userone" };
    const messages: Array<[string, ParsedFeishuMessage]> = [
      ["cli_isolateappa", group("om_msgalpha01", thread, "alpha")],
      ["cli_isolateappa", group("om_msgbeta0001", thread, "beta")],
      ["cli_isolateappa", group("om_msggamma001", { ...thread, rootId: "om_threadtwo" }, "gamma")],
      ["cli_isolateappa", group("om_msgdelta001", { ...thread, chatId: "oc_grouptwo" }, "delta")],
      ["cli_isolateappa", group("om_msgepsilon1", { ...thread, senderOpenId: "ou_usertwo" }, "epsilon")],
      ["cli_isolateappb", group("om_msgzeta0001", thread, "zeta")],
    ];
    for (const [appId, message] of messages) {
      const outcome = await post(appId, message);
      if (!outcome.ok) return outcome;
    }

    const isolated =
      sent[0]?.prior === undefined &&
      same(sent[1]?.prior, ["user:alpha"]) &&
      sent[2]?.prior === undefined &&
      sent[3]?.prior === undefined &&
      sent[4]?.prior === undefined &&
      sent[5]?.prior === undefined &&
      sent.every((item) => item.bot === GROK_BOT) &&
      sent.slice(0, 5).every((item) => item.binding === "entry-a" && item.url?.endsWith("/grok/a")) &&
      sent[5]?.binding === "entry-b" &&
      sent[5]?.url?.endsWith("/grok/b");
    const grokHits = hits.filter((hit) => hit.url.includes("/grok/"));
    const webhookBearerOk =
      grokHits.slice(0, 5).every((hit) => hit.authorization === "Bearer fixture-webhook-bearer-a") &&
      grokHits[5]?.authorization === "Bearer fixture-webhook-bearer-b" &&
      grokHits.every((hit) => !hit.authorization.includes("fixture-mcp-bearer"));
    if (!isolated || !webhookBearerOk) return fail("prior_turns_crossed");

    const replyA = await orchestrator.completeFeishuReply({
      capabilityToken: sent[1]!.capability!,
      text: "reply-beta",
    });
    if (!replyA.ok || replyA.dryRun) return fail("reply_a");
    const forged = await orchestrator.completeFeishuReply({
      capabilityToken: "rcap_notissued",
      text: "should-fail",
    });
    if (forged.ok || forged.error !== "invalid_or_expired_capability") return fail("forged_capability");

    const answerHit = hits.find((hit) => hit.body.includes("reply-beta"));
    const answerToken = hits
      .slice(0, answerHit ? hits.indexOf(answerHit) : 0)
      .reverse()
      .find((hit) => hit.url.includes("tenant_access_token"));
    if (!answerHit || !answerHit.url.includes("/reply")) return fail("reply_not_new_message");
    if (!answerToken?.body.includes("cli_isolateappa") || !answerToken.body.includes("fixture-app-secret-a")) {
      return fail("capability_app");
    }
    if (answerToken.body.includes("fixture-app-secret-b") || answerToken.body.includes("cli_isolateappb")) {
      return fail("capability_cross_app");
    }
    if (answerHit.url.includes("om_msgzeta0001")) return fail("reply_cross_message");

    const continued = await post("cli_isolateappa", group("om_msgeta00001", thread, "eta"));
    if (!continued.ok) return continued;
    const returned = same(sent[6]?.prior, ["user:alpha", "user:beta", "assistant:reply-beta"]);
    if (!returned) return fail("context_not_returned");
    if (sent[6]?.prior?.some((line) => line.includes("gamma") || line.includes("delta") || line.includes("epsilon") || line.includes("zeta"))) {
      return fail("context_crossed");
    }

    return {
      ok: true,
      store: "D1RelayStore",
      schema_executed: true,
      remote_d1: false,
      same_grok_bot: true,
      prior_turns_isolated: true,
      context_returned_after_reply: true,
      forged_capability_rejected: true,
      capability_stays_on_own_app: true,
      network_fetch_used: false,
      grok_native_context_verified: false,
      group_mention_filter_verified: false,
      second_real_bot_verified: false,
      strict_upload_verified: false,
      real_feishu_verified: false,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "exception";
    if (/secret|bearer|rcap_/i.test(message)) return fail("exception");
    return { ok: false, error: message, grok_native_context_verified: false };
  } finally {
    globalThis.fetch = previousFetch;
  }
}

function fail(error: string): { ok: false; error: string; grok_native_context_verified: false } {
  return { ok: false, error, grok_native_context_verified: false };
}

function same(value: string[] | undefined, expected: string[]): boolean {
  return Array.isArray(value) && value.length === expected.length && value.every((item, index) => item === expected[index]);
}

function group(
  messageId: string,
  scope: { chatId: string; rootId: string; senderOpenId: string },
  text: string
): ParsedFeishuMessage {
  return {
    messageId,
    chatId: scope.chatId,
    chatKind: "group",
    senderOpenId: scope.senderOpenId,
    text,
    mentionedBot: true,
    rootId: scope.rootId,
  };
}

function fixtureConfig(): RelayConfig {
  return {
    masterDryRun: false,
    grokDispatchLive: true,
    feishuEgressLive: true,
    mcpHttpBearer: "fixture-mcp-bearer-not-a-secret",
    enablePilotSyntheticIngress: false,
    capabilityTtlMs: DEFAULT_CAPABILITY_TTL_MS,
    dedupTtlMs: 86400000,
    liveUntilMs: 4102444800000,
    bindings: [
      {
        bindingId: "entry-a",
        grokBotId: GROK_BOT,
        grokWebhookUrl: `${ORIGIN}/grok/a`,
        grokWebhookBearer: "fixture-webhook-bearer-a",
        feishuAppId: "cli_isolateappa",
        feishuAppSecret: "fixture-app-secret-a",
        feishuDomain: ORIGIN,
      },
      {
        bindingId: "entry-b",
        grokBotId: GROK_BOT,
        grokWebhookUrl: `${ORIGIN}/grok/b`,
        grokWebhookBearer: "fixture-webhook-bearer-b",
        feishuAppId: "cli_isolateappb",
        feishuAppSecret: "fixture-app-secret-b",
        feishuDomain: ORIGIN,
      },
    ],
  };
}

function openSchema(schemaSql: string): D1Database {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  return {
    prepare(sql: string) {
      const statement = db.prepare(sql);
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
      return { bind: bound };
    },
  } as unknown as D1Database;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const schemaPath = path.join(here, "..", "schema", "0001_relay_schema.sql");
  const report = await runTurnIsolation(readFileSync(schemaPath, "utf8"));
  console.log(JSON.stringify(report));
  if (!report.ok) process.exit(1);
}
