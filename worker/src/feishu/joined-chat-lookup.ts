import type { BindingConfig } from "../config";
import { fetchTenantToken, fetchWithTimeout, feishuOrigin } from "./tenant";
import { CHAT_ID_RE, normalizeTargetName, type ResolvedDirectTarget } from "../relay/direct-target";

export const JOINED_CHAT_LOOKUP_MAX_PAGES = 20;
export const JOINED_CHAT_LOOKUP_MAX_CHATS = 500;
export const JOINED_CHAT_PAGE_SIZE = 100;
/** One group-name read on inbound. A miss must not stall delivery. */
export const CHAT_DISPLAY_NAME_TOKEN_TIMEOUT_MS = 1_500;
export const CHAT_DISPLAY_NAME_REQUEST_TIMEOUT_MS = 1_500;

const RAW_ID_RE = /^(ou_|oc_|om_|on_|cli_|ud_)[A-Za-z0-9_-]{3,}$/i;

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

/** GET /open-apis/im/v1/chats/:chat_id — one group's info, not the joined-chat list. */
export function isFeishuChatInfoUrl(url: string): boolean {
  return /\/open-apis\/im\/v1\/chats\/oc_[A-Za-z0-9]{4,64}(\?|$)/.test(url);
}

/**
 * A group display name safe to put on feishu.chat_name or return from feishu_list_chats.
 * Drops blanks, raw Feishu ids, and any string that contains this chat_id.
 */
export function usableChatDisplayName(value: string | undefined, chatId?: string): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.normalize("NFC").trim().replace(/\s+/g, " ");
  if (!trimmed || trimmed.length > 120) return undefined;
  if (RAW_ID_RE.test(trimmed)) return undefined;
  if (chatId && (trimmed === chatId || trimmed.includes(chatId))) return undefined;
  return trimmed;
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

export type JoinedChatNameListResult =
  | { ok: true; names: string[] }
  | {
      ok: false;
      error: Exclude<JoinedChatLookupError, "target_not_found" | "target_ambiguous">;
    };

/**
 * Current display names of groups this app has joined.
 * Same pages, caps, and permission errors as lookupJoinedChatByName.
 * Names only: chat_id and other raw ids never leave this function.
 */
export async function listJoinedChatDisplayNames(
  binding: BindingConfig,
  deps: JoinedChatLookupDeps = {}
): Promise<JoinedChatNameListResult> {
  const origin = feishuOrigin(binding.feishuDomain);
  const secret = binding.feishuAppSecret?.trim() ?? "";
  if (!origin || !APP_ID_RE.test(binding.feishuAppId) || secret.length < 8) {
    return { ok: false, error: "feishu_egress_not_configured" };
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const token = await fetchTenantToken(fetchImpl, origin, binding.feishuAppId, secret, deps.tokenTimeoutMs ?? 4_000);
  if (!token.ok) return { ok: false, error: "feishu_token_failed" };

  const names: string[] = [];
  let pageToken: string | undefined;
  let seen = 0;

  for (let page = 0; page < JOINED_CHAT_LOOKUP_MAX_PAGES; page += 1) {
    const query = new URLSearchParams({
      page_size: String(JOINED_CHAT_PAGE_SIZE),
      sort_type: "ByCreateTimeAsc",
    });
    if (pageToken) query.set("page_token", pageToken);
    const result = await chatListGet(fetchImpl, origin, token.token, query.toString(), deps.requestTimeoutMs ?? 8_000);
    if (!result.ok) {
      const error = result.error;
      if (error === "target_not_found" || error === "target_ambiguous") {
        return { ok: false, error: "feishu_api_error" };
      }
      return { ok: false, error };
    }

    for (const item of result.items) {
      const chat = readJoinedChat(item);
      if (!chat) continue;
      seen += 1;
      if (seen > JOINED_CHAT_LOOKUP_MAX_CHATS) return { ok: false, error: "feishu_chat_list_too_large" };
      const display = usableChatDisplayName(chat.name, chat.chatId);
      if (display) names.push(display);
    }

    if (!result.hasMore) return { ok: true, names };
    if (!result.pageToken) return { ok: false, error: "feishu_api_error" };
    pageToken = result.pageToken;
  }

  return { ok: false, error: "feishu_chat_list_too_large" };
}

/**
 * Read one group's current display name by chat_id.
 * Uses GET /open-apis/im/v1/chats/:chat_id (im:chat:readonly). Does not list every joined chat.
 * Any miss, permission gap, timeout, or transport failure returns no name. Callers still dispatch.
 * The result never includes chat_id, owner_id, or the tenant token.
 */
export async function lookupChatDisplayNameById(
  binding: BindingConfig,
  chatId: string,
  deps: JoinedChatLookupDeps = {}
): Promise<{ name?: string }> {
  try {
    if (!CHAT_ID_RE.test(chatId)) return {};
    const origin = feishuOrigin(binding.feishuDomain);
    const secret = binding.feishuAppSecret?.trim() ?? "";
    if (!origin || !APP_ID_RE.test(binding.feishuAppId) || secret.length < 8) return {};

    const fetchImpl = deps.fetchImpl ?? fetch;
    const token = await fetchTenantToken(
      fetchImpl,
      origin,
      binding.feishuAppId,
      secret,
      deps.tokenTimeoutMs ?? CHAT_DISPLAY_NAME_TOKEN_TIMEOUT_MS
    );
    if (!token.ok) return {};

    const response = await fetchWithTimeout(
      fetchImpl,
      `${origin}/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token.token}`,
          "Content-Type": "application/json; charset=utf-8",
        },
      },
      deps.requestTimeoutMs ?? CHAT_DISPLAY_NAME_REQUEST_TIMEOUT_MS
    );
    if (response.status === 401 || response.status === 403 || response.status === 429) return {};
    let payload: { code?: unknown; data?: unknown };
    try {
      payload = (await response.json()) as { code?: unknown; data?: unknown };
    } catch {
      return {};
    }
    if (isChatListPermissionCode(payload.code) || payload.code !== 0) return {};
    const data = (payload.data ?? {}) as { name?: unknown };
    const name = usableChatDisplayName(typeof data.name === "string" ? data.name : undefined, chatId);
    return name ? { name } : {};
  } catch {
    return {};
  }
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
