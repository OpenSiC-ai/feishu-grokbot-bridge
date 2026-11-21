/**
 * Feishu crypto ingress against workerd (wrangler unstable_dev + local D1).
 * Fixture secrets live only in wrangler.vitest-feishu-ingress.toml.
 */
import { unstable_dev } from "wrangler";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Unstable_DevWorker } from "wrangler";
import {
  FEISHU_FIXTURE,
  messagePlaintext,
  signedEncryptedBody,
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
      pilot_synthetic_ingress_enabled: boolean;
      feishu_crypto_ingress: { status: string; live_feishu_verified: boolean; blockers: string[] };
    };
    expect(json.ok).toBe(true);
    expect(json.masterDryRun).toBe(true);
    expect(json.grok_dispatch_live).toBe(false);
    expect(json.feishu_egress_live).toBe(false);
    expect(json.pilot_synthetic_ingress_enabled).toBe(false);
    expect(json.feishu_crypto_ingress.status).toBe("configured_unverified");
    expect(json.feishu_crypto_ingress.live_feishu_verified).toBe(false);
    expect(json.feishu_crypto_ingress.blockers).toEqual([]);
    const body = JSON.stringify(json);
    expect(body).not.toContain(FEISHU_FIXTURE.encryptKey);
    expect(body).not.toContain(FEISHU_FIXTURE.verificationToken);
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
