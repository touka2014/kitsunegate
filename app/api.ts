const API_BASE = '/api';

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set('Content-Type', 'application/json');
  const url = new URL(`${API_BASE}${path}`, window.location.origin);
  const response = await fetch(url, {
    ...init,
    headers,
  });
  const body = (await response.json().catch(() => null)) as {
    error?: string;
  } | null;
  if (!response.ok || body === null)
    throw new Error(body?.error || `请求失败 (${response.status})`);
  return body as T;
}
