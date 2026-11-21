import { describe, expect, it } from "vitest";
import { safeJsonForLog } from "../src/lib/redact";

const APP_SECRET = "supersecret";
const ACCESS_TOKEN = "short-dummy";

describe("log redaction", () => {
  it("redacts short app_secret and tenant_access_token, including case and nesting", () => {
    const samples = [
      { app_secret: APP_SECRET, tenant_access_token: ACCESS_TOKEN },
      { App_Secret: APP_SECRET, TENANT_ACCESS_TOKEN: ACCESS_TOKEN },
      { appSecret: APP_SECRET, tenantAccessToken: ACCESS_TOKEN },
      { outer: { app_secret: APP_SECRET, nested: { tenant_access_token: ACCESS_TOKEN } } },
      { items: [{ app_secret: APP_SECRET, tenant_access_token: ACCESS_TOKEN }] },
    ];
    for (const sample of samples) {
      const out = safeJsonForLog(sample as Record<string, unknown>);
      expect(out).not.toContain(APP_SECRET);
      expect(out).not.toContain(ACCESS_TOKEN);
      expect(out).toContain("[redacted]");
    }
  });

  it("keeps relay_capability as [redacted] and leaves unrelated short text", () => {
    const out = safeJsonForLog({
      relay_capability: "rcap_short",
      detail: ACCESS_TOKEN,
      binding_id: "pilot-jiang-sicheng",
    });
    expect(out).toContain('"relay_capability":"[redacted]"');
    expect(out).not.toContain("rcap_short");
    expect(out).toContain(ACCESS_TOKEN);
    expect(out).toContain("pilot-jiang-sicheng");
  });
});
