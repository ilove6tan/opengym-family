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

// 第一段的接口都很小，預設 64 KiB 擋亂送；同步上傳用原版上限 5 MiB（MAX_SYNC_BODY）
const MAX_BODY = 64 * 1024;
export const MAX_SYNC_BODY = 5 * 1024 * 1024;

// 原版 gunzipBody：解壓後超過上限回 413，壞掉的壓縮檔回 400 invalid gzip
async function gunzip(buf, max) {
  let reader;
  try {
    reader = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    const parts = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) { reader.cancel().catch(() => {}); throw new HttpError(413, 'body too large'); }
      parts.push(value);
    }
    return new TextDecoder().decode(await new Blob(parts).arrayBuffer());
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, 'invalid gzip');
  }
}

export async function readBody(req, { max = MAX_BODY, gzip = false } = {}) {
  const buf = await req.arrayBuffer();
  if (buf.byteLength > max) throw new HttpError(413, 'body too large');
  if (!buf.byteLength) return {};
  // 原版：有內容就一定要標明是 JSON。表單和 no-cors 能送的格式不用預檢，不擋的話別的網站可以用表單把你登入成攻擊者的帳號
  if (!/^application\/json\s*(;|$)/i.test(req.headers.get('content-type') || '')) {
    throw new HttpError(415, 'content-type must be application/json');
  }
  let raw;
  const enc = (req.headers.get('content-encoding') || '').trim().toLowerCase();
  if (gzip && enc === 'gzip') raw = await gunzip(buf, max);
  else if (gzip && enc && enc !== 'identity') throw new HttpError(415, 'content-encoding must be gzip or none');
  else raw = new TextDecoder().decode(buf);
  let v;
  try { v = JSON.parse(raw); } catch { throw new HttpError(400, 'invalid json'); }
  // 原版：null、字串、數字、陣列也算格式錯
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'invalid json');
  return v;
}

export const text = v => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
