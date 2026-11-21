import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const BEARER = "test-mcp-bearer-secret-32chars";

describe("pilot synthetic ingress disabled", () => {
  it("returns 404 when ENABLE_PILOT_SYNTHETIC_INGRESS is false", async () => {
    const health = await SELF.fetch("http://relay-vitest.example/healthz");
    const healthJson = (await health.json()) as { pilot_synthetic_ingress_enabled: boolean };
    expect(healthJson.pilot_synthetic_ingress_enabled).toBe(false);

    const res = await SELF.fetch("http://relay-vitest.example/pilot/synthetic-ingress", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${BEARER}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message_id: "pilot_syn_off1",
        chat_id: "oc_pilot_syn_off",
        sender_open_id: "ou_pilot_syn_u",
        text: "off",
      }),
    });
    expect(res.status).toBe(404);
  });
});