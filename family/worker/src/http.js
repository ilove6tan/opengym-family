// 回應和讀取請求的小工具，對應原版 server.js 的 json()、readBody()、text()、HttpError
export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function json(code, obj, extraHeaders) {
  const h = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  for (const [k, v] of Object.entries(extraHeaders || {})) {
    // Set-Cookie 可能有好幾個，原版傳陣列
    if (Array.isArray(v)) v.forEach(x => h.append(k, x)); else h.set(k, v);
  }
  return new Response(JSON.stringify(obj), { status: code, headers: h });
}

// 原版上限 5 MiB；第一段的接口都很小，先用 64 KiB 擋亂送
const MAX_BODY = 64 * 1024;
export async function readBody(req) {
  const raw = await req.text();
  if (raw.length > MAX_BODY) throw new HttpError(413, 'body too large');
  if (!raw) return {};
  // 原版：有內容就一定要標明是 JSON。表單和 no-cors 能送的格式不用預檢，不擋的話別的網站可以用表單把你登入成攻擊者的帳號
  if (!/^application\/json\s*(;|$)/i.test(req.headers.get('content-type') || '')) {
    throw new HttpError(415, 'content-type must be application/json');
  }
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : {};
  } catch { throw new HttpError(400, 'invalid json'); }
}

export const text = v => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
