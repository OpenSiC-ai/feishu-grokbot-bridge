const FEISHU_ORIGINS = new Set(["https://open.feishu.cn", "https://open.larksuite.com"]);

export function feishuOrigin(domain: string | undefined): string | undefined {
  const origin = (domain ?? "").trim().replace(/\/+$/, "");
  if (FEISHU_ORIGINS.has(origin)) return origin;
  try {
    const url = new URL(origin);
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    if (url.protocol === "http:" && loopback && url.port) return url.origin;
  } catch {
    return undefined;
  }
  return undefined;
}

/** Each live call requests a new tenant token. There is no token cache. */
export async function fetchTenantToken(
  fetchImpl: typeof fetch,
  origin: string,
  appId: string,
  appSecret: string,
  timeoutMs: number
): Promise<{ ok: true; token: string } | { ok: false }> {
  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetchImpl,
      `${origin}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      },
      timeoutMs
    );
  } catch {
    return { ok: false };
  }
  if (!response.ok) return { ok: false };
  try {
    const payload = (await response.json()) as { code?: unknown; tenant_access_token?: unknown };
    if (payload.code !== 0 || typeof payload.tenant_access_token !== "string" || !payload.tenant_access_token) {
      return { ok: false };
    }
    return { ok: true, token: payload.tenant_access_token };
  } catch {
    return { ok: false };
  }
}

export async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
