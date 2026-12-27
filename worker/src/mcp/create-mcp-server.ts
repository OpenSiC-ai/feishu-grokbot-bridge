import { fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import type { RelayConfig } from "../config";
import { resolveDirectSendCaller } from "../http/auth";
import type { RelayOrchestrator } from "../relay/orchestrator";
import { forbiddenDirectCallerFields, forbiddenRecipientFields } from "../relay/direct-target";
import { registerFeishuTaskTools } from "./task-tools";

const FEISHU_SEND_REPLY_INPUT = {
  type: "object" as const,
  properties: {
    relay_capability: {
      type: "string",
      description: "这次飞书入站 JSON 开头的 relay_capability，原样传入。",
    },
    text: {
      type: "string",
      description:
        "回复正文。普通句子按纯文本发送。含 Markdown 时改为飞书富文本 md 渲染。图片写成 ![说明](https://公网地址)。可以是空字符串，但那时必须带 images。不要写入绑定验证码。验证码只写给 Grok Bot 用户看。",
    },
    format: {
      type: "string",
      enum: ["auto", "text", "markdown"],
      description: "不传是 auto。text 强制纯文本（没有图片时）。markdown 强制富文本。",
    },
    images: {
      type: "array",
      maxItems: 4,
      description: "可选图片。每项用 https URL 或已经上传的 image_key。不要传本地路径。",
      items: {
        type: "object",
        properties: {
          url: { type: "string" },
          image_key: { type: "string" },
          alt: { type: "string" },
        },
      },
    },
    idempotency_key: {
      type: "string",
      description: "忽略。出站去重只看 capability。",
    },
  },
  required: ["relay_capability", "text"],
};

const FEISHU_GET_INBOUND_IMAGE_INPUT = {
  type: "object" as const,
  additionalProperties: false,
  properties: {
    relay_capability: {
      type: "string",
      description: "这次飞书入站 JSON 开头的 relay_capability，原样传入。",
    },
    image_index: {
      type: "integer",
      minimum: 1,
      description: "本条入站可看图片的序号，从 1 开始。数量见派发 JSON 的 message.image_count。不要传 message_id 或 image_key。",
    },
  },
  required: ["relay_capability", "image_index"],
};

const GET_INBOUND_IMAGE_FORBIDDEN_KEYS = [
  "message_id",
  "image_key",
  "file_key",
  "img_key",
  "chat_id",
  "open_id",
  "bot_id",
  "union_id",
  "user_id",
  "receive_id",
] as const;

const FEISHU_SKIP_REPLY_INPUT = {
  type: "object" as const,
  additionalProperties: false,
  properties: {
    relay_capability: {
      type: "string",
      description: "这次飞书入站 JSON 开头的 relay_capability，原样传入。",
    },
  },
  required: ["relay_capability"],
};

const FEISHU_SEND_DIRECT_INPUT = {
  type: "object" as const,
  additionalProperties: false,
  properties: {
    text: {
      type: "string",
      description:
        "要主动发出的正文。普通句子按纯文本发送。含 Markdown 时改为飞书富文本 md 渲染。图片写成 ![说明](https://公网地址)。可以是空字符串，但那时必须带 images。不要写入绑定验证码。验证码只写给 Grok Bot 用户看。",
    },
    idempotency_key: {
      type: "string",
      description: "必填。用于去重。同一 key 不会发出第二条。不要把接收人 ID 写在这里。",
    },
    format: {
      type: "string",
      enum: ["auto", "text", "markdown"],
      description: "不传是 auto。text 强制纯文本（没有图片时）。markdown 强制富文本。",
    },
    images: {
      type: "array",
      maxItems: 4,
      description: "可选图片。每项用 https URL 或已经上传的 image_key。不要传本地路径。",
      items: {
        type: "object",
        properties: {
          url: { type: "string" },
          image_key: { type: "string" },
          alt: { type: "string" },
        },
      },
    },
    target: {
      type: "string",
      description:
        "可选。只能填显示名或白名单别名，例如一个人的名字或一个群名。不要填 chat_id、open_id、bot_id、message_id、union_id、user_id 或 binding_id。省略时，仅当调用方这条绑定只有一个可发目标才会发送。",
    },
    mcp_bearer: {
      type: "string",
      description:
        "调用方自己的 MCP Bearer。只填自己的钥匙，不要复述，不要填别人的，不要加 Bearer 前缀。省略时沿用请求头里已通过鉴权的钥匙。填了但无效则这次失败，不会改用请求头里的钥匙。",
    },
  },
  required: ["text", "idempotency_key"],
};

const FEISHU_LIST_CHATS_INPUT = {
  type: "object" as const,
  additionalProperties: false,
  properties: {
    mcp_bearer: {
      type: "string",
      description:
        "本绑定自己的 MCP Bearer。只填自己的钥匙，不要复述，不要填别人的，不要加 Bearer 前缀。省略时沿用请求头里已通过鉴权的钥匙。填了但无效则这次失败，不会改用请求头里的钥匙。",
    },
  },
};

const FEISHU_OWNER_CODE_INPUT = {
  type: "object" as const,
  additionalProperties: false,
  properties: {
    mcp_bearer: {
      type: "string",
      description:
        "本绑定自己的 MCP Bearer。只填自己的钥匙，不要复述，不要填别人的，不要加 Bearer 前缀。省略时沿用请求头里已通过鉴权的钥匙。填了但无效则这次失败，不会改用请求头里的钥匙。",
    },
    replace_owner: {
      type: "boolean",
      description:
        "只有用户在这次 Grok Bot 对话里明确说要更换所有者时才传 true。不传或 false 时，已经有所有者就不会发新码。用户没有明确要求更换时不要传 true。",
    },
  },
};

const OWNER_CODE_FORBIDDEN_KEYS = [
  "code",
  "owner_open_id",
  "open_id",
  "user_id",
  "union_id",
  "chat_id",
  "binding_id",
  "binding",
  "bot_id",
  "grok_bot_id",
  "feishu_app_id",
  "message_id",
  "receive_id",
] as const;

type ReplyImageArg = { url?: string; image_key?: string; alt?: string };

export async function handleOwnerCodeCall(
  orchestrator: RelayOrchestrator,
  callerBindingId: string,
  config: RelayConfig,
  raw: Record<string, unknown> | undefined
): Promise<
  | { ok: false; error: "unexpected_field" | "invalid_mcp_bearer" | "binding_not_found" | "owner_store_unavailable" }
  | { ok: true; owner_bound: true; code_issued: false }
  | {
      ok: true;
      code: string;
      still_valid: boolean;
      expires_in_sec: number;
      owner_bound: boolean;
      instruction: string;
    }
> {
  if (raw && OWNER_CODE_FORBIDDEN_KEYS.some((key) => Object.prototype.hasOwnProperty.call(raw, key))) {
    return { ok: false, error: "unexpected_field" };
  }
  if (raw && Object.prototype.hasOwnProperty.call(raw, "replace_owner") && typeof raw.replace_owner !== "boolean") {
    return { ok: false, error: "unexpected_field" };
  }
  const bodyBearer =
    raw && Object.prototype.hasOwnProperty.call(raw, "mcp_bearer") ? raw.mcp_bearer : undefined;
  const identity = resolveDirectSendCaller({
    headerBindingId: callerBindingId,
    bodyBearer,
    config,
  });
  if (!identity.ok) return { ok: false, error: identity.error };
  return orchestrator.issueOwnerCode({
    bindingId: identity.bindingId,
    replaceOwner: raw?.replace_owner === true,
  });
}

export async function handleListChatsCall(
  orchestrator: RelayOrchestrator,
  callerBindingId: string,
  config: RelayConfig,
  raw: Record<string, unknown> | undefined
): Promise<
  | { ok: false; error: "unexpected_recipient_field" | "unexpected_field" | "invalid_mcp_bearer" | "binding_not_found" }
  | { ok: false; error: "feishu_chat_list_permission" | "feishu_chat_list_too_large" | "feishu_token_failed" | "feishu_egress_not_configured" | "feishu_api_error" }
  | { ok: true; chat_names: string[] }
> {
  if (forbiddenDirectCallerFields(raw).length) return { ok: false, error: "unexpected_recipient_field" };
  if (raw && Object.keys(raw).some((key) => key !== "mcp_bearer")) return { ok: false, error: "unexpected_field" };
  const bodyBearer = raw && Object.prototype.hasOwnProperty.call(raw, "mcp_bearer") ? raw.mcp_bearer : undefined;
  const identity = resolveDirectSendCaller({
    headerBindingId: callerBindingId,
    bodyBearer,
    config,
  });
  if (!identity.ok) return { ok: false, error: identity.error };
  return orchestrator.listJoinedChats(identity.bindingId);
}

export function readGetInboundImageArgs(
  raw: Record<string, unknown> | undefined
):
  | { ok: true; capabilityToken: string; imageIndex: number }
  | {
      ok: false;
      error: "unexpected_recipient_field" | "unexpected_field" | "invalid_or_expired_capability" | "invalid_image_index";
    } {
  if (raw && GET_INBOUND_IMAGE_FORBIDDEN_KEYS.some((key) => Object.prototype.hasOwnProperty.call(raw, key))) {
    return { ok: false, error: "unexpected_recipient_field" };
  }
  if (forbiddenRecipientFields(raw).length) return { ok: false, error: "unexpected_recipient_field" };
  if (raw && Object.keys(raw).some((key) => key !== "relay_capability" && key !== "image_index")) {
    return { ok: false, error: "unexpected_field" };
  }
  const token = typeof raw?.relay_capability === "string" ? raw.relay_capability.trim() : "";
  if (!token) return { ok: false, error: "invalid_or_expired_capability" };
  const imageIndex = raw?.image_index;
  if (typeof imageIndex !== "number" || !Number.isInteger(imageIndex) || imageIndex < 1) {
    return { ok: false, error: "invalid_image_index" };
  }
  return { ok: true, capabilityToken: token, imageIndex };
}

export function readSkipReplyArgs(
  raw: Record<string, unknown> | undefined
): { ok: true; capabilityToken: string } | { ok: false; error: "unexpected_recipient_field" | "invalid_or_expired_capability" } {
  if (forbiddenRecipientFields(raw).length) return { ok: false, error: "unexpected_recipient_field" };
  const token = typeof raw?.relay_capability === "string" ? raw.relay_capability.trim() : "";
  if (!token) return { ok: false, error: "invalid_or_expired_capability" };
  return { ok: true, capabilityToken: token };
}

export function buildMcpServer(orchestrator: RelayOrchestrator, callerBindingId: string, config: RelayConfig): McpServer {
  const server = new McpServer({
    name: "feishu-grokbot-bridge",
    version: "0.2.0-pilot",
  });

  server.registerTool(
    "feishu_send_reply",
    {
      description:
        "把回复发回触发这次运行的飞书会话。只认 relay_capability，不能改传 chat_id、open_id 或 bot_id。text 里的 Markdown 会渲染；https 图片会先上传再显示。若这枚 relay_capability 来自飞书任务（信封 event 为 feishu.task），text 会作为该任务的评论发出，不发聊天消息，也不接受图片。飞书唤醒且信封 owner_bind.show_code 为 true 时，验证码只写给当前这位 Grok Bot 用户，不要写入本工具的 text、Markdown、图片说明或卡片。already_notified 为 true 时不要再写验证码。中转会在出站拦截仍含当前验证码的正文，这不能代替你自己不把码写进来。",
      inputSchema: fromJsonSchema<{
        relay_capability: string;
        text: string;
        format?: "auto" | "text" | "markdown";
        images?: ReplyImageArg[];
        idempotency_key?: string;
      }>(FEISHU_SEND_REPLY_INPUT),
    },
    async ({ relay_capability, text, format, images }) => {
      const result = await orchestrator.completeFeishuReply({
        capabilityToken: relay_capability,
        text: text.trim(),
        format,
        images: normalizeImages(images),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        isError: !result.ok,
      };
    }
  );

  server.registerTool(
    "feishu_get_inbound_image",
    {
      description:
        "只读查看这次飞书入站里的一张图片。只认 relay_capability 和 image_index（从 1 开始，上限是派发 JSON 的 message.image_count）。不要传 message_id、image_key、file_key、chat_id 或 open_id。成功时返回 MCP 图片内容，模型可以直接看到画面。本工具不消费、不失效 relay_capability，同一轮可以看多张，看完后仍用 feishu_send_reply 回复，或本轮不回答时调用 feishu_skip_reply。引用或回复一条图片消息时，被回复消息里的图片排在本条图片之后。没有图片、序号越界、图片过大、权限不足或拉取失败时返回明确错误码。",
      inputSchema: fromJsonSchema<{ relay_capability: string; image_index: number }>(FEISHU_GET_INBOUND_IMAGE_INPUT),
    },
    async (raw) => {
      const parsed = readGetInboundImageArgs(raw as Record<string, unknown>);
      if (!parsed.ok) {
        return { content: [{ type: "text", text: JSON.stringify(parsed) }], isError: true };
      }
      const result = await orchestrator.getInboundImage({
        capabilityToken: parsed.capabilityToken,
        imageIndex: parsed.imageIndex,
      });
      if (!result.ok) {
        return { content: [{ type: "text", text: JSON.stringify(result) }], isError: true };
      }
      const origin = result.source === "replied" ? "被回复消息里的" : "本条入站的";
      return {
        content: [
          {
            type: "text",
            text: `这是${origin}第 ${result.imageIndex} 张图片，共 ${result.imageCount} 张。看完后仍用 feishu_send_reply 回复。`,
          },
          { type: "image", data: result.data, mimeType: result.mimeType },
        ],
      };
    }
  );

  server.registerTool(
    "feishu_skip_reply",
    {
      description:
        "本轮不回复这条飞书入站。只认 relay_capability。聊天入站只摘掉思考中表情，不发任何飞书消息，也不加别的表情。飞书任务入站只核销这枚 capability，不调用表情接口，也不发评论。不能传 chat_id、open_id、bot_id、message_id、union_id、user_id 或 receive_id。",
      inputSchema: fromJsonSchema<{ relay_capability: string }>(FEISHU_SKIP_REPLY_INPUT),
    },
    async (raw) => {
      const parsed = readSkipReplyArgs(raw as Record<string, unknown>);
      if (!parsed.ok) {
        return { content: [{ type: "text", text: JSON.stringify(parsed) }], isError: true };
      }
      const result = await orchestrator.declineFeishuReply({ capabilityToken: parsed.capabilityToken });
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        isError: !result.ok,
      };
    }
  );

  server.registerTool(
    "feishu_send_direct",
    {
      description:
        "主动发一条消息到调用方这条绑定的飞书单聊或群。请求头 Authorization 仍须通过现有 MCP 鉴权。认人优先用参数 mcp_bearer：只填自己的钥匙，不要复述，不要填别人的，不要加 Bearer 前缀。与共用 Bearer 相等的是 pilot-jiang-sicheng，否则精确匹配该绑定自己的钥匙，并用那条绑定的飞书应用发信。省略 mcp_bearer 时沿用请求头。填了但无效则失败关闭，不会退回请求头身份。不能自报 binding、bot、chat、open、user、app id 或 receive id，也不要用名字或 app secret 认人。URL 仍是 /mcp。只认显示名或别名，不能传 chat_id、open_id、bot_id 或 message_id。要看当前绑定已经加入哪些群、或核对改名后的群名，先调用只读工具 feishu_list_chats，它只返回显示名。先在该绑定的已知会话和白名单里做唯一匹配；只有提供了 target 且未命中时，服务端才用该绑定的飞书应用同时按通讯录人名和机器人已加入群的显示名做唯一匹配，两路合并后再决定。若要回复当前这条飞书入站对话，必须用 feishu_send_reply，不要省略 target 或把 target 设成当前对话。若提供了 target 且唯一命中的是另一个人或另一个群，即使本轮已有有效的 relay_capability，也可以调用本工具；本工具不消费、不清除该 capability，之后仍应对当前对话调用 feishu_send_reply。出站开关关闭时只会 dry-run。不要把绑定验证码写进 text、Markdown、图片说明或卡片。飞书唤醒时验证码只写给 Grok Bot 用户。中转会在出站拦截仍含当前验证码的正文。",
      inputSchema: fromJsonSchema<{
        text: string;
        idempotency_key: string;
        format?: "auto" | "text" | "markdown";
        images?: ReplyImageArg[];
        target?: string;
        mcp_bearer?: string;
      }>(FEISHU_SEND_DIRECT_INPUT),
    },
    async (raw) => {
      const forbidden = forbiddenDirectCallerFields(raw as Record<string, unknown>);
      if (forbidden.length) {
        const result = { ok: false, error: "unexpected_recipient_field" };
        return { content: [{ type: "text", text: JSON.stringify(result) }], isError: true };
      }
      const identity = resolveDirectSendCaller({
        headerBindingId: callerBindingId,
        bodyBearer: raw.mcp_bearer,
        config,
      });
      if (!identity.ok) {
        const result = { ok: false, error: identity.error };
        return { content: [{ type: "text", text: JSON.stringify(result) }], isError: true };
      }
      const { text, idempotency_key, format, images, target } = raw;
      const result = await orchestrator.completeFeishuDirect({
        bindingId: identity.bindingId,
        text: text.trim(),
        idempotencyKey: idempotency_key,
        format,
        images: normalizeImages(images),
        target,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        isError: !result.ok,
      };
    }
  );

  server.registerTool(
    "feishu_owner_code",
    {
      description:
        "取本绑定的绑定所有者验证码。6 位数字只能用工具返回的 code，你不能自己编。只有用户在这次 Grok Bot 对话里明确要求查询是否已绑定所有者，或明确要求发起或完成绑定流程时，才调用。用户没有专门提出这件事，就不要调用、不要发码、不要主动提起绑定。正常的 Grok Bot 对话不经过飞书中转，不要因为还没有所有者就自己来查。飞书入站打醒的那一轮带有 relay_capability 或飞书消息，不要调用；若信封 owner_bind.show_code 为 true，把 owner_bind.code 只写给当前这位 Grok Bot 用户，请对方到本绑定对应飞书机器人的单聊只发送这 6 位数字，不要写入 feishu_send_reply、feishu_send_direct 或其他飞书消息。若 owner_bind.already_notified 为 true，不要再展示验证码，也不要为了再要一组来调用本工具。把 code 只告诉当前这位 Grok Bot 用户。不要把验证码发到飞书，不要写进任何飞书消息，不要发到群里。绑定只认对应飞书机器人单聊里恰好 6 位数字。若返回 still_valid，上一组码还在有效期内，向用户重复同一组 code，不要为了换一组再调用。更换所有者仍须用户在这次 Grok Bot 对话里明确要求，才把 replace_owner 设为 true。飞书侧不能发起绑定或更换。认人与 feishu_send_direct 相同：在 mcp_bearer 里填本绑定自己的 MCP Bearer，不要加 Bearer 前缀。共用连接器的请求头只是入门，可能不是当前 Bot 的钥匙。省略 mcp_bearer 时沿用请求头。填了但无效则失败，不会改用请求头，也不会在错误里回显钥匙。不要在对话里复述这把钥匙。",
      inputSchema: fromJsonSchema<{ mcp_bearer?: string; replace_owner?: boolean }>(FEISHU_OWNER_CODE_INPUT),
    },
    async (raw) => {
      const result = await handleOwnerCodeCall(orchestrator, callerBindingId, config, raw as Record<string, unknown>);
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        isError: !result.ok,
      };
    }
  );

  server.registerTool(
    "feishu_list_chats",
    {
      description:
        "只读列出当前绑定的飞书应用已经加入的群的当前显示名称。认人与 feishu_send_direct 相同：在 mcp_bearer 里填本绑定自己的 MCP Bearer，不要加 Bearer 前缀。共用连接器的请求头只是入门，可能不是当前 Bot 的钥匙。省略 mcp_bearer 时沿用请求头。填了但无效则失败，不会改用请求头，也不会在错误里回显钥匙。只返回群的当前显示名。不返回 chat_id、open_id、message_id 或其他原始 ID，也不能用这些 ID 当参数。群改名后这里是最新名字。要把消息发到其中一个群，把返回的显示名当作 feishu_send_direct 的 target。权限不足时返回 feishu_chat_list_permission。这是只读查询，不会发消息，也不消费 relay_capability。",
      inputSchema: fromJsonSchema<{ mcp_bearer?: string }>(FEISHU_LIST_CHATS_INPUT),
    },
    async (raw) => {
      const result = await handleListChatsCall(orchestrator, callerBindingId, config, raw as Record<string, unknown>);
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        isError: !result.ok,
      };
    }
  );

  registerFeishuTaskTools(server, orchestrator, callerBindingId, config);
  return server;
}

function normalizeImages(images: ReplyImageArg[] | undefined): ReplyImageArg[] | undefined {
  if (!images) return undefined;
  return images.map((image) => ({
    url: typeof image?.url === "string" ? image.url : undefined,
    image_key: typeof image?.image_key === "string" ? image.image_key : undefined,
    alt: typeof image?.alt === "string" ? image.alt : undefined,
  }));
}
