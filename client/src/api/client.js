export class ApiError extends Error {
  constructor(status, code, message, data = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

const TAB_ID_KEY = 'aws_treasure_hunt_tab_id';

export function getOrCreateTabId() {
  let tabId = sessionStorage.getItem(TAB_ID_KEY);
  if (!tabId) {
    tabId =
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `tab-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    sessionStorage.setItem(TAB_ID_KEY, tabId);
  }
  return tabId;
}

export async function apiFetch(path, { method = 'GET', body, includeTabId = false, keepalive = false, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  if (includeTabId) {
    reqHeaders['X-Tab-Id'] = getOrCreateTabId();
  }
  if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
  }

  const res = await fetch(path, {
    method,
    credentials: 'include',
    keepalive,
    headers: reqHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const contentType = res.headers.get('content-type') || '';
  const payload = contentType.includes('application/json') ? await res.json() : await res.text();

  if (!res.ok) {
    const code = typeof payload === 'object' && payload?.error ? payload.error : 'REQUEST_FAILED';
    const message =
      typeof payload === 'object' && payload?.message
        ? payload.message
        : `Request failed with status ${res.status}`;
    throw new ApiError(res.status, code, message, typeof payload === 'object' ? payload : {});
  }

  return payload;
}
