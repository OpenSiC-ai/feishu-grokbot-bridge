import type { BindingConfig } from "../config";
import { fetchTenantToken, fetchWithTimeout, feishuOrigin } from "./tenant";
import { normalizeTargetName, OPEN_ID_RE, type ResolvedDirectTarget } from "../relay/direct-target";

export const CONTACT_LOOKUP_MAX_DEPARTMENTS = 200;
export const CONTACT_LOOKUP_MAX_USERS = 2_000;
export const CONTACT_LOOKUP_MAX_CALLS = 250;
/**
 * One display-name read by open_id. These budgets belong to lookupContactUserByName.
 * A single user GET must not walk departments or count against them.
 */
export const CONTACT_DISPLAY_NAME_TOKEN_TIMEOUT_MS = 1_500;
export const CONTACT_DISPLAY_NAME_REQUEST_TIMEOUT_MS = 1_500;

const RAW_ID_RE = /^(ou_|oc_|om_|on_|cli_|ud_)[A-Za-z0-9_-]{3,}$/i;

const APP_ID_RE = /^cli_[A-Za-z0-9]{4,64}$/;
const SCOPE_PAGE_SIZE = 100;
const DEPT_PAGE_SIZE = 50;
const USER_PAGE_SIZE = 50;

export type ContactLookupError =
  | "target_not_found"
  | "target_ambiguous"
  | "feishu_contact_permission"
  | "feishu_contact_scope_too_large"
  | "feishu_token_failed"
  | "feishu_egress_not_configured"
  | "feishu_api_error";

export type ContactLookupResult = { ok: true; target: ResolvedDirectTarget } | { ok: false; error: ContactLookupError };

export type ContactLookupDeps = {
  fetchImpl?: typeof fetch;
  tokenTimeoutMs?: number;
  requestTimeoutMs?: number;
};

type ContactUser = { openId: string; name?: string; enName?: string };

export function isFeishuContactLookupUrl(url: string): boolean {
  return (
    url.includes("/open-apis/contact/v3/scopes") ||
    url.includes("/open-apis/contact/v3/users") ||
    /\/open-apis\/contact\/v3\/departments\//.test(url)
  );
}

/**
 * A display name safe to put on from_whom.name.
 * Drops blank strings, raw Feishu ids, and a prefix or ellipsis truncation of this open_id.
 */
export function usableSpeakerName(value: string | undefined, openId: string): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.normalize("NFC").trim().replace(/\s+/g, " ");
  if (!trimmed) return undefined;
  if (RAW_ID_RE.test(trimmed) || trimmed === openId || (openId && trimmed.includes(openId))) return undefined;
  const stem = trimmed.replace(/[.\u2026…*]+$/u, "");
  if ((stem.length >= 4 && openId.startsWith(stem)) || (trimmed.length >= 4 && openId.startsWith(trimmed))) {
    return undefined;
  }
  return trimmed.length > 64 ? trimmed.slice(0, 64) : trimmed;
}

/**
 * Read one contact display name by open_id.
 * Does not list scopes, departments, or the rest of the directory, and does not use
 * CONTACT_LOOKUP_MAX_CALLS / USERS / DEPARTMENTS. Any miss, permission gap, or transport
 * failure returns no name. Callers still dispatch.
 */
export async function lookupContactDisplayNameByOpenId(
  binding: BindingConfig,
  openId: string,
  deps: ContactLookupDeps = {}
): Promise<{ name?: string }> {
  try {
    if (!OPEN_ID_RE.test(openId)) return {};
    const origin = feishuOrigin(binding.feishuDomain);
    const secret = binding.feishuAppSecret?.trim() ?? "";
    if (!origin || !APP_ID_RE.test(binding.feishuAppId) || secret.length < 8) return {};

    const fetchImpl = deps.fetchImpl ?? fetch;
    const token = await fetchTenantToken(
      fetchImpl,
      origin,
      binding.feishuAppId,
      secret,
      deps.tokenTimeoutMs ?? CONTACT_DISPLAY_NAME_TOKEN_TIMEOUT_MS
    );
    if (!token.ok) return {};

    const query = new URLSearchParams({ user_id_type: "open_id" });
    const response = await fetchWithTimeout(
      fetchImpl,
      `${origin}/open-apis/contact/v3/users/${encodeURIComponent(openId)}?${query.toString()}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token.token}`,
          "Content-Type": "application/json; charset=utf-8",
        },
      },
      deps.requestTimeoutMs ?? CONTACT_DISPLAY_NAME_REQUEST_TIMEOUT_MS
    );
    if (response.status === 401 || response.status === 403 || response.status === 429) return {};
    let payload: { code?: unknown; data?: unknown };
    try {
      payload = (await response.json()) as { code?: unknown; data?: unknown };
    } catch {
      return {};
    }
    if (isContactPermissionCode(payload.code) || payload.code !== 0) return {};
    const data = (payload.data ?? {}) as { user?: unknown };
    const user = readContactUser(data.user ?? payload.data);
    if (!user || user.openId !== openId) return {};
    const name = usableSpeakerName(user.name, openId) ?? usableSpeakerName(user.enName, openId);
    return name ? { name } : {};
  } catch {
    return {};
  }
}

export async function lookupContactUserByName(
  binding: BindingConfig,
  displayName: string,
  deps: ContactLookupDeps = {}
): Promise<ContactLookupResult> {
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

  const session = new ContactSession(origin, token.token, fetchImpl, deps.requestTimeoutMs ?? 8_000);
  try {
    const scope = await session.loadScope();
    if (!scope.ok) return scope;

    const matches = new Map<string, ResolvedDirectTarget>();
    const consider = (user: ContactUser): ContactLookupResult | undefined => {
      if (!OPEN_ID_RE.test(user.openId)) return undefined;
      const names = [user.name, user.enName].filter((value): value is string => Boolean(value));
      if (!names.some((value) => normalizeTargetName(value) === wanted)) return undefined;
      matches.set(user.openId, { kind: "p2p", receiveIdType: "open_id", receiveId: user.openId });
      if (matches.size > 1) return { ok: false, error: "target_ambiguous" };
      return undefined;
    };

    for (const openId of scope.userIds) {
      if (session.seenUser(openId)) continue;
      const user = await session.getUser(openId);
      if (!user.ok) return user;
      if (!user.user) continue;
      const early = consider(user.user);
      if (early) return early;
    }

    // 范围为全部成员时，scopes 只给出根下一级部门和根直属用户。
    // 官方建议再取部门 0 的子部门（fetch_child=true）和直属用户；若无全员范围，权限错误视为未开通并忽略。
    const rootChildren = await session.listChildrenPage("0", true, { optionalPermission: true });
    if (!rootChildren.ok && rootChildren.error === "feishu_contact_scope_too_large") return rootChildren;
    const expanded = await session.expandDepartments(scope.departmentIds);
    if (!expanded.ok) return expanded;
    const departmentIds = uniqueStrings([
      ...expanded.ids,
      ...((rootChildren.ok && rootChildren.ids) || []),
    ]);

    const rootUsers = await session.usersInDepartment("0", { optionalPermission: true });
    if (!rootUsers.ok) {
      if (rootUsers.error === "feishu_contact_scope_too_large") return rootUsers;
    } else {
      for (const user of rootUsers.users) {
        const early = consider(user);
        if (early) return early;
      }
    }

    for (const departmentId of departmentIds) {
      if (departmentId === "0") continue;
      const users = await session.usersInDepartment(departmentId);
      if (!users.ok) return users;
      for (const user of users.users) {
        const early = consider(user);
        if (early) return early;
      }
    }
    if (matches.size === 1) return { ok: true, target: [...matches.values()][0]! };
    return { ok: false, error: "target_not_found" };
  } catch (error) {
    if (error instanceof ContactLimitError) return { ok: false, error: error.error };
    throw error;
  }
}

class ContactLimitError extends Error {
  constructor(readonly error: "feishu_contact_scope_too_large") {
    super(error);
  }
}

class ContactSession {
  private calls = 0;
  private usersSeen = 0;
  private readonly seenUsers = new Set<string>();

  constructor(
    private readonly origin: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch,
    private readonly timeoutMs: number
  ) {}

  seenUser(openId: string): boolean {
    return this.seenUsers.has(openId);
  }

  async loadScope(): Promise<
    { ok: true; userIds: string[]; departmentIds: string[] } | { ok: false; error: ContactLookupError }
  > {
    const userIds: string[] = [];
    const departmentIds: string[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const query = new URLSearchParams({
        user_id_type: "open_id",
        department_id_type: "open_department_id",
        page_size: String(SCOPE_PAGE_SIZE),
      });
      if (pageToken) query.set("page_token", pageToken);
      const result = await this.get(`/open-apis/contact/v3/scopes?${query.toString()}`);
      if (!result.ok) return result;
      const data = (result.data ?? {}) as {
        user_ids?: unknown;
        department_ids?: unknown;
        has_more?: unknown;
        page_token?: unknown;
      };
      userIds.push(...stringList(data.user_ids));
      departmentIds.push(...stringList(data.department_ids));
      if (data.has_more !== true) {
        return { ok: true, userIds: uniqueStrings(userIds), departmentIds: uniqueStrings(departmentIds) };
      }
      if (typeof data.page_token !== "string" || !data.page_token) return { ok: false, error: "feishu_api_error" };
      pageToken = data.page_token;
    }
    return { ok: false, error: "feishu_contact_scope_too_large" };
  }

  async expandDepartments(
    seedIds: string[]
  ): Promise<{ ok: true; ids: string[] } | { ok: false; error: ContactLookupError }> {
    const ids = uniqueStrings(seedIds);
    if (ids.length > CONTACT_LOOKUP_MAX_DEPARTMENTS) return { ok: false, error: "feishu_contact_scope_too_large" };
    const extra: string[] = [];
    const already = new Set(ids);
    for (const seed of ids) {
      const recursive = await this.listChildrenPage(seed, true);
      if (recursive.ok) {
        for (const child of recursive.ids) {
          if (already.has(child)) continue;
          if (ids.length + extra.length >= CONTACT_LOOKUP_MAX_DEPARTMENTS) {
            return { ok: false, error: "feishu_contact_scope_too_large" };
          }
          already.add(child);
          extra.push(child);
        }
        continue;
      }
      if (recursive.error !== "feishu_api_error") return recursive;
      // 超大部门可能禁止 fetch_child=true（43010）。改为逐层拉取。
      const queue = [seed];
      const seen = new Set([seed]);
      while (queue.length) {
        const current = queue.shift()!;
        const shallow = await this.listChildrenPage(current, false);
        if (!shallow.ok) return shallow;
        for (const child of shallow.ids) {
          if (seen.has(child)) continue;
          seen.add(child);
          if (ids.length + extra.length >= CONTACT_LOOKUP_MAX_DEPARTMENTS) {
            return { ok: false, error: "feishu_contact_scope_too_large" };
          }
          extra.push(child);
          queue.push(child);
        }
      }
    }
    return { ok: true, ids: uniqueStrings([...ids, ...extra]) };
  }

  async listChildrenPage(
    departmentId: string,
    fetchChild: boolean,
    opts: { optionalPermission?: boolean } = {}
  ): Promise<{ ok: true; ids: string[]; usedOptionalSuccess?: boolean } | { ok: false; error: ContactLookupError }> {
    const ids: string[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 40; page += 1) {
      const query = new URLSearchParams({
        department_id_type: "open_department_id",
        fetch_child: fetchChild ? "true" : "false",
        page_size: String(DEPT_PAGE_SIZE),
      });
      if (pageToken) query.set("page_token", pageToken);
      const path = `/open-apis/contact/v3/departments/${encodeURIComponent(departmentId)}/children?${query.toString()}`;
      const result = await this.get(path, opts);
      if (!result.ok) return result;
      if (result.skipped) return { ok: true, ids: [], usedOptionalSuccess: false };
      const data = (result.data ?? {}) as { items?: unknown; has_more?: unknown; page_token?: unknown };
      for (const item of arrayOf(data.items)) {
        const row = item as { open_department_id?: unknown; department_id?: unknown };
        const id = typeof row.open_department_id === "string" ? row.open_department_id : undefined;
        if (id) ids.push(id);
      }
      if (data.has_more !== true) return { ok: true, ids: uniqueStrings(ids), usedOptionalSuccess: true };
      if (typeof data.page_token !== "string" || !data.page_token) return { ok: false, error: "feishu_api_error" };
      pageToken = data.page_token;
    }
    return { ok: false, error: "feishu_contact_scope_too_large" };
  }

  async usersInDepartment(
    departmentId: string,
    opts: { optionalPermission?: boolean } = {}
  ): Promise<{ ok: true; users: ContactUser[] } | { ok: false; error: ContactLookupError }> {
    const users: ContactUser[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 40; page += 1) {
      const query = new URLSearchParams({
        user_id_type: "open_id",
        department_id_type: "open_department_id",
        department_id: departmentId,
        page_size: String(USER_PAGE_SIZE),
      });
      if (pageToken) query.set("page_token", pageToken);
      const result = await this.get(`/open-apis/contact/v3/users/find_by_department?${query.toString()}`, opts);
      if (!result.ok) return result;
      if (result.skipped) return { ok: true, users: [] };
      const data = (result.data ?? {}) as { items?: unknown; has_more?: unknown; page_token?: unknown };
      for (const item of arrayOf(data.items)) {
        const user = readContactUser(item);
        if (!user || this.seenUsers.has(user.openId)) continue;
        this.markUser(user.openId);
        users.push(user);
      }
      if (data.has_more !== true) return { ok: true, users };
      if (typeof data.page_token !== "string" || !data.page_token) return { ok: false, error: "feishu_api_error" };
      pageToken = data.page_token;
    }
    return { ok: false, error: "feishu_contact_scope_too_large" };
  }

  async getUser(
    openId: string
  ): Promise<
    | { ok: true; user?: ContactUser }
    | { ok: false; error: ContactLookupError }
  > {
    if (this.seenUsers.has(openId)) return { ok: true };
    this.markUser(openId);
    const query = new URLSearchParams({ user_id_type: "open_id" });
    const result = await this.get(`/open-apis/contact/v3/users/${encodeURIComponent(openId)}?${query.toString()}`);
    if (!result.ok) return result;
    const data = (result.data ?? {}) as { user?: unknown };
    const user = readContactUser(data.user ?? result.data);
    return { ok: true, user };
  }

  private markUser(openId: string): void {
    if (this.seenUsers.has(openId)) return;
    this.seenUsers.add(openId);
    this.usersSeen += 1;
    if (this.usersSeen > CONTACT_LOOKUP_MAX_USERS) throw new ContactLimitError("feishu_contact_scope_too_large");
  }

  private async get(
    path: string,
    opts: { optionalPermission?: boolean } = {}
  ): Promise<{ ok: true; data?: unknown; skipped?: boolean } | { ok: false; error: ContactLookupError }> {
    this.calls += 1;
    if (this.calls > CONTACT_LOOKUP_MAX_CALLS) return { ok: false, error: "feishu_contact_scope_too_large" };
    let response: Response;
    try {
      response = await fetchWithTimeout(
        this.fetchImpl,
        `${this.origin}${path}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${this.token}`,
            "Content-Type": "application/json; charset=utf-8",
          },
        },
        this.timeoutMs
      );
    } catch {
      return { ok: false, error: "feishu_api_error" };
    }
    if (response.status === 401 || response.status === 403) {
      if (opts.optionalPermission) return { ok: true, skipped: true };
      return { ok: false, error: "feishu_contact_permission" };
    }
    if (response.status === 429) return { ok: false, error: "feishu_api_error" };
    let payload: { code?: unknown; data?: unknown };
    try {
      payload = (await response.json()) as { code?: unknown; data?: unknown };
    } catch {
      return { ok: false, error: "feishu_api_error" };
    }
    if (isContactPermissionCode(payload.code) || isContactPermissionCode(response.status)) {
      if (opts.optionalPermission) return { ok: true, skipped: true };
      return { ok: false, error: "feishu_contact_permission" };
    }
    if (payload.code === 43010) return { ok: false, error: "feishu_api_error" };
    if (payload.code !== 0) return { ok: false, error: "feishu_api_error" };
    return { ok: true, data: payload.data };
  }
}

function readContactUser(value: unknown): ContactUser | undefined {
  if (!value || typeof value !== "object") return undefined;
  const wrapped = value as { user?: unknown; open_id?: unknown };
  if (wrapped.user && typeof wrapped.user === "object" && typeof wrapped.open_id !== "string") {
    return readContactUser(wrapped.user);
  }
  const row = value as { open_id?: unknown; name?: unknown; en_name?: unknown; status?: unknown };
  if (typeof row.open_id !== "string" || !OPEN_ID_RE.test(row.open_id)) return undefined;
  if (isInactiveUser(row.status)) return undefined;
  return {
    openId: row.open_id,
    name: typeof row.name === "string" ? row.name : undefined,
    enName: typeof row.en_name === "string" ? row.en_name : undefined,
  };
}

function isInactiveUser(status: unknown): boolean {
  if (!status || typeof status !== "object") return false;
  const row = status as { is_resigned?: unknown; is_exited?: unknown; is_unjoin?: unknown };
  return row.is_resigned === true || row.is_exited === true || row.is_unjoin === true;
}

function isContactPermissionCode(code: unknown): boolean {
  return (
    code === 40004 ||
    code === 40014 ||
    code === 99991663 ||
    code === 99991672 ||
    code === 41050
  );
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}
