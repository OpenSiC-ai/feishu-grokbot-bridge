import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PILOT_BASELINE_NAMES, planDeploy } from "../../connector/plan-deploy.mjs";

const example = readFileSync(new URL("../../connector/example.connector.json", import.meta.url), "utf8");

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
