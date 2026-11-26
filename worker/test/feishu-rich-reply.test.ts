import { describe, expect, it, vi } from "vitest";
import type { RelayConfig } from "../src/config";
import { planOutboundReply } from "../src/feishu/outbound-content";
import { sendFeishuComposedReply } from "../src/feishu/reply";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { MemoryRelayStore } from "../src/store/memory-store";
import type { RelayContext } from "../src/types";

const APP = "cli_vitestnotarealapp";
const SECRET = "vitest-app-secret-value";
const TOKEN = "t-vitest-token";
const IMAGE_URL = "https://images.example/pic.png";
const IMAGE_KEY = "img_v3_abcdefghijklmnopqrst";
const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44,
  0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x00, 0x03, 0x00, 0x01, 0x00, 0x05, 0xfe, 0xd4, 0xef, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function binding() {
  return {
    bindingId: "pilot-jiang-sicheng",
    feishuAppId: APP,
    feishuAppSecret: SECRET,
    feishuDomain: "https://open.feishu.cn",
  };
}

function ctx(): RelayContext {
  return {
    capabilityToken: "rcap_richreply0001",
    bindingId: "pilot-jiang-sicheng",
    feishuAppId: APP,
    chatId: "oc_chat",
    chatKind: "p2p",
    messageId: "om_inboundmessage01",
    senderOpenId: "ou_sender",
    userText: "hi",
    createdAtMs: 1_000,
    expiresAtMs: 90_000,
    mentionedBot: false,
  };
}

function config(): RelayConfig {
  return {
    masterDryRun: false,
    grokDispatchLive: true,
    feishuEgressLive: true,
    mcpHttpBearer: "test-mcp-bearer-secret-32chars",
    enablePilotSyntheticIngress: false,
    capabilityTtlMs: 60_000,
    dedupTtlMs: 86_400_000,
    liveUntilMs: 4_102_444_800_000,
    bindings: [{ ...binding(), grokWebhookUrl: "https://grok.example/routine", grokWebhookBearer: "whsec_vitest_only" }],
  };
}

describe("outbound markdown and images", () => {
  it("keeps a plain sentence as a text message", () => {
    expect(planOutboundReply("正式答案", undefined, "auto").plan).toEqual({ kind: "text", text: "正式答案" });
  });

  it("sends markdown as a post md tag and leaves plain text alone", async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: String(init?.body ?? "") });
      if (url.includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: TOKEN });
      return Response.json({ code: 0, data: { message_id: "om_answermessage1" } });
    });
    const markdown = await sendFeishuComposedReply(binding(), ctx(), { text: "## 标题\n\n**加粗**" }, {
      egressLive: true,
      liveUntilMs: 4_102_444_800_000,
      fetchImpl,
    });
    expect(markdown.ok).toBe(true);
    const reply = calls.find((call) => call.url.includes("/reply"));
    const parsed = JSON.parse(reply!.body) as { msg_type: string; content: string };
    expect(parsed.msg_type).toBe("post");
    const content = JSON.parse(parsed.content) as { zh_cn: { content: Array<Array<{ tag: string; text: string }>> } };
    expect(content.zh_cn.content[0]?.[0]).toEqual({ tag: "md", text: "## 标题\n\n**加粗**" });
    expect(calls.some((call) => call.url.includes("/images"))).toBe(false);

    calls.length = 0;
    const plain = await sendFeishuComposedReply(binding(), ctx(), { text: "正式答案" }, {
      egressLive: true,
      liveUntilMs: 4_102_444_800_000,
      fetchImpl,
    });
    expect(plain.ok).toBe(true);
    expect(JSON.parse(calls.find((call) => call.url.includes("/reply"))!.body).msg_type).toBe("text");
  });

  it("uploads an https image and puts the image_key inside markdown", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: init?.body });
      if (url === IMAGE_URL) return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
      if (url.includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: TOKEN });
      if (url.includes("/images")) {
        expect(init?.body).toBeInstanceOf(FormData);
        const form = init?.body as FormData;
        expect(form.get("image_type")).toBe("message");
        expect(form.get("image")).toBeInstanceOf(Blob);
        return Response.json({ code: 0, data: { image_key: IMAGE_KEY } });
      }
      return Response.json({ code: 0, data: { message_id: "om_answermessage1" } });
    });
    const sent = await sendFeishuComposedReply(
      binding(),
      ctx(),
      { text: `看这张图\n\n![示意图](${IMAGE_URL})` },
      { egressLive: true, liveUntilMs: 4_102_444_800_000, fetchImpl }
    );
    expect(sent.ok).toBe(true);
    expect(sent.storedText).toBe(`看这张图\n\n![示意图](${IMAGE_KEY})`);
    expect(sent.storedText).not.toContain(IMAGE_URL);
    const reply = calls.find((call) => String(call.url).includes("/reply"));
    const content = JSON.parse(JSON.parse(String(reply?.body)).content) as {
      zh_cn: { content: Array<Array<{ tag: string; text: string }>> };
    };
    expect(content.zh_cn.content[0]?.[0]?.text).toContain(IMAGE_KEY);
    expect(JSON.stringify(content)).not.toContain(IMAGE_URL);
  });

  it("rejects a private or non-https image without uploading or replying", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("should not fetch");
    });
    for (const target of ["https://127.0.0.1/a.png", "https://10.1.2.3/a.png", "http://images.example/a.png", "https://localhost/a.png"]) {
      const sent = await sendFeishuComposedReply(binding(), ctx(), { text: `![图](${target})` }, {
        egressLive: true,
        liveUntilMs: 4_102_444_800_000,
        fetchImpl,
      });
      expect(sent).toMatchObject({ ok: false, error: "feishu_image_rejected" });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uses a provided image_key without downloading", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: TOKEN });
      if (url.includes("/images") || url === IMAGE_URL) throw new Error("download");
      return Response.json({ code: 0, data: { message_id: "om_answermessage1" }, body: String(init?.body ?? "") });
    });
    const sent = await sendFeishuComposedReply(
      binding(),
      ctx(),
      { text: "说明", images: [{ image_key: IMAGE_KEY, alt: "封面" }] },
      { egressLive: true, liveUntilMs: 4_102_444_800_000, fetchImpl }
    );
    expect(sent.storedText).toContain(`![封面](${IMAGE_KEY})`);
    expect(fetchImpl.mock.calls.every((call) => !String(call[0]).includes("/images"))).toBe(true);
  });

  it("does not send the reply when image upload is denied", async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      if (url === IMAGE_URL) return new Response(PNG, { status: 200 });
      if (url.includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: TOKEN });
      if (url.includes("/images")) return Response.json({ code: 99991663, msg: "no permission" });
      throw new Error(`unexpected ${url} ${String(init?.method)}`);
    });
    const sent = await sendFeishuComposedReply(binding(), ctx(), { text: `![图](${IMAGE_URL})` }, {
      egressLive: true,
      liveUntilMs: 4_102_444_800_000,
      fetchImpl,
    });
    expect(sent).toMatchObject({ ok: false, error: "feishu_image_permission" });
    expect(calls.some((url) => url.includes("/reply"))).toBe(false);
    expect(JSON.stringify(calls)).not.toContain(TOKEN);
  });

  it("makes no image or reply fetch in dry-run", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("fetch");
    });
    const store = new MemoryRelayStore();
    const orch = new RelayOrchestrator({
      config: { ...config(), masterDryRun: true, feishuEgressLive: false },
      store,
      fetchImpl,
      now: () => 5_000,
    });
    await store.putContext(ctx());
    const result = await orch.completeFeishuReply({
      capabilityToken: ctx().capabilityToken,
      text: `## 标题\n\n![图](${IMAGE_URL})`,
    });
    expect(result).toMatchObject({ ok: true, dryRun: true });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
