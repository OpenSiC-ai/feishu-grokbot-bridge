import { encryptFeishuPayload, feishuSignatureHex } from "../src/feishu/crypto";

/** Local fixtures only. Not production secrets. */
export const FEISHU_FIXTURE = {
  encryptKey: "vitest-encrypt-key",
  verificationToken: "vitest-verification-token",
  appId: "cli_vitestnotarealapp",
  botOpenId: "ou_vitestbot",
  bindingId: "pilot-jiang-sicheng",
  userOpenId: "ou_vitestuser",
  otherOpenId: "ou_vitestother",
};

export function urlVerificationPlaintext(challenge = "challenge_token_ok", token = FEISHU_FIXTURE.verificationToken) {
  return { challenge, token, type: "url_verification" };
}

export function messagePlaintext(args: {
  messageId: string;
  chatType: "p2p" | "group";
  mentionOpenIds?: string[];
  token?: string;
  appId?: string;
  text?: string;
  chatId?: string;
  rootId?: string;
  senderOpenId?: string;
}) {
  return {
    schema: "2.0",
    header: {
      event_id: `evt_${args.messageId}`,
      event_type: "im.message.receive_v1",
      create_time: "1710000000000",
      token: args.token ?? FEISHU_FIXTURE.verificationToken,
      app_id: args.appId ?? FEISHU_FIXTURE.appId,
      tenant_key: "tenant_vitest",
    },
    event: {
      sender: {
        sender_id: { open_id: args.senderOpenId ?? FEISHU_FIXTURE.userOpenId },
        sender_type: "user",
        tenant_key: "tenant_vitest",
      },
      message: {
        message_id: args.messageId,
        root_id: args.rootId,
        chat_id: args.chatId ?? (args.chatType === "p2p" ? "oc_p2p_vitest" : "oc_group_vitest"),
        chat_type: args.chatType,
        message_type: "text",
        content: JSON.stringify({ text: args.text ?? "hello from fixture" }),
        mentions: (args.mentionOpenIds ?? []).map((openId) => ({
          key: "@_user_1",
          id: { open_id: openId },
          name: "fixture",
          tenant_key: "tenant_vitest",
        })),
      },
    },
  };
}

/** Official encrypted URL check: `{encrypt}` only, no Lark signature headers. */
export async function unsignedEncryptedBody(plaintext: unknown, encryptKey = FEISHU_FIXTURE.encryptKey): Promise<{
  body: string;
  headers: Record<string, string>;
}> {
  return {
    body: JSON.stringify({ encrypt: await encryptFeishuPayload(encryptKey, JSON.stringify(plaintext)) }),
    headers: { "content-type": "application/json" },
  };
}

export function disguisedUrlVerification(messageId: string) {
  return {
    ...urlVerificationPlaintext("challenge_disguised"),
    ...messagePlaintext({ messageId, chatType: "p2p" }),
  };
}

export async function signedEncryptedBody(args: {
  plaintext: unknown;
  encryptKey?: string;
  rawBody?: string;
  timestamp?: string;
  nonce?: string;
  signature?: string;
}): Promise<{ body: string; headers: Record<string, string> }> {
  const encryptKey = args.encryptKey ?? FEISHU_FIXTURE.encryptKey;
  const body =
    args.rawBody ??
    JSON.stringify({ encrypt: await encryptFeishuPayload(encryptKey, JSON.stringify(args.plaintext)) });
  const timestamp = args.timestamp ?? String(Math.floor(Date.now() / 1000));
  const nonce = args.nonce ?? "nonce-vitest-1";
  const signature = args.signature ?? (await feishuSignatureHex(timestamp, nonce, encryptKey, body));
  return {
    body,
    headers: {
      "content-type": "application/json",
      "x-lark-request-timestamp": timestamp,
      "x-lark-request-nonce": nonce,
      "x-lark-signature": signature,
    },
  };
}
