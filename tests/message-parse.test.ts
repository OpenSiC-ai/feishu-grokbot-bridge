import { describe, expect, it } from "vitest";
import { parseImMessageReceiveV1 } from "../src/feishu/message-parse.js";

const BOT = "ou_pilot_bot";

describe("parseImMessageReceiveV1", () => {
  it("parses p2p text", () => {
    const parsed = parseImMessageReceiveV1(
      {
        message: {
          message_id: "om_x",
          chat_id: "oc_x",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "你好" }),
        },
        sender: { sender_id: { open_id: "ou_x" }, tenant_key: "t1" },
      },
      BOT
    );
    expect(parsed?.text).toBe("你好");
    expect(parsed?.chatKind).toBe("p2p");
  });

  it("ignores group without @mention of bot", () => {
    const parsed = parseImMessageReceiveV1(
      {
        message: {
          message_id: "om_g",
          chat_id: "oc_g",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({ text: "hello" }),
        },
        sender: { sender_id: { open_id: "ou_g" } },
      },
      BOT
    );
    expect(parsed).toBeNull();
  });

  it("accepts group with bot mention", () => {
    const parsed = parseImMessageReceiveV1(
      {
        message: {
          message_id: "om_m",
          chat_id: "oc_m",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({ text: "@bot hi" }),
          mentions: [{ id: { open_id: BOT } }],
        },
        sender: { sender_id: { open_id: "ou_m" } },
      },
      BOT
    );
    expect(parsed?.mentionedBot).toBe(true);
    expect(parsed?.text).toBe("@bot hi");
  });
});