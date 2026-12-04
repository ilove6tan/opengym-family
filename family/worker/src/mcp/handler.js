// /mcp：AI 助理連接器的櫃台（第 6 段）
// 原版是另一台伺服器（mcp/src/http.js，docker 的 mcp 容器），每次工具呼叫透過網路問主程式的 /api/token/*。
// 這裡放進同一個 Cloudflare 程式：工具、說明、權限全用原版 mcp/src 的檔，只換兩件事：
//   1. 收請求用官方套件給 Cloudflare 這類環境的版本（WebStandardStreamableHTTPServerTransport），原版用 Node 版
//   2. 原版工具「問主程式」的那一步（fetch 到 /api/token/*）不出網路，直接交給本程式的接口處理（下面 inProcess）
//      所以金鑰檢查、範圍、寫入規則、次數限制跟直接打 /api/token/* 完全同一套
// 防什麼：照抄原版 16 個工具時抄錯 → 直接 import 原檔；compare-f 拿原版 mcp 容器的回答逐字比
// 抓不到什麼：Claude 真的連不連得上（臨時站實測，A6）
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { WebStandardStreamableHTTPServerTransport } from '../../../../mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/server/webStandardStreamableHttp.js';
import { buildServer } from '../../../../mcp/src/server.js';
import { withProfile } from '../../../../mcp/src/state.js';
import { createRemoteProfile } from '../../../../mcp/src/remote.js';
import { addressOf, takeWindow } from '../store/throttle.js';

// 原版 mcp/src/http.js 的常數（那個檔 import 了 Node 的 http，不能直接 import）
export const MAX_BODY = 1024 * 1024;
const DEFAULT_SCOPE = 'workouts:view plans:apply bodyweight:view offline_access';
const TOKEN_RE = /^ogt_[A-Za-z0-9_-]{43}$/;
const REFUSED = { max: 30, windowMs: 60000 };   // 原版 refused：每個地址每分鐘 30 次被拒

// 工具裡的 fetch 改成直接交給本程式：只有在 /mcp 請求裡、而且網址是本站的才這樣，其他照常出網路
// （原版工具寫死用全域 fetch，Cloudflare 上 Worker 打自己的網址會被擋）
const current = new AsyncLocalStorage();
const realFetch = globalThis.fetch;
globalThis.fetch = function (input, init) {
  const here = current.getStore();
  if (here) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
    if (url.origin === here.origin) return here.api(new Request(url, init));
  }
  return realFetch.call(this, input, init);
};

// 原版：每把金鑰一份快取（同一段對話的工具呼叫只在版本變了才重讀整份），閒置 10 分鐘丟掉
// Cloudflare 同一台機器上的請求共用這份記憶體；換機器就重讀，結果一樣只是慢一點
const cache = new Map();
const IDLE = 10 * 60000;
function profileFor(origin, token) {
  const key = crypto.createHash('sha256').update(token).digest('hex');
  const now = Date.now();
  for (const [k, v] of cache) if (now - v.at > IDLE) cache.delete(k);
  let hit = cache.get(key);
  if (!hit) {
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    hit = { remote: createRemoteProfile({ base: origin, token }), at: now };
    cache.set(key, hit);
  }
  hit.at = now;
  return { key, remote: hit.remote };
}

const send = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
const rpcError = (status, message, headers) => send(status, { jsonrpc: '2.0', error: { code: -32000, message }, id: null }, headers);

/** ctx：{ cfg, db, req }；api(req)：本程式的接口處理（index.js handleApi） */
export async function handleMcp(ctx, api) {
  const { cfg, db, req } = ctx;
  const origin = cfg.ORIGIN.replace(/\/+$/, '');
  const unauthorized = why => rpcError(401, why, {
    'WWW-Authenticate': 'Bearer realm="openGym", error="invalid_token", error_description="sign in with openGym, or make a token in Settings, API tokens"'
      + `, resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="${DEFAULT_SCOPE}"`,
  });
  const refused = async () => {
    const wait = await takeWindow(db, 'mcpref|' + addressOf(req), REFUSED);
    return wait ? rpcError(429, 'too many refused requests, try again later', { 'Retry-After': String(wait) }) : null;
  };

  // 原版：瀏覽器從別的網站來的擋掉（DNS rebinding）；不是瀏覽器的不帶 Origin
  const o = req.headers.get('origin');
  if (o && o.replace(/\/+$/, '') !== origin) return rpcError(403, 'origin not allowed');
  if (req.method !== 'POST') return rpcError(405, 'POST only: this endpoint is stateless (no GET stream, no session to delete)', { Allow: 'POST' });

  const auth = req.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!TOKEN_RE.test(token)) {
    return await refused() || unauthorized(token ? 'that is not an openGym API token (ogt_…); a paired session is not taken here' : 'an openGym API token is needed (Authorization: Bearer ogt_…)');
  }

  let body;
  const buf = await req.arrayBuffer();
  if (buf.byteLength > MAX_BODY) return rpcError(413, 'body too large');
  try { body = JSON.parse(new TextDecoder().decode(buf)); } catch { return rpcError(400, 'invalid json'); }

  return current.run({ origin, api }, async () => {
    const { key, remote } = profileFor(origin, token);
    let me;
    try { me = await remote.me({ fresh: true }); }
    catch (e) {
      cache.delete(key);
      if (e.code === 'EAUTH') return await refused() || unauthorized('openGym did not accept this token: revoked, expired, or the profile signed out everywhere');
      if (e.code === 'ERATE') return rpcError(429, e.message, { 'Retry-After': '60' });
      return rpcError(502, 'openGym could not be reached from the MCP server');
    }
    const server = buildServer({
      scopes: me.scopes || {},
      around: async fn => { await remote.refresh(); return withProfile(remote.snapshot(), fn); },
    });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      return await transport.handleRequest(new Request(req.url, { method: 'POST', headers: req.headers }), { parsedBody: body });
    } catch (e) {
      console.error('[opengym-mcp] request failed:', e?.message || e);
      return rpcError(500, 'internal error');
    } finally {
      transport.close().catch(() => {}); server.close().catch(() => {});
    }
  });
}
