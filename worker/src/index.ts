import { createMcpHandler } from "agents/mcp/server";
import { loadRelayConfig, type RelayConfig } from "./config";
import type { Env } from "./env";
import { handleFeishuEventsRequest } from "./feishu/ingress";
import { describeFeishuBindings, describeFeishuIngress } from "./feishu/readiness";
import { feishuEgressLive, grokDispatchLive } from "./lib/egress";
import { safeJsonForLog } from "./lib/redact";
import { authorizeBearer, jsonResponse, resolveMcpCaller } from "./http/auth";
import { buildMcpServer } from "./mcp/create-mcp-server";
import {
  PILOT_CHAT_PREFIX,
  PILOT_MESSAGE_PREFIX,
  PILOT_SENDER_PREFIX,
  validatePilotIngressBody,
  type PilotIngressBody,
} from "./pilot/scope";
import { TASKLIST_PATROL_CRON } from "./feishu/tasklist-patrol";
import { RelayOrchestrator } from "./relay/orchestrator";
import { D1RelayStore } from "./store/d1-store";

function scheduleTimeoutSweep(env: Env, ctx: ExecutionContext, config: RelayConfig): void {
  ctx.waitUntil(createOrchestrator(env, ctx, config).sweepTimeoutNotices());
}

function createOrchestrator(env: Env, ctx: ExecutionContext, config: RelayConfig): RelayOrchestrator {
  const store = new D1RelayStore(env.RELAY_DB);
  return new RelayOrchestrator({
    config,
    store,
    defer: (task) => ctx.waitUntil(task),
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const config = await loadRelayConfig(env);
    scheduleTimeoutSweep(env, ctx, config);
    const url = new URL(request.url);

    if (url.pathname === "/healthz" && request.method === "GET") {
      return jsonResponse({
        ok: true,
        runtime: "cloudflare-workers",
        masterDryRun: config.masterDryRun,
        grok_dispatch_live: grokDispatchLive(config),
        feishu_egress_live: feishuEgressLive(config),
        live_window_open: true, // deprecated; time window removed, always true, not a gate
        feishu_crypto_ingress: describeFeishuIngress(config),
        feishu_app_secret_present: Boolean(config.bindings[0]?.feishuAppSecret),
        feishu_bindings: describeFeishuBindings(config),
        pilot_synthetic_ingress_enabled: config.enablePilotSyntheticIngress,
      });
    }

    const feishuEvents = url.pathname.match(/^\/feishu\/([^/]+)\/events$/);
    if (feishuEvents) {
      return handleFeishuEventsRequest({
        request,
        bindingIdFromPath: feishuEvents[1] ?? "",
        config,
        createOrchestrator: () => createOrchestrator(env, ctx, config),
      });
    }

    if (url.pathname === "/pilot/receipt/status" && request.method === "GET") {
      if (!authorizeBearer(request, config.mcpHttpBearer)) {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      if (url.searchParams.has("capability")) {
        return jsonResponse(
          {
            error: "capability_query_forbidden",
            hint: "Use correlation_id query only; do not put relay_capability in URLs.",
          },
          400
        );
      }
      const correlationId = url.searchParams.get("correlation_id");
      if (!correlationId) {
        return jsonResponse({ error: "correlation_id_required" }, 400);
      }
      const store = new D1RelayStore(env.RELAY_DB);
      const now = Date.now();
      const ctxRow = await store.getContextByCorrelation(correlationId, now);
      if (!ctxRow) return jsonResponse({ error: "not_found_or_expired" }, 404);
      const outbound = await store.getOutbound(`out:${ctxRow.capabilityToken}:single`);
      return jsonResponse({
        correlation_id: ctxRow.correlationId,
        reply_completed: Boolean(ctxRow.replyCompleted),
        outbound_status: outbound?.status ?? "none",
        feishu_egress_live: feishuEgressLive(config),
        grok_dispatch_live: grokDispatchLive(config),
        expires_at_ms: ctxRow.expiresAtMs,
      });
    }

    if (url.pathname === "/pilot/synthetic-ingress" && request.method === "POST") {
      if (!config.enablePilotSyntheticIngress) {
        return new Response(null, { status: 404 });
      }
      if (!authorizeBearer(request, config.mcpHttpBearer)) {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      let body: PilotIngressBody;
      try {
        body = (await request.json()) as PilotIngressBody;
      } catch {
        return jsonResponse({ error: "invalid_json" }, 400);
      }
      const defaults = {
        messageId: `${PILOT_MESSAGE_PREFIX}${Date.now()}`,
        chatId: `${PILOT_CHAT_PREFIX}default`,
        senderOpenId: `${PILOT_SENDER_PREFIX}operator`,
      };
      const scopeErr = validatePilotIngressBody(body, defaults);
      if (scopeErr) return jsonResponse({ error: scopeErr }, 400);

      const binding = config.bindings[0]!;
      const orchestrator = createOrchestrator(env, ctx, config);
      const result = await orchestrator.handleFeishuMessage(binding.feishuAppId, {
        messageId: body.message_id ?? defaults.messageId,
        chatId: body.chat_id ?? defaults.chatId,
        chatKind: "p2p",
        senderOpenId: body.sender_open_id ?? defaults.senderOpenId,
        text: body.text ?? "pilot synthetic ping",
        mentionedBot: false,
        rootId: body.root_id,
      });

      console.log(
        safeJsonForLog({
          msg: "pilot_synthetic_ingress",
          action: result.action,
          binding_id: binding.bindingId,
          grok_dispatch_live: grokDispatchLive(config),
          feishu_egress_live: feishuEgressLive(config),
        })
      );

      return jsonResponse({
        action: result.action,
        detail: result.detail,
        binding_id: binding.bindingId,
        correlation_id: result.correlationId,
        relay_capability: result.relayCapability,
        grok_dispatch_live: grokDispatchLive(config),
        feishu_egress_live: feishuEgressLive(config),
      });
    }

    if (url.pathname === "/mcp") {
      const caller = resolveMcpCaller(request, config);
      if (!caller) {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      const orchestrator = createOrchestrator(env, ctx, config);
      const handler = createMcpHandler(() => buildMcpServer(orchestrator, caller.bindingId, config), {
        route: "/mcp",
        legacy: "stateless",
      });
      return handler(request, env, ctx);
    }

    return new Response("not_found", { status: 404 });
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const config = await loadRelayConfig(env);
    scheduleTimeoutSweep(env, ctx, config);
    if (controller.cron === TASKLIST_PATROL_CRON) {
      ctx.waitUntil(createOrchestrator(env, ctx, config).patrolFeishuTasklists());
    }
  },
} satisfies ExportedHandler<Env>;