/**
 * Offline order check. Starts from "script does not exist".
 * Does not call Cloudflare. The versions upload API is not a first create:
 * https://developers.cloudflare.com/workers/versions-and-deployments/deployment-management/
 * The stable first upload is PUT /accounts/{account_id}/workers/scripts/{script_name}:
 * https://developers.cloudflare.com/workers/platform/infrastructure-as-code/
 */
import { planDeploy } from "./plan-deploy.mjs";

const AFTER_CREATE = new Set(["bind_d1", "apply_schema", "secret_put", "pilot_update"]);

export function planLifecycle(steps) {
  let phase = "script_absent";
  const trace = [];
  for (const step of steps) {
    const result = applyStep(phase, step);
    trace.push({ step, ...result });
    if (!result.ok) return { ok: false, phase, error: result.error, step, trace, api_called: false };
    phase = result.phase;
  }
  return { ok: true, phase, trace, api_called: false };
}

function applyStep(phase, step) {
  if (step === "create_script") {
    if (phase !== "script_absent") return { ok: false, error: "create_only_when_absent", phase };
    const plan = planDeploy({ mode: "init", existingBindings: [], additions: {} });
    if (!plan.ok) return { ok: false, error: "init_plan", phase };
    const text = Object.fromEntries(plan.metadata.bindings.map((binding) => [binding.name, binding.text]));
    const switchesClosed =
      text.RELAY_DRY_RUN === "true" &&
      text.RELAY_GROK_DISPATCH_LIVE === "false" &&
      text.RELAY_FEISHU_EGRESS_LIVE === "false" &&
      text.ENABLE_PILOT_SYNTHETIC_INGRESS === "false";
    if (!switchesClosed) return { ok: false, error: "switches_not_closed", phase };
    if (plan.metadata.bindings.some((binding) => binding.name === "RELAY_DB" || binding.type === "d1" || binding.type === "secret_text")) {
      return { ok: false, error: "init_includes_binding", phase };
    }
    if ("observability" in plan.metadata || "logpush" in plan.metadata) {
      return { ok: false, error: "log_settings_present", phase };
    }
    return {
      ok: true,
      phase: "script_created",
      api: "PUT /accounts/{account_id}/workers/scripts/{script_name}",
      versions_api: false,
      sends_observability: false,
      switches_closed: true,
      api_called: false,
    };
  }
  if (AFTER_CREATE.has(step)) {
    if (phase === "script_absent") return { ok: false, error: "before_create", phase };
    return {
      ok: true,
      phase: step === "pilot_update" ? "pilot_update" : "configuring",
      api: step === "pilot_update" ? "POST /accounts/{account_id}/workers/scripts/{script_name}/versions?bindings_inherit=strict" : step,
      api_called: false,
    };
  }
  return { ok: false, error: "unknown_step", phase };
}
