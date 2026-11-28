/**
 * Feishu crypto ingress against workerd (wrangler unstable_dev + local D1).
 * Fixture secrets live only in wrangler.vitest-feishu-ingress.toml.
 */
import { unstable_dev } from "wrangler";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Unstable_DevWorker } from "wrangler";
import {
  disguisedUrlVerification,
  FEISHU_FIXTURE,
  messagePlaintext,
  signedEncryptedBody,
  unsignedEncryptedBody,
  urlVerificationPlaintext,
} from "./feishu-fixtures";
import { workerOrigin } from "./worker-mcp-helpers";

describe("feishu ingress (unstable_dev + D1)", () => {
  let worker: Unstable_DevWorker;

  beforeAll(async () => {
    worker = await unstable_dev("src/index.ts", {
      config: "wrangler.vitest-feishu-ingress.toml",
      local: true,
      experimental: { disableExperimentalWarning: true },
    });
  }, 120_000);

  afterAll(async () => {
    await worker?.stop();
  });

  async function postEvents(signed: { body: string; headers: Record<string, string> }) {
    const response = await worker.fetch(`${workerOrigin(worker)}/feishu/${FEISHU_FIXTURE.bindingId}/events`, {
      method: "POST",
      headers: signed.headers,
      body: signed.body,
    });
    const text = await response.text();
    return { status: response.status, text, json: JSON.parse(text) as Record<string, unknown> };
  }

  it("healthz reports configured_unverified with safe defaults", async () => {
    const response = await worker.fetch(`${workerOrigin(worker)}/healthz`);
    expect(response.status).toBe(200);
    const json = (await response.json()) as {
      ok: boolean;
      masterDryRun: boolean;
      grok_dispatch_live: boolean;
      feishu_egress_live: boolean;
      live_window_open: boolean;
      pilot_synthetic_ingress_enabled: boolean;
      feishu_crypto_ingress: { status: string; live_feishu_verified: boolean; blockers: string[] };
      feishu_bindings: Array<{ binding_id: string; feishu_crypto_ingress: { status: string } }>;
    };
    expect(json.ok).toBe(true);
    expect(json.masterDryRun).toBe(true);
    expect(json.grok_dispatch_live).toBe(false);
    expect(json.feishu_egress_live).toBe(false);
    expect(json.live_window_open).toBe(true);
    expect(json.pilot_synthetic_ingress_enabled).toBe(false);
    expect(json.feishu_crypto_ingress.status).toBe("configured_unverified");
    expect(json.feishu_crypto_ingress.live_feishu_verified).toBe(false);
    expect(json.feishu_crypto_ingress.blockers).toEqual([]);
    expect(json.feishu_bindings).toHaveLength(1);
    expect(json.feishu_bindings[0]?.binding_id).toBe(FEISHU_FIXTURE.bindingId);
    expect(json.feishu_bindings[0]?.feishu_crypto_ingress.status).toBe("configured_unverified");
    const body = JSON.stringify(json);
    expect(body).not.toContain(FEISHU_FIXTURE.encryptKey);
    expect(body).not.toContain(FEISHU_FIXTURE.verificationToken);
    expect(body).not.toContain(FEISHU_FIXTURE.botOpenId);
    expect(body).not.toContain(FEISHU_FIXTURE.userOpenId);
  });

  it("rejects a bad signature", async () => {
    const signed = await signedEncryptedBody({
      plaintext: urlVerificationPlaintext(),
      signature: "cd".repeat(32),
    });
    const res = await postEvents(signed);
    expect(res.status).toBe(401);
    expect(res.json.error).toBe("signature_invalid");
  });

  it("rejects the wrong verification token", async () => {
    const signed = await signedEncryptedBody({
      plaintext: messagePlaintext({
        messageId: `om_tok_${Date.now()}`,
        chatType: "p2p",
        token: "wrong-verification-token",
      }),
    });
    const res = await postEvents(signed);
    expect(res.status).toBe(401);
    expect(res.json.error).toBe("verification_token_mismatch");
  });

  it("rejects the wrong app_id", async () => {
    const signed = await signedEncryptedBody({
      plaintext: messagePlaintext({
        messageId: `om_app_${Date.now()}`,
        chatType: "p2p",
        appId: "cli_otherapp1234",
      }),
    });
    const res = await postEvents(signed);
    expect(res.status).toBe(401);
    expect(res.json.error).toBe("app_id_mismatch");
  });

  it("rejects malformed ciphertext", async () => {
    const signed = await signedEncryptedBody({
      plaintext: {},
      rawBody: JSON.stringify({ encrypt: "****not-base64****" }),
    });
    const res = await postEvents(signed);
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("decrypt_failed");
  });

  it("skips a group message that does not @ the bot", async () => {
    const signed = await signedEncryptedBody({
      plaintext: messagePlaintext({
        messageId: `om_noat_${Date.now()}`,
        chatType: "group",
        mentionOpenIds: [FEISHU_FIXTURE.otherOpenId],
      }),
    });
    const res = await postEvents(signed);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ ok: true, action: "skipped", detail: "group_not_mentioned" });
  });

  it("answers url_verification with the challenge only", async () => {
    const signed = await signedEncryptedBody({
      plaintext: urlVerificationPlaintext("challenge_workerd_1"),
    });
    const res = await postEvents(signed);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ challenge: "challenge_workerd_1" });
  });

  it("accepts official unsigned encrypted url_verification inside workerd", async () => {
    const started = performance.now();
    const res = await postEvents(await unsignedEncryptedBody(urlVerificationPlaintext("ajls384kdjxxxx")));
    const elapsedMs = performance.now() - started;
    console.log(`URL_VERIFY_ELAPSED_MS workerd_unsigned ${elapsedMs.toFixed(3)}`);
    expect(elapsedMs).toBeLessThan(1000);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ challenge: "ajls384kdjxxxx" });
    expect(res.text).not.toContain(FEISHU_FIXTURE.encryptKey);
    expect(res.text).not.toContain(FEISHU_FIXTURE.verificationToken);
  });

  it("rejects unsigned url_verification with the wrong token", async () => {
    const res = await postEvents(
      await unsignedEncryptedBody(urlVerificationPlaintext("ajls384kdjxxxx", "wrong-verification-token"))
    );
    expect(res.status).toBe(401);
    expect(res.json.error).toBe("verification_token_mismatch");
    expect(res.json).not.toHaveProperty("challenge");
  });

  it("rejects unsigned malformed ciphertext", async () => {
    const res = await postEvents({
      body: JSON.stringify({ encrypt: "****not-base64****" }),
      headers: { "content-type": "application/json" },
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe("decrypt_failed");
  });

  it("rejects a business event with no signature", async () => {
    const res = await postEvents(
      await unsignedEncryptedBody(
        messagePlaintext({ messageId: `om_unsigned_${Date.now()}`, chatType: "p2p" })
      )
    );
    expect(res.status).toBe(401);
    expect(res.json.error).toBe("signature_invalid");
  });

  it("does not let a disguised url_verification consume message_id dedup", async () => {
    const messageId = `om_disguise_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const disguised = await postEvents(await unsignedEncryptedBody(disguisedUrlVerification(messageId)));
    expect(disguised.status).toBe(401);
    expect(disguised.json.error).toBe("signature_invalid");

    const real = await postEvents(
      await signedEncryptedBody({
        plaintext: messagePlaintext({ messageId, chatType: "p2p" }),
      })
    );
    expect(real.status).toBe(200);
    expect(real.json).toMatchObject({ ok: true, action: "dispatched", detail: "grok_dispatch_suppressed" });
  });

  it("dedups the same message_id inside workerd", async () => {
    const messageId = `om_dedup_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const plaintext = messagePlaintext({
      messageId,
      chatType: "group",
      mentionOpenIds: [FEISHU_FIXTURE.botOpenId],
    });
    const first = await postEvents(await signedEncryptedBody({ plaintext }));
    const second = await postEvents(await signedEncryptedBody({ plaintext }));
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ ok: true, action: "dispatched", detail: "grok_dispatch_suppressed" });
    expect(second.status).toBe(200);
    expect(second.json).toMatchObject({ ok: true, action: "duplicate" });
    expect(first.text).not.toContain("rcap_");
    expect(second.text).not.toContain(FEISHU_FIXTURE.encryptKey);
  });
});
