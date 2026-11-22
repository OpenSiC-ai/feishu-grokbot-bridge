import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { RelayConfig } from "../src/config";
import { decryptFeishuEncrypt, encryptFeishuPayload } from "../src/feishu/crypto";
import { handleFeishuEventsRequest } from "../src/feishu/ingress";
import { describeFeishuIngress } from "../src/feishu/readiness";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { MemoryRelayStore } from "../src/store/memory-store";
import {
  disguisedUrlVerification,
  FEISHU_FIXTURE,
  messagePlaintext,
  signedEncryptedBody,
  unsignedEncryptedBody,
  urlVerificationPlaintext,
} from "./feishu-fixtures";

function readyConfig(): RelayConfig {
  return {
    masterDryRun: true,
    grokDispatchLive: false,
    feishuEgressLive: false,
    mcpHttpBearer: "test-mcp-bearer-secret-32chars",
    enablePilotSyntheticIngress: false,
    capabilityTtlMs: 900_000,
    dedupTtlMs: 86_400_000,
    liveUntilMs: null,
    feishuEncryptKey: FEISHU_FIXTURE.encryptKey,
    feishuVerificationToken: FEISHU_FIXTURE.verificationToken,
    feishuBotOpenId: FEISHU_FIXTURE.botOpenId,
    bindings: [
      {
        bindingId: FEISHU_FIXTURE.bindingId,
        grokBotId: "3d97dad9-8a42-4cce-8c47-45d2bb72906d",
        feishuAppId: FEISHU_FIXTURE.appId,
        feishuDomain: "https://open.feishu.cn",
      },
    ],
  };
}

async function post(
  config: RelayConfig,
  signed: { body: string; headers: Record<string, string> },
  store = new MemoryRelayStore()
) {
  const orchestrator = new RelayOrchestrator({ config, store });
  let calls = 0;
  const response = await handleFeishuEventsRequest({
    request: new Request(`https://relay.test/feishu/${FEISHU_FIXTURE.bindingId}/events`, {
      method: "POST",
      headers: signed.headers,
      body: signed.body,
    }),
    bindingIdFromPath: FEISHU_FIXTURE.bindingId,
    config,
    createOrchestrator: () => {
      calls += 1;
      return orchestrator;
    },
  });
  const text = await response.text();
  return { status: response.status, text, json: JSON.parse(text) as Record<string, unknown>, calls };
}

describe("feishu webcrypto", () => {
  it("decrypts the Feishu sample vector to hello world", async () => {
    const plain = await decryptFeishuEncrypt("test key", "P37w+VZImNgPEO1RBhJ6RtKl7n6zymIbEG1pReEzghk=");
    expect(plain).toBe("hello world");
  });
});

describe("feishu ingress handler", () => {
  it("keeps production wrangler defaults fail-safe and free of ingress secrets", () => {
    const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
    expect(toml).toMatch(/RELAY_DRY_RUN\s*=\s*"true"/);
    expect(toml).toMatch(/RELAY_FEISHU_EGRESS_LIVE\s*=\s*"false"/);
    expect(toml).toMatch(/RELAY_GROK_DISPATCH_LIVE\s*=\s*"false"/);
    expect(toml).toMatch(/ENABLE_PILOT_SYNTHETIC_INGRESS\s*=\s*"false"/);
    expect(toml).not.toMatch(/^\s*PILOT_FEISHU_ENCRYPT_KEY\s*=/m);
    expect(toml).not.toMatch(/^\s*PILOT_FEISHU_VERIFICATION_TOKEN\s*=/m);
    expect(toml).not.toMatch(/^\s*PILOT_FEISHU_APP_SECRET\s*=/m);

    const deploy = readFileSync(new URL("../wrangler.pilot-deploy.toml", import.meta.url), "utf8");
    expect(deploy).toContain('database_id = "e8c7cc95-6fa1-4f23-be29-41769e80d23c"');
    expect(deploy).not.toMatch(/\[vars\]/);
    expect(deploy).not.toMatch(/ENCRYPT_KEY\s*=/);
    expect(deploy).not.toMatch(/VERIFICATION_TOKEN\s*=/);
    expect(deploy).not.toMatch(/APP_SECRET\s*=/);
    expect(deploy).not.toMatch(/routes\s*=/);
    expect(deploy).not.toMatch(/\[observability\]/);
    expect(deploy).not.toMatch(/^\s*enabled\s*=\s*true/m);
  });

  it("fail-closes when secrets are missing and does not echo fixture material", async () => {
    const config = readyConfig();
    config.feishuEncryptKey = undefined;
    config.feishuVerificationToken = undefined;
    config.feishuBotOpenId = undefined;
    config.bindings[0]!.feishuAppId = "pilot-feishu-app-placeholder";
    const readiness = describeFeishuIngress(config);
    expect(readiness.status).toBe("fail_closed");
    expect(readiness.live_feishu_verified).toBe(false);
    expect(readiness.blockers).toEqual([
      "PILOT_FEISHU_ENCRYPT_KEY",
      "PILOT_FEISHU_VERIFICATION_TOKEN",
      "PILOT_FEISHU_APP_ID",
      "PILOT_FEISHU_BOT_OPEN_ID",
    ]);

    const signed = await signedEncryptedBody({ plaintext: urlVerificationPlaintext() });
    const res = await post(config, signed);
    expect(res.status).toBe(503);
    expect(res.json.error).toBe("feishu_ingress_fail_closed");
    expect(res.text).not.toContain(FEISHU_FIXTURE.encryptKey);
    expect(res.text).not.toContain(FEISHU_FIXTURE.verificationToken);
    expect(res.text).not.toContain("rcap_");
  });

  it("returns the url_verification challenge and nothing else", async () => {
    const signed = await signedEncryptedBody({
      plaintext: urlVerificationPlaintext("challenge_ok_1"),
    });
    const res = await post(readyConfig(), signed);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ challenge: "challenge_ok_1" });
    expect(res.calls).toBe(0);
  });

  it("accepts the official unsigned encrypted url_verification", async () => {
    const started = performance.now();
    const res = await post(readyConfig(), await unsignedEncryptedBody(urlVerificationPlaintext("ajls384kdjxxxx")));
    const elapsedMs = performance.now() - started;
    console.log(`URL_VERIFY_ELAPSED_MS unit_unsigned ${elapsedMs.toFixed(3)}`);
    expect(elapsedMs).toBeLessThan(1000);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ challenge: "ajls384kdjxxxx" });
    expect(res.calls).toBe(0);
    expect(res.text).not.toContain(FEISHU_FIXTURE.verificationToken);
  });

  it("rejects an unsigned url_verification with the wrong token", async () => {
    const res = await post(
      readyConfig(),
      await unsignedEncryptedBody(urlVerificationPlaintext("ajls384kdjxxxx", "wrong-verification-token"))
    );
    expect(res.status).toBe(401);
    expect(res.json.error).toBe("verification_token_mismatch");
    expect(res.json).not.toHaveProperty("challenge");
    expect(res.calls).toBe(0);
  });

  it("rejects unsigned malformed ciphertext", async () => {
    const res = await post(readyConfig(), {
      body: JSON.stringify({ encrypt: "****not-base64****" }),
      headers: { "content-type": "application/json" },
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("decrypt_failed");
    expect(res.calls).toBe(0);
  });

  it("rejects a business event that has no signature", async () => {
    const res = await post(
      readyConfig(),
      await unsignedEncryptedBody(messagePlaintext({ messageId: "om_unsigned_biz", chatType: "p2p" }))
    );
    expect(res.status).toBe(401);
    expect(res.json.error).toBe("signature_invalid");
    expect(res.calls).toBe(0);
  });

  it("rejects a disguised url_verification that also carries a business event", async () => {
    const unsigned = await post(
      readyConfig(),
      await unsignedEncryptedBody(disguisedUrlVerification("om_disguised_unsigned"))
    );
    expect(unsigned.status).toBe(401);
    expect(unsigned.json.error).toBe("signature_invalid");
    expect(unsigned.calls).toBe(0);

    const signed = await post(readyConfig(), await signedEncryptedBody({ plaintext: disguisedUrlVerification("om_disguised_signed") }));
    expect(signed.status).toBe(400);
    expect(signed.json.error).toBe("url_verification_rejected");
    expect(signed.json).not.toHaveProperty("challenge");
    expect(signed.calls).toBe(0);
  });

  it("rejects a bad signature", async () => {
    const signed = await signedEncryptedBody({
      plaintext: urlVerificationPlaintext(),
      signature: "ab".repeat(32),
    });
    const res = await post(readyConfig(), signed);
    expect(res.status).toBe(401);
    expect(res.json.error).toBe("signature_invalid");
  });

  it("rejects a stale timestamp as a signature failure", async () => {
    const signed = await signedEncryptedBody({
      plaintext: urlVerificationPlaintext(),
      timestamp: String(Math.floor(Date.now() / 1000) - 8 * 60 * 60),
    });
    const res = await post(readyConfig(), signed);
    expect(res.status).toBe(401);
    expect(res.json.error).toBe("signature_invalid");
  });

  it("rejects the wrong verification token", async () => {
    const signed = await signedEncryptedBody({
      plaintext: messagePlaintext({
        messageId: "om_bad_token",
        chatType: "p2p",
        token: "wrong-verification-token",
      }),
    });
    const res = await post(readyConfig(), signed);
    expect(res.status).toBe(401);
    expect(res.json.error).toBe("verification_token_mismatch");
  });

  it("rejects the wrong app_id", async () => {
    const signed = await signedEncryptedBody({
      plaintext: messagePlaintext({
        messageId: "om_bad_app",
        chatType: "p2p",
        appId: "cli_otherapp1234",
      }),
    });
    const res = await post(readyConfig(), signed);
    expect(res.status).toBe(401);
    expect(res.json.error).toBe("app_id_mismatch");
  });

  it("rejects malformed ciphertext after a valid signature", async () => {
    const signed = await signedEncryptedBody({
      plaintext: {},
      rawBody: JSON.stringify({ encrypt: "****not-base64****" }),
    });
    const res = await post(readyConfig(), signed);
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("decrypt_failed");
  });

  it("rejects ciphertext produced with a different encrypt key", async () => {
    const encrypt = await encryptFeishuPayload("another-encrypt-key-xx", JSON.stringify({ ok: false }));
    const signed = await signedEncryptedBody({
      plaintext: {},
      rawBody: JSON.stringify({ encrypt }),
    });
    const res = await post(readyConfig(), signed);
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("decrypt_failed");
  });

  it("skips a group message that does not @ the bot", async () => {
    const signed = await signedEncryptedBody({
      plaintext: messagePlaintext({
        messageId: "om_group_no_at",
        chatType: "group",
        mentionOpenIds: [FEISHU_FIXTURE.otherOpenId],
      }),
    });
    const res = await post(readyConfig(), signed);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ ok: true, action: "skipped", detail: "group_not_mentioned" });
  });

  it("dedups the same message_id and does not return a capability", async () => {
    const plaintext = messagePlaintext({
      messageId: "om_dedup_unit",
      chatType: "group",
      mentionOpenIds: [FEISHU_FIXTURE.botOpenId],
    });
    const store = new MemoryRelayStore();
    const firstSigned = await signedEncryptedBody({ plaintext });
    const secondSigned = await signedEncryptedBody({ plaintext });
    const first = await post(readyConfig(), firstSigned, store);
    const second = await post(readyConfig(), secondSigned, store);
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ ok: true, action: "dispatched", detail: "grok_dispatch_suppressed" });
    expect(second.status).toBe(200);
    expect(second.json).toMatchObject({ ok: true, action: "duplicate" });
    expect(first.text).not.toContain("rcap_");
    expect(second.text).not.toContain("rcap_");
    expect(first.text).not.toContain(FEISHU_FIXTURE.encryptKey);
    expect(JSON.stringify(firstSigned.body)).not.toBe(JSON.stringify(secondSigned.body));
  });
});
