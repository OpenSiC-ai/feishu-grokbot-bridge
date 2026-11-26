import type { BindingConfig } from "../config";
import { fetchTenantToken, fetchWithTimeout, feishuOrigin } from "./tenant";
import { CHAT_ID_RE, normalizeTargetName, type ResolvedDirectTarget } from "../relay/direct-target";

export const JOINED_CHAT_LOOKUP_MAX_PAGES = 20;
export const JOINED_CHAT_LOOKUP_MAX_CHATS = 500;
export const JOINED_CHAT_PAGE_SIZE = 100;

const APP_ID_RE = /^cli_[A-Za-z0-9]{4,64}$/;

export type JoinedChatLookupError =
  | "target_not_found"
  | "target_ambiguous"
  | "feishu_chat_list_permission"
  | "feishu_chat_list_too_large"
  | "feishu_token_failed"
  | "feishu_egress_not_configured"
  | "feishu_api_error";

export type JoinedChatLookupResult =
  | { ok: true; target: ResolvedDirectTarget }
  | { ok: false; error: JoinedChatLookupError };

export type JoinedChatLookupDeps = {
  fetchImpl?: typeof fetch;
  tokenTimeoutMs?: number;
  requestTimeoutMs?: number;
};

export function isFeishuJoinedChatListUrl(url: string): boolean {
  return /\/open-apis\/im\/v1\/chats(\?|$)/.test(url);
}

export async function lookupJoinedChatByName(
  binding: BindingConfig,
  displayName: string,
  deps: JoinedChatLookupDeps = {}
): Promise<JoinedChatLookupResult> {
  const wanted = normalizeTargetName(displayName);
  if (!wanted) return { ok: false, error: "target_not_found" };

  const origin = feishuOrigin(binding.feishuDomain);
  const secret = binding.feishuAppSecret?.trim() ?? "";
  if (!origin || !APP_ID_RE.test(binding.feishuAppId) || secret.length < 8) {
    return { ok: false, error: "feishu_egress_not_configured" };
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const token = await fetchTenantToken(fetchImpl, origin, binding.feishuAppId, secret, deps.tokenTimeoutMs ?? 4_000);
  if (!token.ok) return { ok: false, error: "feishu_token_failed" };

  const matches = new Map<string, ResolvedDirectTarget>();
  let pageToken: string | undefined;
  let seen = 0;

  for (let page = 0; page < JOINED_CHAT_LOOKUP_MAX_PAGES; page += 1) {
    const query = new URLSearchParams({
      page_size: String(JOINED_CHAT_PAGE_SIZE),
      sort_type: "ByCreateTimeAsc",
    });
    if (pageToken) query.set("page_token", pageToken);
    const result = await chatListGet(fetchImpl, origin, token.token, query.toString(), deps.requestTimeoutMs ?? 8_000);
    if (!result.ok) return result;

    for (const item of result.items) {
      const chat = readJoinedChat(item);
      if (!chat) continue;
      seen += 1;
      if (seen > JOINED_CHAT_LOOKUP_MAX_CHATS) return { ok: false, error: "feishu_chat_list_too_large" };
      if (!namesOf(chat).some((value) => normalizeTargetName(value) === wanted)) continue;
      matches.set(chat.chatId, {
        kind: "group",
        receiveIdType: "chat_id",
        receiveId: chat.chatId,
        chatId: chat.chatId,
      });
      if (matches.size > 1) return { ok: false, error: "target_ambiguous" };
    }

    if (!result.hasMore) {
      if (matches.size === 1) return { ok: true, target: [...matches.values()][0]! };
      return { ok: false, error: "target_not_found" };
    }
    if (!result.pageToken) return { ok: false, error: "feishu_api_error" };
    pageToken = result.pageToken;
  }

  return { ok: false, error: "feishu_chat_list_too_large" };
}

async function chatListGet(
  fetchImpl: typeof fetch,
  origin: string,
  token: string,
  query: string,
  timeoutMs: number
): Promise<
  | { ok: true; items: unknown[]; hasMore: boolean; pageToken?: string }
  | { ok: false; error: JoinedChatLookupError }
> {
  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetchImpl,
      `${origin}/open-apis/im/v1/chats?${query}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json; charset=utf-8",
        },
      },
      timeoutMs
    );
  } catch {
    return { ok: false, error: "feishu_api_error" };
  }
  if (response.status === 401 || response.status === 403) return { ok: false, error: "feishu_chat_list_permission" };
  if (response.status === 429) return { ok: false, error: "feishu_api_error" };
  let payload: { code?: unknown; data?: unknown };
  try {
    payload = (await response.json()) as { code?: unknown; data?: unknown };
  } catch {
    return { ok: false, error: "feishu_api_error" };
  }
  if (isChatListPermissionCode(payload.code)) return { ok: false, error: "feishu_chat_list_permission" };
  if (payload.code !== 0) return { ok: false, error: "feishu_api_error" };
  const data = (payload.data ?? {}) as { items?: unknown; has_more?: unknown; page_token?: unknown };
  const items = Array.isArray(data.items) ? data.items : [];
  const pageToken = typeof data.page_token === "string" && data.page_token ? data.page_token : undefined;
  return { ok: true, items, hasMore: data.has_more === true, pageToken };
}

function readJoinedChat(value: unknown): { chatId: string; name?: string; i18nNames?: unknown } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as {
    chat_id?: unknown;
    name?: unknown;
    i18n_names?: unknown;
    chat_status?: unknown;
    chat_mode?: unknown;
    chat_type?: unknown;
  };
  if (typeof row.chat_id !== "string" || !CHAT_ID_RE.test(row.chat_id)) return undefined;
  if (row.chat_mode === "p2p" || row.chat_type === "p2p") return undefined;
  if (row.chat_status === "dissolved" || row.chat_status === "dissolved_save") return undefined;
  return {
    chatId: row.chat_id,
    name: typeof row.name === "string" ? row.name : undefined,
    i18nNames: row.i18n_names,
  };
}

function namesOf(chat: { name?: string; i18nNames?: unknown }): string[] {
  const names: string[] = [];
  if (chat.name) names.push(chat.name);
  // 列表接口官方文档只保证 name。若响应里碰巧带了已返回的国际化名称，一并匹配，不额外请求或臆造字段。
  if (chat.i18nNames && typeof chat.i18nNames === "object") {
    for (const value of Object.values(chat.i18nNames as Record<string, unknown>)) {
      if (typeof value === "string" && value) names.push(value);
    }
  }
  return names;
}

function isChatListPermissionCode(code: unknown): boolean {
  return code === 99991663 || code === 99991672 || code === 40004 || code === 40014;
}
