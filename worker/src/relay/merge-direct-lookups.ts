import type { ContactLookupResult } from "../feishu/contact-lookup";
import type { JoinedChatLookupResult } from "../feishu/joined-chat-lookup";
import { targetIdentity, type ResolvedDirectTarget } from "./direct-target";

export type MergedDirectoryLookupResult =
  | { ok: true; target: ResolvedDirectTarget }
  | {
      ok: false;
      error:
        | "target_not_found"
        | "target_ambiguous"
        | "feishu_contact_permission"
        | "feishu_contact_scope_too_large"
        | "feishu_chat_list_permission"
        | "feishu_chat_list_too_large"
        | "feishu_token_failed"
        | "feishu_egress_not_configured"
        | "feishu_api_error";
    };

/**
 * 通讯录与已加入群必须都跑完再合并。任一路 2+ 命中或两路合计超过 1 个目标即为歧义。
 * 扫描超限或一般 API 失败时，0/1 个命中都不可当作最终唯一或未找到。
 * 仅对「已加入群列表权限不足」做例外：若通讯录已唯一命中，仍采用该人，避免在尚未开通
 * im:chat:readonly 时回退现有按人名能力；此时若通讯录 0 命中，则返回 feishu_chat_list_permission。
 */
export function mergeContactAndJoinedChatLookups(
  contact: ContactLookupResult,
  chats: JoinedChatLookupResult
): MergedDirectoryLookupResult {
  const targets = new Map<string, ResolvedDirectTarget>();
  let ambiguous = contact.error === "target_ambiguous" || chats.error === "target_ambiguous";
  if (contact.ok) targets.set(targetIdentity(contact.target), contact.target);
  if (chats.ok) {
    const key = targetIdentity(chats.target);
    if (targets.has(key) === false && targets.size + 1 > 1) ambiguous = true;
    targets.set(key, chats.target);
  }
  if (ambiguous || targets.size > 1) return { ok: false, error: "target_ambiguous" };

  const contactIncomplete = incompleteError(contact);
  const chatIncomplete = incompleteError(chats);

  if (chatIncomplete === "feishu_chat_list_permission" && targets.size === 1 && !contactIncomplete) {
    return { ok: true, target: [...targets.values()][0]! };
  }

  if (contactIncomplete === "feishu_contact_scope_too_large") return { ok: false, error: contactIncomplete };
  if (chatIncomplete === "feishu_chat_list_too_large") return { ok: false, error: chatIncomplete };
  if (contactIncomplete && contactIncomplete !== "feishu_chat_list_permission") {
    return { ok: false, error: contactIncomplete };
  }
  if (chatIncomplete) return { ok: false, error: chatIncomplete };
  if (targets.size === 1) return { ok: true, target: [...targets.values()][0]! };
  return { ok: false, error: "target_not_found" };
}

type IncompleteLookupError = Exclude<
  MergedDirectoryLookupResult extends { ok: false } ? MergedDirectoryLookupResult["error"] : never,
  "target_not_found" | "target_ambiguous"
>;

function incompleteError(result: ContactLookupResult | JoinedChatLookupResult): IncompleteLookupError | undefined {
  if (result.ok) return undefined;
  if (result.error === "target_not_found" || result.error === "target_ambiguous") return undefined;
  return result.error;
}
