import { timingSafeEqualString } from "../feishu/crypto";
import type { BindingOwnerChallenge } from "../store/relay-store";

/** Short enough that a code left in a chat stops working quickly. */
export const OWNER_CODE_TTL_MS = 10 * 60 * 1000;
/** Wrong p2p submissions against the open code. The locking attempt is the last one. */
export const OWNER_CODE_MAX_ATTEMPTS = 5;

const OWNER_CODE_RE = /^[0-9]{6}$/;

export const OWNER_BOUND_TEXT = "已记下绑定所有者。";
export const OWNER_CODE_WRONG_TEXT = "验证码不正确。";
export const OWNER_CODE_EXPIRED_TEXT = "验证码已过期。请回到 Grok Bot 再取一组。";
export const OWNER_CODE_LOCKED_TEXT = "尝试次数过多，这组验证码已作废。请回到 Grok Bot 再取一组。";
export const OWNER_CODE_CLOSED_TEXT = "这组验证码已经不能用了。请回到 Grok Bot 再取一组。";

export const OWNER_CODE_NEW_INSTRUCTION =
  "这是绑定所有者的验证码。请只在这次 Grok Bot 对话里把 code 原样告诉用户，并请对方打开本绑定对应飞书机器人的单聊，只发送这 6 位数字。不要把验证码发到飞书，不要发到群里，不要改数字。";

export const OWNER_CODE_STILL_VALID_INSTRUCTION =
  "上一组验证码仍在有效期内。请向用户重复同一组 code，不要再要一组新的。请对方在本绑定对应飞书机器人的单聊里只发送这 6 位数字。不要把验证码发到飞书。";

/** Envelope copy when this Feishu wake is the one that may show the code. The digits live in `code`, not here. */
export const OWNER_BIND_SHOW_INSTRUCTION =
  "这条绑定还没有所有者。请把 code 只写进给当前这位 Grok Bot 用户看的回复，请对方打开本绑定对应飞书机器人的单聊，只发送这 6 位数字。不要把验证码写进 feishu_send_reply、feishu_send_direct、富文本或卡片。这一轮仍要照常回答 message.text，不要因为还没绑定就停住，也不要调用 feishu_owner_code。";

/** Later wakes for the same open code. The envelope must not include the digits. */
export const OWNER_BIND_ALREADY_INSTRUCTION =
  "绑定验证码已经告诉过当前这位 Grok Bot 用户，并且还在有效期内。不要再展示验证码，不要再要一组新码，不要调用 feishu_owner_code。继续照常回答这一句飞书消息。";

export type OwnerCodeDecision =
  | { handled: false }
  | { handled: true; kind: "match"; code: string }
  | { handled: true; kind: "wrong" }
  | { handled: true; kind: "expired" }
  | { handled: true; kind: "locked" };

/** A p2p body that is only six digits. Group messages never reach this check. */
export function isOwnerCodeText(text: string): boolean {
  return OWNER_CODE_RE.test(text.trim());
}

/**
 * Relay-generated code. Callers must show this value and must not mint their own.
 * Uniform over 000000–999999.
 */
export function randomOwnerCode(): string {
  const span = 1_000_000;
  const limit = Math.floor(0x1_0000_0000 / span) * span;
  const buf = new Uint32Array(1);
  let value = limit;
  while (value >= limit) {
    crypto.getRandomValues(buf);
    value = buf[0] ?? limit;
  }
  return String(value % span).padStart(6, "0");
}

/**
 * Whether this p2p six-digit message is the in-flight code for this binding.
 * A consumed code is a normal message. An expired code is swallowed only when it matches.
 * Any other six-digit text while the code is still open is an attempt and is not dispatched.
 */
export function decideOwnerCode(
  challenge: BindingOwnerChallenge | undefined,
  text: string,
  nowMs: number
): OwnerCodeDecision {
  if (!challenge || challenge.state === "consumed") return { handled: false };
  const submitted = text.trim();
  if (!OWNER_CODE_RE.test(submitted)) return { handled: false };
  const matches = timingSafeEqualString(challenge.code, submitted);
  const fresh = challenge.expiresAtMs > nowMs;
  if (!fresh) {
    if (!matches) return { handled: false };
    return { handled: true, kind: "expired" };
  }
  if (challenge.state === "locked") return { handled: true, kind: "locked" };
  if (matches) return { handled: true, kind: "match", code: submitted };
  return { handled: true, kind: "wrong" };
}

function isOwnerCodeSeparator(ch: string): boolean {
  switch (ch) {
    case " ":
    case "\n":
    case "\r":
    case "\t":
    case "\f":
    case "\v":
    case "\u00a0":
    case "\u3000":
    case "-":
    case "‐":
    case "‑":
    case "–":
    case "—":
    case "―":
    case "−":
    case "_":
    case ".":
    case "．":
    case "。":
    case "·":
    case "・":
      return true;
    default:
      return false;
  }
}

function asciiDigit(ch: string): string | undefined {
  if (ch >= "0" && ch <= "9") return ch;
  const cp = ch.charCodeAt(0);
  if (cp >= 0xff10 && cp <= 0xff19) return String.fromCharCode(cp - 0xff10 + 0x30);
  return undefined;
}

/** Length of an open-code match at `start`, including separators and fullwidth digits. Zero if none. */
function ownerCodeMatchLength(text: string, start: number, code: string): number {
  let pos = start;
  for (let index = 0; index < code.length; index += 1) {
    if (index > 0) {
      while (pos < text.length && isOwnerCodeSeparator(text[pos] ?? "")) pos += 1;
    }
    if (pos >= text.length || asciiDigit(text[pos] ?? "") !== code[index]) return 0;
    pos += 1;
  }
  return pos - start;
}

function stripOwnerCodeOnce(text: string, code: string): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const length = ownerCodeMatchLength(text, index, code);
    if (length > 0) {
      index += length;
      continue;
    }
    out += text[index];
    index += 1;
  }
  return out;
}

/**
 * Remove the open code, including spaces, dashes, and fullwidth digits between its figures.
 * A bounded number of passes covers a removal that joins the digits back together.
 * Callers must still refuse to send when `containsOpenOwnerCode` stays true.
 */
export function redactOpenOwnerCode(text: string, code: string): { text: string; removed: boolean } {
  if (!/^[0-9]{6}$/.test(code) || text.length === 0) return { text, removed: false };
  let current = text;
  let removed = false;
  for (let pass = 0; pass < 8; pass += 1) {
    const next = stripOwnerCodeOnce(current, code);
    if (next === current) return { text: current, removed };
    current = next;
    removed = true;
  }
  return { text: current, removed };
}

export function containsOpenOwnerCode(text: string, code: string): boolean {
  if (!/^[0-9]{6}$/.test(code) || text.length === 0) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (ownerCodeMatchLength(text, index, code) > 0) return true;
  }
  return false;
}

export function scrubOutboundText(
  text: string,
  code: string | undefined
): { text: string; removed: boolean; leaked: boolean } {
  const trimmedInput = text.trim();
  if (!code) return { text: trimmedInput, removed: false, leaked: false };
  const redacted = redactOpenOwnerCode(trimmedInput, code);
  const trimmed = redacted.text.trim();
  return { text: trimmed, removed: redacted.removed, leaked: containsOpenOwnerCode(trimmed, code) };
}

function contentStillVisible(content: unknown): boolean {
  const raw = JSON.stringify(content) ?? "";
  const withoutKeys = raw.replace(/"(?:text|zh_cn|content|tag|md|img|image_key|href|alt)"/g, "");
  return /[\p{L}\p{N}]/u.test(withoutKeys);
}

/**
 * Last check before a Feishu POST. Strips the open code from the serialized message body.
 * If the code would still be present, or stripping leaves no visible message, the send must not happen.
 */
export function scrubFeishuContent(
  content: unknown,
  code: string | undefined
): { ok: true; content: unknown; removed: boolean } | { ok: false; error: "owner_code_blocked" } {
  if (!code) return { ok: true, content, removed: false };
  const raw = JSON.stringify(content) ?? "";
  if (!containsOpenOwnerCode(raw, code)) return { ok: true, content, removed: false };
  const redacted = redactOpenOwnerCode(raw, code);
  if (containsOpenOwnerCode(redacted.text, code)) return { ok: false, error: "owner_code_blocked" };
  try {
    const parsed = JSON.parse(redacted.text) as unknown;
    if (containsOpenOwnerCode(JSON.stringify(parsed) ?? "", code)) return { ok: false, error: "owner_code_blocked" };
    if (!contentStillVisible(parsed)) return { ok: false, error: "owner_code_blocked" };
    return { ok: true, content: parsed, removed: true };
  } catch {
    return { ok: false, error: "owner_code_blocked" };
  }
}
