export function authorizeBearer(request: Request, expected: string): boolean {
  const auth = request.headers.get("authorization") ?? "";
  return auth === `Bearer ${expected}`;
}

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}