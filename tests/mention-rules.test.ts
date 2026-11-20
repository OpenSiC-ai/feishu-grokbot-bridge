import { describe, expect, it } from "vitest";
import { messageMentionsBot } from "../src/feishu/message-parse.js";

describe("messageMentionsBot", () => {
  const bot = "ou_pilot_bot";

  it("false when no mentions", () => {
    expect(messageMentionsBot({ message: { mentions: [] } }, bot)).toBe(false);
  });

  it("true when bot open_id matches", () => {
    expect(
      messageMentionsBot(
        { message: { mentions: [{ id: { open_id: bot } }] } },
        bot
      )
    ).toBe(true);
  });

  it("false for other users", () => {
    expect(
      messageMentionsBot(
        { message: { mentions: [{ id: { open_id: "ou_other" } }] } },
        bot
      )
    ).toBe(false);
  });
});