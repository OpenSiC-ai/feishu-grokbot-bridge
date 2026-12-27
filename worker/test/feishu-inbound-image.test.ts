import { describe, expect, it, vi } from "vitest";
import type { RelayConfig } from "../src/config";
import {
  extractInboundImageKeys,
  MAX_INBOUND_IMAGE_BYTES,
  mergeInboundImages,
  storedInboundImages,
} from "../src/feishu/inbound-images";
import { parseImMessageReceiveV1 } from "../src/feishu/message-parse";
import { readGetInboundImageArgs } from "../src/mcp/create-mcp-server";
import { readFileSync } from "node:fs";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { MemoryRelayStore } from "../src/store/memory-store";
import { FEISHU_FIXTURE } from "./feishu-fixtures";

const IMAGE_KEY = "img_v3_screenshot_demo";
const SECOND_KEY = "img_v3_second_photo";
const LONE_IMAGE_KEY = "img_v3_lone_photo";
const PARENT_KEY = "img_v3_quoted_photo";
const WEBHOOK = "https://grok.example/routine";
const PARENT = "om_parentimage000001";
const PNG_1X1 = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
  (char) => char.charCodeAt(0)
);

function liveConfig(): RelayConfig {
  return {
    masterDryRun: false,
    grokDispatchLive: true,
    feishuEgressLive: false,
    mcpHttpBearer: "test-mcp-bearer-secret-32chars",
    enablePilotSyntheticIngress: false,
    capabilityTtlMs: 60_000,
    dedupTtlMs: 86_400_000,
    liveUntilMs: null,
    bindings: [
      {
        bindingId: FEISHU_FIXTURE.bindingId,
        feishuAppId: FEISHU_FIXTURE.appId,
        feishuAppSecret: "vitest-app-secret-value",
        feishuDomain: "https://open.feishu.cn",
        botOpenId: FEISHU_FIXTURE.botOpenId,
        grokWebhookUrl: WEBHOOK,
        grokWebhookBearer: "whsec_vitest_only",
      },
    ],
  };
}

function receiveEvent(args: {
  messageId: string;
  chatType: "p2p" | "group";
  messageType: string;
  content: unknown;
  mentionOpenIds?: string[];
  parentId?: string;
}) {
  return {
    sender: {
      sender_id: { open_id: FEISHU_FIXTURE.userOpenId },
      sender_type: "user",
      tenant_key: "tenant_vitest",
      name: "来访者",
    },
    message: {
      message_id: args.messageId,
      parent_id: args.parentId,
      chat_id: args.chatType === "p2p" ? "oc_p2p_vitest" : "oc_group_vitest",
      chat_type: args.chatType,
      message_type: args.messageType,
      content: JSON.stringify(args.content),
      mentions: (args.mentionOpenIds ?? []).map((openId, index) => ({
        key: `@_user_${index + 1}`,
        id: { open_id: openId },
        name: "尤思崇",
        tenant_key: "tenant_vitest",
      })),
    },
  };
}

function pngResponse(bytes: Uint8Array = PNG_1X1, headers?: Record<string, string>): Response {
  return new Response(bytes, {
    status: 200,
    headers: { "content-type": "image/png", ...(headers ?? {}) },
  });
}

function dispatchFetch(options?: {
  image?: (url: string) => Response | Promise<Response>;
  parent?: unknown;
}) {
  const calls: Array<{ url: string; body: string }> = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = String(init?.body ?? "");
    calls.push({ url, body });
    if (url.includes("/tenant_access_token/internal")) {
      return Response.json({ code: 0, tenant_access_token: "t-vitest-token", expire: 7200 });
    }
    if (url.includes("container_id_type=")) {
      return Response.json({ code: 0, data: { has_more: false, items: [] } });
    }
    if (url.includes("/resources/") && url.includes("type=image")) {
      if (options?.image) return options.image(url);
      return pngResponse();
    }
    if (url.includes(`/open-apis/im/v1/messages/${PARENT}`)) {
      return Response.json({
        code: 0,
        data: {
          items: [
            options?.parent ?? {
              message_id: PARENT,
              msg_type: "image",
              body: { content: JSON.stringify({ image_key: PARENT_KEY }) },
              sender: { id: FEISHU_FIXTURE.userOpenId, sender_type: "user", name: "来访者" },
            },
          ],
        },
      });
    }
    if (url.includes("/reply") || url.includes("/open-apis/im/v1/messages/")) {
      return Response.json({ code: 0, data: { message_id: "om_reply" } });
    }
    if (url === WEBHOOK) return new Response("ok", { status: 200 });
    throw new Error(`unexpected url ${url}`);
  });
  return { fetchImpl, calls };
}

async function wake(event: unknown, fetchImpl: typeof fetch) {
  const parsed = parseImMessageReceiveV1(event, FEISHU_FIXTURE.botOpenId);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) throw new Error("parse failed");
  const store = new MemoryRelayStore();
  const orch = new RelayOrchestrator({
    config: liveConfig(),
    store,
    fetchImpl,
    now: () => 5_000,
  });
  const result = await orch.handleFeishuMessage(FEISHU_FIXTURE.appId, parsed.message);
  return { parsed, store, orch, result };
}

describe("inbound image extract", () => {
  it("reads a lone image key and hides it from parsed text", () => {
    expect(extractInboundImageKeys("image", JSON.stringify({ image_key: LONE_IMAGE_KEY }))).toEqual([LONE_IMAGE_KEY]);
    const parsed = parseImMessageReceiveV1(
      receiveEvent({
        messageId: "om_image_extract_001",
        chatType: "p2p",
        messageType: "image",
        content: { image_key: LONE_IMAGE_KEY },
      }),
      FEISHU_FIXTURE.botOpenId
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.message.text).toBe("[图片]");
    expect(parsed.message.inboundImageKeys).toEqual([LONE_IMAGE_KEY]);
    expect(parsed.message.text).not.toContain(LONE_IMAGE_KEY);
  });

  it("reads one and many post images, including content_v2 markdown", () => {
    const one = extractInboundImageKeys(
      "post",
      JSON.stringify({
        content: [[{ tag: "img", image_key: IMAGE_KEY }], [{ tag: "text", text: "看这个" }]],
      })
    );
    expect(one).toEqual([IMAGE_KEY]);
    const many = extractInboundImageKeys(
      "post",
      JSON.stringify({
        content: [
          [{ tag: "img", image_key: IMAGE_KEY }],
          [{ tag: "image", image_key: SECOND_KEY }],
        ],
      })
    );
    expect(many).toEqual([IMAGE_KEY, SECOND_KEY]);
    const md = extractInboundImageKeys(
      "post",
      JSON.stringify({
        content: [[{ tag: "text", text: "旧正文" }]],
        content_v2: [[{ tag: "md", text: `请看\n![img](${IMAGE_KEY})\n![img](${SECOND_KEY})` }]],
      })
    );
    expect(md).toEqual([IMAGE_KEY, SECOND_KEY]);
  });
});

describe("inbound image dispatch and fetch", () => {
  it("marks a p2p image wake with count and tool hint, without leaking the key", async () => {
    const { fetchImpl, calls } = dispatchFetch();
    const { result } = await wake(
      receiveEvent({
        messageId: "om_image_p2p_dispatch1",
        chatType: "p2p",
        messageType: "image",
        content: { image_key: LONE_IMAGE_KEY },
      }),
      fetchImpl
    );
    expect(result.action).toBe("dispatched");
    const envelope = JSON.parse(calls.find((call) => call.url === WEBHOOK)!.body) as {
      message: { text: string; image_count?: number; see_images?: string };
    };
    expect(envelope.message.text).toBe("[图片]");
    expect(envelope.message.image_count).toBe(1);
    expect(envelope.message.see_images).toContain("feishu_get_inbound_image");
    expect(envelope.message.see_images).toContain("image_index");
    expect(JSON.stringify(envelope)).not.toContain(LONE_IMAGE_KEY);
  });

  it("keeps a text wake compact and omits image fields", async () => {
    const { fetchImpl, calls } = dispatchFetch();
    const { result } = await wake(
      receiveEvent({
        messageId: "om_text_no_image_0001",
        chatType: "p2p",
        messageType: "text",
        content: { text: "只是一句话" },
      }),
      fetchImpl
    );
    expect(result.action).toBe("dispatched");
    const raw = calls.find((call) => call.url === WEBHOOK)!.body;
    expect(raw).not.toContain("image_count");
    expect(raw).not.toContain("see_images");
    expect(raw).not.toContain("feishu_get_inbound_image");
  });

  it("lets the bot see a group @ post image and then reply", async () => {
    const { fetchImpl, calls } = dispatchFetch();
    const { store, orch, result } = await wake(
      receiveEvent({
        messageId: "om_post_group_image01",
        chatType: "group",
        messageType: "post",
        content: {
          content: [[{ tag: "img", image_key: IMAGE_KEY }], [{ tag: "text", text: "请看截图" }]],
        },
        mentionOpenIds: [FEISHU_FIXTURE.botOpenId],
      }),
      fetchImpl
    );
    expect(result.action).toBe("dispatched");
    const envelope = JSON.parse(calls.find((call) => call.url === WEBHOOK)!.body) as {
      relay_capability: string;
      message: { image_count?: number; text: string };
    };
    expect(envelope.message.image_count).toBe(1);
    expect(envelope.message.text).toContain("[图片]");
    expect(JSON.stringify(envelope)).not.toContain(IMAGE_KEY);

    const seen = await orch.getInboundImage({ capabilityToken: envelope.relay_capability, imageIndex: 1 });
    expect(seen.ok).toBe(true);
    if (!seen.ok) return;
    expect(seen.mimeType).toBe("image/png");
    expect(seen.data.length).toBeGreaterThan(8);
    expect(JSON.stringify(seen)).not.toContain(IMAGE_KEY);
    expect(JSON.stringify(seen)).not.toContain("om_post_group_image01");
    const stillOpen = await store.getContext(envelope.relay_capability, 5_000);
    expect(stillOpen?.replyCompleted).toBeFalsy();

    const replied = await orch.completeFeishuReply({
      capabilityToken: envelope.relay_capability,
      text: "看到了",
    });
    expect(replied.ok).toBe(true);
  });

  it("returns both images from a multi-image post by 1-based index", async () => {
    const { fetchImpl } = dispatchFetch({
      image: (url) => {
        expect(url).toContain("/resources/");
        expect(url).toContain("type=image");
        expect(url.includes(IMAGE_KEY) || url.includes(SECOND_KEY)).toBe(true);
        return pngResponse();
      },
    });
    const { orch, result } = await wake(
      receiveEvent({
        messageId: "om_post_multi_image01",
        chatType: "p2p",
        messageType: "post",
        content: {
          content: [
            [{ tag: "img", image_key: IMAGE_KEY }],
            [{ tag: "img", image_key: SECOND_KEY }],
          ],
        },
      }),
      fetchImpl
    );
    expect(result.relayCapability).toBeTruthy();
    const first = await orch.getInboundImage({ capabilityToken: result.relayCapability!, imageIndex: 1 });
    const second = await orch.getInboundImage({ capabilityToken: result.relayCapability!, imageIndex: 2 });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    const missing = await orch.getInboundImage({ capabilityToken: result.relayCapability!, imageIndex: 3 });
    expect(missing).toEqual({ ok: false, error: "image_index_out_of_range" });
  });

  it("includes a quoted parent image after the current message images", async () => {
    const { fetchImpl, calls } = dispatchFetch();
    const { orch, result } = await wake(
      receiveEvent({
        messageId: "om_quote_image_000001",
        chatType: "p2p",
        messageType: "text",
        content: { text: "这张图什么意思" },
        parentId: PARENT,
      }),
      fetchImpl
    );
    expect(result.action).toBe("dispatched");
    const envelope = JSON.parse(calls.find((call) => call.url === WEBHOOK)!.body) as {
      relay_capability: string;
      message: { image_count?: number; see_images?: string; replied_to?: { text: string } };
    };
    expect(envelope.message.image_count).toBe(1);
    expect(envelope.message.see_images).toContain("被回复消息里的图片");
    expect(envelope.message.replied_to?.text).toBe("[图片]");
    expect(JSON.stringify(envelope)).not.toContain(PARENT_KEY);
    expect(JSON.stringify(envelope)).not.toContain(PARENT);
    const seen = await orch.getInboundImage({ capabilityToken: envelope.relay_capability, imageIndex: 1 });
    expect(seen).toMatchObject({ ok: true, source: "replied" });
    if (!seen.ok) return;
    expect(seen.source).toBe("replied");
    const resourceCall = calls.find((call) => call.url.includes("/resources/"));
    expect(resourceCall?.url).toContain(PARENT);
    expect(resourceCall?.url).toContain(PARENT_KEY);
  });

  it("rejects bad capability, index, oversized bytes, permission errors, and raw ids", async () => {
    const { fetchImpl } = dispatchFetch();
    const { orch, result } = await wake(
      receiveEvent({
        messageId: "om_image_errors_00001",
        chatType: "p2p",
        messageType: "image",
        content: { image_key: LONE_IMAGE_KEY },
      }),
      fetchImpl
    );
    expect(await orch.getInboundImage({ capabilityToken: "missing", imageIndex: 1 })).toEqual({
      ok: false,
      error: "invalid_or_expired_capability",
    });
    expect(await orch.getInboundImage({ capabilityToken: result.relayCapability!, imageIndex: 0 })).toEqual({
      ok: false,
      error: "invalid_image_index",
    });
    expect(readGetInboundImageArgs({ relay_capability: result.relayCapability!, image_index: 1, image_key: LONE_IMAGE_KEY })).toEqual({
      ok: false,
      error: "unexpected_recipient_field",
    });
    expect(readGetInboundImageArgs({ relay_capability: result.relayCapability!, image_index: 1, message_id: "om_x" })).toEqual({
      ok: false,
      error: "unexpected_recipient_field",
    });

    const huge = dispatchFetch({
      image: () => pngResponse(PNG_1X1, { "content-length": String(MAX_INBOUND_IMAGE_BYTES + 1) }),
    });
    const oversized = await wake(
      receiveEvent({
        messageId: "om_image_huge_0000001",
        chatType: "p2p",
        messageType: "image",
        content: { image_key: LONE_IMAGE_KEY },
      }),
      huge.fetchImpl
    );
    expect(await oversized.orch.getInboundImage({ capabilityToken: oversized.result.relayCapability!, imageIndex: 1 })).toEqual({
      ok: false,
      error: "feishu_inbound_image_too_large",
    });

    const denied = dispatchFetch({
      image: () => Response.json({ code: 99991672, msg: "permission denied" }, { status: 400 }),
    });
    const blocked = await wake(
      receiveEvent({
        messageId: "om_image_perm_0000001",
        chatType: "p2p",
        messageType: "image",
        content: { image_key: LONE_IMAGE_KEY },
      }),
      denied.fetchImpl
    );
    expect(await blocked.orch.getInboundImage({ capabilityToken: blocked.result.relayCapability!, imageIndex: 1 })).toEqual({
      ok: false,
      error: "feishu_inbound_image_permission",
    });
  });

  it("returns an MCP image block and still allows feishu_send_reply", async () => {
    const { fetchImpl } = dispatchFetch();
    const { orch, result } = await wake(
      receiveEvent({
        messageId: "om_image_mcp_loop_001",
        chatType: "p2p",
        messageType: "image",
        content: { image_key: LONE_IMAGE_KEY },
      }),
      fetchImpl
    );
    const tool = readFileSync(new URL("../src/mcp/create-mcp-server.ts", import.meta.url), "utf8");
    expect(tool).toContain('server.registerTool(\n    "feishu_get_inbound_image"');
    expect(tool).toContain('{ type: "image", data: result.data, mimeType: result.mimeType }');
    expect(tool).toContain("不消费、不失效 relay_capability");

    const seen = await orch.getInboundImage({ capabilityToken: result.relayCapability!, imageIndex: 1 });
    expect(seen.ok).toBe(true);
    if (!seen.ok) return;
    const reply = await orch.completeFeishuReply({ capabilityToken: result.relayCapability!, text: "图里是一只猫" });
    expect(reply.ok).toBe(true);
    const again = await orch.getInboundImage({ capabilityToken: result.relayCapability!, imageIndex: 1 });
    expect(again.ok).toBe(true);
  });
});

describe("inbound image merge cap", () => {
  it("keeps current images first and caps the wake", () => {
    const current = storedInboundImages("om_currentmessage01", [IMAGE_KEY, SECOND_KEY], "inbound");
    const replied = storedInboundImages(PARENT, [PARENT_KEY], "replied");
    expect(mergeInboundImages(current, replied).map((item) => item.source)).toEqual(["inbound", "inbound", "replied"]);
  });
});
