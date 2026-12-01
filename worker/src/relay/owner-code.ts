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
