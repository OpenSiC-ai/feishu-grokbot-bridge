import { describe, expect, it } from "vitest";
import { PILOT_BASELINE_NAMES, planDeploy } from "../../connector/plan-deploy.mjs";
import { renderPairing } from "../../connector/validate-connector.mjs";

const filled = renderPairing([
  {
    binding_id: "user-alpha",
    grok_bot_id: "11111111-1111-4111-8111-111111111111",
    feishu_app_id: "cli_userappone",
    feishu_domain: "https://open.feishu.cn",
    bot_open_id: "ou_userbotone",
    event_path: "/feishu/user-alpha/events",
    secret_env: {
      app_secret: "USER_ALPHA_FEISHU_APP_SECRET",
      encrypt_key: "USER_ALPHA_FEISHU_ENCRYPT_KEY",
      verification_token: "USER_ALPHA_FEISHU_VERIFICATION_TOKEN",
      grok_webhook_url: "USER_ALPHA_GROK_WEBHOOK_URL",
      grok_webhook_bearer: "USER_ALPHA_GROK_WEBHOOK_BEARER",
    },
  },
]);
if (!filled.ok) throw new Error(filled.errors.join(","));
const example = JSON.stringify(filled.document);

describe("deploy planner", () => {
  const existing = PILOT_BASELINE_NAMES.map((name) => ({ name, type: "secret_text" }));

  it("keeps every existing name and does not send log settings", () => {
    const plan = planDeploy({ mode: "pilot-update", existingBindings: existing, additions: {} });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.preserved_inherit).toEqual(PILOT_BASELINE_NAMES);
    expect(plan.metadata.bindings).toHaveLength(PILOT_BASELINE_NAMES.length);
    expect("observability" in plan.metadata).toBe(false);
    expect("logpush" in plan.metadata).toBe(false);
    expect(JSON.stringify(plan.metadata)).not.toContain("app_secret");
  });

  it("adds the live window and bindings document without dropping an extra name", () => {
    const plan = planDeploy({
      mode: "pilot-update",
      existingBindings: [...existing, { name: "CUSTOM_OPERATOR_FLAG", type: "plain_text" }],
      additions: { RELAY_LIVE_UNTIL_MS: "4102444800000", RELAY_BINDINGS_JSON: example },
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    for (const name of [...PILOT_BASELINE_NAMES, "CUSTOM_OPERATOR_FLAG"]) {
      expect(plan.metadata.bindings.some((binding) => binding.name === name)).toBe(true);
    }
    const json = plan.metadata.bindings.find((binding) => binding.name === "RELAY_BINDINGS_JSON");
    expect(json?.type).toBe("plain_text");
    expect(plan.plain_text_names).toEqual(["RELAY_LIVE_UNTIL_MS", "RELAY_BINDINGS_JSON"]);
  });

  it("does not invent a missing binding and rejects secret additions", () => {
    const plan = planDeploy({
      mode: "pilot-update",
      existingBindings: existing.filter((item) => item.name !== "RELAY_DB"),
      additions: {},
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.absent_baseline).toEqual(["RELAY_DB"]);
    expect(plan.metadata.bindings.some((binding) => binding.name === "RELAY_DB")).toBe(false);
    expect(plan.metadata.bindings).toHaveLength(PILOT_BASELINE_NAMES.length - 1);

    const rejected = planDeploy({
      mode: "pilot-update",
      existingBindings: existing,
      additions: { PILOT_FEISHU_APP_SECRET: "value-must-not-be-planned" },
    });
    expect(rejected.ok).toBe(false);
  });

  it("init writes safety defaults and no secret values", () => {
    const plan = planDeploy({ mode: "init", existingBindings: [], additions: { RELAY_BINDINGS_JSON: example } });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.metadata.bindings.find((binding) => binding.name === "RELAY_DRY_RUN")?.text).toBe("true");
    expect(plan.metadata.bindings.find((binding) => binding.name === "RELAY_FEISHU_EGRESS_LIVE")?.text).toBe("false");
    expect(JSON.stringify(plan.metadata)).not.toContain("supersecret");
  });
});
