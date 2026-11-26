import { fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import type { RelayOrchestrator } from "../relay/orchestrator";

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
        "回复正文。普通句子按纯文本发送。含 Markdown 时改为飞书富文本 md 渲染。图片写成 ![说明](https://公网地址)。可以是空字符串，但那时必须带 images。",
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

type ReplyImageArg = { url?: string; image_key?: string; alt?: string };

export function buildMcpServer(orchestrator: RelayOrchestrator): McpServer {
  const server = new McpServer({
    name: "feishu-grokbot-bridge",
    version: "0.2.0-pilot",
  });

  server.registerTool(
    "feishu_send_reply",
    {
      description:
        "把回复发回触发这次运行的飞书会话。只认 relay_capability，不能改传 chat_id、open_id 或 bot_id。text 里的 Markdown 会渲染；https 图片会先上传再显示。",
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