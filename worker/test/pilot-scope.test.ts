import { describe, expect, it } from "vitest";
import { validatePilotIngressBody } from "../src/pilot/scope";

describe("pilot ingress scope", () => {
  const defaults = {
    messageId: "pilot_syn_1",
    chatId: "oc_pilot_syn_c",
    senderOpenId: "ou_pilot_syn_u",
  };

  it("rejects http url fields", () => {
    expect(validatePilotIngressBody({ text: "https://evil.test" }, defaults)).toBe("url_field_forbidden");
  });

  it("accepts scoped ids", () => {
    expect(validatePilotIngressBody({ text: "hi" }, defaults)).toBeNull();
  });
});