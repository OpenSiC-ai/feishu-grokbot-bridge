export const PILOT_BINDING_ID = "pilot-jiang-sicheng";
export const PILOT_CHAT_PREFIX = "oc_pilot_syn_";
export const PILOT_SENDER_PREFIX = "ou_pilot_syn_";
export const PILOT_MESSAGE_PREFIX = "pilot_syn_";

export type PilotIngressBody = {
  binding_id?: string;
  message_id?: string;
  chat_id?: string;
  sender_open_id?: string;
  text?: string;
  root_id?: string;
};

/** No URL fields accepted — SSRF-safe synthetic ingress only. */
export function validatePilotIngressBody(
  body: PilotIngressBody,
  defaults: { messageId: string; chatId: string; senderOpenId: string }
): string | null {
  for (const key of Object.keys(body)) {
    const v = (body as Record<string, unknown>)[key];
    if (typeof v === "string" && /^https?:\/\//i.test(v)) return "url_field_forbidden";
  }
  const bindingId = body.binding_id ?? PILOT_BINDING_ID;
  if (bindingId !== PILOT_BINDING_ID) return "binding_out_of_scope";
  const chatId = body.chat_id ?? defaults.chatId;
  if (!chatId.startsWith(PILOT_CHAT_PREFIX)) return "chat_out_of_scope";
  const sender = body.sender_open_id ?? defaults.senderOpenId;
  if (!sender.startsWith(PILOT_SENDER_PREFIX)) return "sender_out_of_scope";
  const messageId = body.message_id ?? defaults.messageId;
  if (!messageId.startsWith(PILOT_MESSAGE_PREFIX)) return "message_out_of_scope";
  return null;
}