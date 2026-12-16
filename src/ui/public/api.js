// The UI's only way to the server: the /ui/api/v1 mirror of the REST API (same routes and replies as /api/v1),
// plus GET /ui/me. Identity comes from the sign-in proxy (cookies); no token is ever handled here.

export const API_BASE = '/ui/api/v1';

export class ApiError extends Error {
  /** `code` is the API's error code (or http_<status>); `sessionExpired` = the proxy refused us: reload. */
  constructor(status, code, message, sessionExpired = false, requestId = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.sessionExpired = sessionExpired;
    /** The server's X-Request-Id of the failed call: shown with the error, finds its log lines. */
    this.requestId = requestId;
  }
}

async function call(url, method = 'GET', body) {
  const headers = { Accept: 'application/json' };
  const init = {
    method,
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
    // An expired proxy session answers with a redirect to the login page: do not follow it, say "reload"
    redirect: 'manual',
    // The page itself sends no Referer anywhere (Referrer-Policy: no-referrer); for our own requests the Origin must
    // be the real one, which the server's cross-site check compares with MAILMANAGER_PUBLIC_URL
    referrerPolicy: 'same-origin',
  };
  if (method !== 'GET') {
    headers['X-Requested-With'] = 'mailmanager-ui';
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
  }
  let res;
  try {
    res = await fetch(url, init);
  } catch {
    throw new ApiError(0, 'network', 'The server cannot be reached.');
  }
  if (res.type === 'opaqueredirect' || res.status === 0) throw new ApiError(0, 'session_expired', 'Session expired — reload.', true);
  let data = null;
  if ((res.headers.get('content-type') || '').includes('application/json')) {
    try { data = await res.json(); } catch { data = null; }
  }
  if (!res.ok) {
    const own = data && typeof data.error === 'string';
    const rid = own && typeof data.request_id === 'string' ? data.request_id : res.headers.get('x-request-id');
    // 401 from anyone, or a 403 that is not one of our JSON errors, comes from the sign-in proxy
    if (res.status === 401 || (res.status === 403 && !own)) throw new ApiError(res.status, own ? data.error : 'session_expired', 'Session expired — reload.', true);
    throw new ApiError(res.status, own ? data.error : `http_${res.status}`, own && typeof data.message === 'string' ? data.message : `HTTP ${res.status}`, false, rid);
  }
  return data;
}

export const api = {
  get: path => call(API_BASE + path),
  post: (path, body) => call(API_BASE + path, 'POST', body ?? {}),
  patch: (path, body) => call(API_BASE + path, 'PATCH', body),
  del: path => call(API_BASE + path, 'DELETE'),
  me: () => call('/ui/me'),
};

/** A download link target (GET; the server answers Content-Disposition: attachment, octet-stream / rfc822). */
export function downloadUrl(path) {
  return API_BASE + path;
}

/** '/accounts/<id>' with the id encoded. */
export function accountPath(id, rest = '') {
  return `/accounts/${encodeURIComponent(id)}${rest}`;
}

export function query(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
}
