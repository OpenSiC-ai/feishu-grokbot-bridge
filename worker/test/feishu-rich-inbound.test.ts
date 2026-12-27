import { describe, expect, it, vi } from "vitest";
import type { RelayConfig } from "../src/config";
import { handleFeishuEventsRequest } from "../src/feishu/ingress";
import { parseImMessageReceiveV1 } from "../src/feishu/message-parse";
import { RelayOrchestrator } from "../src/relay/orchestrator";
import { MemoryRelayStore } from "../src/store/memory-store";
import { FEISHU_FIXTURE, messagePlaintext, signedEncryptedBody } from "./feishu-fixtures";

const IMAGE_KEY = "img_v3_screenshot_demo";
const LONE_IMAGE_KEY = "img_v3_lone_photo";
const WEBHOOK = "https://grok.example/routine";
const SENTENCE = "你看看这个，这是客户发来的";

/**
 * 官方「接收消息内容」里，图片和文字在同一条时 message_type 是 post。
 * content 是段落数组；@ 的 user_id 是 @_user_N，姓名在 mentions。
 */
function imageAndTextPost(userName = "") {
  return {
    title: "",
    content: [
      [{ tag: "img", image_key: IMAGE_KEY, width: 828, height: 1792 }],
      [
        { tag: "at", user_id: "@_user_1", user_name: userName, style: [] },
        { tag: "text", text: ` ${SENTENCE}`, style: [] },
      ],
    ],
  };
}

function receiveEvent(args: {
  messageId: string;
  chatType: "p2p" | "group";
  messageType: string;
  content: unknown;
  mentionOpenIds?: string[];
  mentionName?: string;
  senderName?: string;
}) {
  return {
    sender: {
      sender_id: { open_id: FEISHU_FIXTURE.userOpenId },
      sender_type: "user",
      tenant_key: "tenant_vitest",
      name: args.senderName ?? "来访者",
    },
    message: {
      message_id: args.messageId,
      chat_id: args.chatType === "p2p" ? "oc_p2p_vitest" : "oc_group_vitest",
      chat_type: args.chatType,
      message_type: args.messageType,
      content: JSON.stringify(args.content),
      mentions: (args.mentionOpenIds ?? []).map((openId, index) => ({
        key: `@_user_${index + 1}`,
        id: { open_id: openId },
        name: args.mentionName ?? "尤思崇",
        tenant_key: "tenant_vitest",
      })),
    },
  };
}

function mentionedPost(messageId: string, chatType: "p2p" | "group" = "group") {
  return receiveEvent({
    messageId,
    chatType,
    messageType: "post",
    content: imageAndTextPost(""),
    mentionOpenIds: chatType === "group" ? [FEISHU_FIXTURE.botOpenId] : [],
    mentionName: "尤思崇",
  });
}

function assertRichText(text: string) {
  expect(text).toBe(`[图片] @尤思崇 ${SENTENCE}`);
  expect(text).not.toContain(IMAGE_KEY);
  expect(text).not.toContain("@_user_");
  expect(text).not.toContain(FEISHU_FIXTURE.botOpenId);
  expect(text).not.toContain(FEISHU_FIXTURE.userOpenId);
}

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

function dispatchFetch() {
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
    if (url === WEBHOOK) return new Response("ok", { status: 200 });
    throw new Error(`unexpected url ${url}`);
  });
  return { fetchImpl, calls };
}

async function dispatch(event: unknown) {
  const parsed = parseImMessageReceiveV1(event, FEISHU_FIXTURE.botOpenId);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) throw new Error("parse failed");
  const { fetchImpl, calls } = dispatchFetch();
  const store = new MemoryRelayStore();
  const result = await new RelayOrchestrator({
    config: liveConfig(),
    store,
    fetchImpl,
    now: () => 5_000,
  }).handleFeishuMessage(FEISHU_FIXTURE.appId, parsed.message);
  const webhook = calls.find((call) => call.url === WEBHOOK);
  expect(webhook).toBeTruthy();
  const envelope = JSON.parse(webhook!.body) as {
    event: string;
    message: { text: string; image_count?: number; see_images?: string };
    feishu: { message_id: string; mentioned_bot: boolean; chat_kind: string };
  };
  return { parsed, result, envelope, store };
}

function dryConfig(): RelayConfig {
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

function envelopePlaintext(messageId: string, event: ReturnType<typeof receiveEvent>) {
  return {
    schema: "2.0",
    header: {
      event_id: `evt_${messageId}`,
      event_type: "im.message.receive_v1",
      create_time: "1710000000000",
      token: FEISHU_FIXTURE.verificationToken,
      app_id: FEISHU_FIXTURE.appId,
      tenant_key: "tenant_vitest",
    },
    event,
  };
}

async function postIngress(plaintext: unknown, store = new MemoryRelayStore()) {
  const signed = await signedEncryptedBody({ plaintext });
  let calls = 0;
  const response = await handleFeishuEventsRequest({
    request: new Request(`https://relay.test/feishu/${FEISHU_FIXTURE.bindingId}/events`, {
      method: "POST",
      headers: signed.headers,
      body: signed.body,
    }),
    bindingIdFromPath: FEISHU_FIXTURE.bindingId,
    config: dryConfig(),
    createOrchestrator: () => {
      calls += 1;
      return new RelayOrchestrator({ config: dryConfig(), store });
    },
  });
  return { status: response.status, json: (await response.json()) as Record<string, unknown>, calls, store };
}

describe("feishu post and image inbound", () => {
  it("accepts a group @ post that mixes an image and text, and dispatches the words", async () => {
    const event = mentionedPost("om_post_mention_0001");
    const { parsed, result, envelope, store } = await dispatch(event);
    if (!parsed.ok) throw new Error("parse failed");
    assertRichText(parsed.message.text);
    expect(parsed.message.chatKind).toBe("group");
    expect(parsed.message.mentionedBot).toBe(true);
    expect(result.action).toBe("dispatched");
    expect(envelope.event).toBe("feishu.message");
    expect(envelope.feishu.message_id).toBe("om_post_mention_0001");
    expect(envelope.feishu.mentioned_bot).toBe(true);
    expect(envelope.feishu.chat_kind).toBe("group");
    expect(envelope.message.text).toBe(parsed.message.text);
    expect(envelope.message.image_count).toBe(1);
    expect(envelope.message.see_images).toContain("feishu_get_inbound_image");
    expect(JSON.stringify(envelope.message)).not.toContain(IMAGE_KEY);
    const turns = await store.getTurns(
      FEISHU_FIXTURE.bindingId,
      "oc_group_vitest",
      FEISHU_FIXTURE.userOpenId,
      undefined
    );
    expect(turns).toEqual([`user:${parsed.message.text}`]);
  });

  it("skips a group post that does not @ this bot", () => {
    const event = receiveEvent({
      messageId: "om_post_no_mention_1",
      chatType: "group",
      messageType: "post",
      content: imageAndTextPost("尤思崇"),
      mentionOpenIds: [FEISHU_FIXTURE.otherOpenId],
      mentionName: "别人",
    });
    expect(parseImMessageReceiveV1(event, FEISHU_FIXTURE.botOpenId)).toEqual({
      ok: false,
      reason: "group_not_mentioned",
    });
  });

  it("keeps a plain text mention on the original text field", async () => {
    const text = "@_user_1 你好";
    const event = receiveEvent({
      messageId: "om_text_mention_0001",
      chatType: "group",
      messageType: "text",
      content: { text },
      mentionOpenIds: [FEISHU_FIXTURE.botOpenId],
    });
    const { parsed, result, envelope } = await dispatch(event);
    if (!parsed.ok) throw new Error("parse failed");
    expect(parsed.message.text).toBe(text);
    expect(parsed.message.text).not.toContain("[图片]");
    expect(result.action).toBe("dispatched");
    expect(envelope.message.text).toBe(text);
  });

  it("accepts the same post in a direct chat without a mention", () => {
    const parsed = parseImMessageReceiveV1(
      receiveEvent({
        messageId: "om_post_p2p_0000001",
        chatType: "p2p",
        messageType: "post",
        content: imageAndTextPost("尤思崇"),
      }),
      FEISHU_FIXTURE.botOpenId
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.message.chatKind).toBe("p2p");
    expect(parsed.message.mentionedBot).toBe(false);
    assertRichText(parsed.message.text);
  });

  it("fills an empty at name from mentions before extracting", () => {
    const parsed = parseImMessageReceiveV1(mentionedPost("om_post_blank_name01"), FEISHU_FIXTURE.botOpenId);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.message.text).toContain("@尤思崇");
    expect(parsed.message.text).not.toContain("@_user_1");
  });

  it("still wakes when the at tag has no display name", () => {
    const event = receiveEvent({
      messageId: "om_post_noname_00001",
      chatType: "group",
      messageType: "post",
      content: imageAndTextPost(""),
      mentionOpenIds: [FEISHU_FIXTURE.botOpenId],
      mentionName: "",
    });
    const parsed = parseImMessageReceiveV1(event, FEISHU_FIXTURE.botOpenId);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.message.text).toContain(SENTENCE);
    expect(parsed.message.text).toContain("[图片]");
    expect(parsed.message.text).not.toContain("@_user_1");
    expect(parsed.message.text).not.toContain(IMAGE_KEY);
  });

  it("prefers content_v2 prose and still hides the image key", () => {
    const key = "img_v2_should_not_leak";
    const event = receiveEvent({
      messageId: "om_post_md_image_001",
      chatType: "group",
      messageType: "post",
      content: {
        title: "标题",
        content: [[{ tag: "text", text: "被转换掉的旧正文" }]],
        content_v2: [[{ tag: "md", text: `请看这句原话\n![img](${key})` }]],
      },
      mentionOpenIds: [FEISHU_FIXTURE.botOpenId],
    });
    const parsed = parseImMessageReceiveV1(event, FEISHU_FIXTURE.botOpenId);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.message.text).toContain("标题");
    expect(parsed.message.text).toContain("请看这句原话");
    expect(parsed.message.text).toContain("[图片]");
    expect(parsed.message.text).not.toContain("被转换掉的旧正文");
    expect(parsed.message.text).not.toContain(key);
  });

  it("dispatches a group @ image as a picture placeholder and omits the image key", async () => {
    const event = receiveEvent({
      messageId: "om_image_dispatch_01",
      chatType: "group",
      messageType: "image",
      content: { image_key: LONE_IMAGE_KEY },
      mentionOpenIds: [FEISHU_FIXTURE.botOpenId],
    });
    const { result, envelope } = await dispatch(event);
    expect(result.action).toBe("dispatched");
    expect(envelope.feishu.mentioned_bot).toBe(true);
    expect(envelope.message.text).toBe("[图片]");
    expect(envelope.message.image_count).toBe(1);
    expect(envelope.message.see_images).toContain("feishu_get_inbound_image");
    expect(JSON.stringify(envelope)).not.toContain(LONE_IMAGE_KEY);
  });

  it("accepts a lone image that @ the bot, and a direct-chat image", () => {
    const group = parseImMessageReceiveV1(
      receiveEvent({
        messageId: "om_image_mention_001",
        chatType: "group",
        messageType: "image",
        content: { image_key: LONE_IMAGE_KEY },
        mentionOpenIds: [FEISHU_FIXTURE.botOpenId],
      }),
      FEISHU_FIXTURE.botOpenId
    );
    expect(group.ok).toBe(true);
    if (!group.ok) return;
    expect(group.message.text).toBe("[图片]");
    expect(group.message.text).not.toContain(LONE_IMAGE_KEY);

    const direct = parseImMessageReceiveV1(
      receiveEvent({
        messageId: "om_image_p2p_000001",
        chatType: "p2p",
        messageType: "image",
        content: { image_key: LONE_IMAGE_KEY },
      }),
      FEISHU_FIXTURE.botOpenId
    );
    expect(direct.ok).toBe(true);
    if (!direct.ok) return;
    expect(direct.message.chatKind).toBe("p2p");
    expect(direct.message.text).toBe("[图片]");

    const quiet = parseImMessageReceiveV1(
      receiveEvent({
        messageId: "om_image_no_mention1",
        chatType: "group",
        messageType: "image",
        content: { image_key: LONE_IMAGE_KEY },
      }),
      FEISHU_FIXTURE.botOpenId
    );
    expect(quiet).toEqual({ ok: false, reason: "group_not_mentioned" });
  });

  it("still rejects mentioned file, sticker, and audio messages", () => {
    for (const [messageType, content] of [
      ["file", { file_key: "file_v3_doc", file_name: "说明.txt" }],
      ["sticker", { file_key: "file_v3_sticker" }],
      ["audio", { file_key: "file_v3_audio" }],
    ] as const) {
      const parsed = parseImMessageReceiveV1(
        receiveEvent({
          messageId: `om_skip_${messageType}_0001`,
          chatType: "group",
          messageType,
          content,
          mentionOpenIds: [FEISHU_FIXTURE.botOpenId],
        }),
        FEISHU_FIXTURE.botOpenId
      );
      expect(parsed).toEqual({ ok: false, reason: "unsupported_message_type" });
    }
  });

  it("dispatches an encrypted group @ post and skips the same post without an @", async () => {
    const mentioned = await postIngress(envelopePlaintext("om_ingress_post_0001", mentionedPost("om_ingress_post_0001")));
    expect(mentioned.status).toBe(200);
    expect(mentioned.calls).toBe(1);
    expect(mentioned.json).toMatchObject({ ok: true, action: "dispatched", detail: "grok_dispatch_suppressed" });
    const turns = await mentioned.store.getTurns(
      FEISHU_FIXTURE.bindingId,
      "oc_group_vitest",
      FEISHU_FIXTURE.userOpenId,
      undefined
    );
    expect(turns).toHaveLength(1);
    expect(turns[0]).toContain(SENTENCE);
    expect(turns[0]).toContain("[图片]");
    expect(turns[0]).not.toContain(IMAGE_KEY);

    const quiet = await postIngress(
      envelopePlaintext(
        "om_ingress_post_skip1",
        receiveEvent({
          messageId: "om_ingress_post_skip1",
          chatType: "group",
          messageType: "post",
          content: imageAndTextPost("尤思崇"),
          mentionOpenIds: [FEISHU_FIXTURE.otherOpenId],
          mentionName: "别人",
        })
      )
    );
    expect(quiet.status).toBe(200);
    expect(quiet.calls).toBe(0);
    expect(quiet.json).toMatchObject({ ok: true, action: "skipped", detail: "group_not_mentioned" });
  });

  it("still dispatches an encrypted plain-text mention unchanged", async () => {
    const text = "@_user_1 hello from fixture";
    const posted = await postIngress(
      messagePlaintext({
        messageId: "om_ingress_text_0001",
        chatType: "group",
        mentionOpenIds: [FEISHU_FIXTURE.botOpenId],
        text,
      })
    );
    expect(posted.json).toMatchObject({ ok: true, action: "dispatched", detail: "grok_dispatch_suppressed" });
    const turns = await posted.store.getTurns(
      FEISHU_FIXTURE.bindingId,
      "oc_group_vitest",
      FEISHU_FIXTURE.userOpenId,
      undefined
    );
    expect(turns).toEqual([`user:${text}`]);
  });
});
