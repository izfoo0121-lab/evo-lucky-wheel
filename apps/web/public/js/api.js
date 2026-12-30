// Same-origin API client (Pages Function proxies /api/* -> Worker with zero origin IP leak)
export function getApiBase() {
  if (window.__API_BASE__) return window.__API_BASE__;
  return '';
}

export async function apiRequest(path, options = {}) {
  const { method = 'GET', body, token, headers = {} } = options;
  const reqHeaders = {
    ...headers,
  };
  if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
  }
  if (token) {
    reqHeaders['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(`${getApiBase()}${path}`, {
    method,
    headers: reqHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error?.message || `Request failed (${res.status})`);
    err.code = data?.error?.code || 'HTTP_ERROR';
    err.status = res.status;
    throw err;
  }
  return data;
}

export function formatMoneyCents(cents) {
  return `$${(Number(cents || 0) / 100).toFixed(2)}`;
}

export function formatDateTime(tsSeconds) {
  if (!tsSeconds) return '-';
  return new Date(tsSeconds * 1000).toLocaleString();
}
