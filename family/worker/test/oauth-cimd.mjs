// 第 6 段：用網址當 client_id 的連線（CIMD，Claude 和 ChatGPT 偏好這種，不先註冊）
// 原版到網路上抓那份說明文件（oauth.js resolveCimd 預設用 node:https）；這裡改用 Cloudflare 的 fetch（routes/oauth.js fetchDoc）
// 劇本（compare-f）沒跑這條：原版要連外網。這裡換掉 fetch，看抓到各種文件時的反應跟原版規則一樣
// 防什麼：抓文件那段寫錯（跟轉址、沒限大小、逾時沒擋），Claude 連線時卡住或被導去別的地方
// 抓不到什麼：Claude 真正的文件長什麼樣（臨時站實測，A6）
import { newD1 } from './d1-shim.mjs';
import { oauthRoutes } from '../src/routes/oauth.js';
import { _clearCimdCache } from '../../../api/oauth.js';

let pass = 0, fail = 0;
const check = (name, ok, why = '') => { ok ? pass++ : fail++; if (!ok || process.env.VERBOSE) console.log(`${ok ? '通過' : '失敗'}  ${name}${ok ? '' : '\n      ' + why}`); };
const cfg = { ORIGIN: 'https://gym.example', API_TOKENS: true, MCP: true };
const db = newD1();
const ID = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const CB = 'https://claude.ai/api/mcp/auth_callback';
const doc = (extra = {}) => ({ client_id: ID, client_name: 'Claude', redirect_uris: [CB], grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none', ...extra });
const seen = [];
const realFetch = globalThis.fetch;
function serve(fn) { globalThis.fetch = async (url, init) => { seen.push({ url: String(url), init }); return fn(url, init); }; }
const authorize = async (q = {}) => {
  _clearCimdCache();
  const p = new URLSearchParams({ response_type: 'code', client_id: ID, redirect_uri: CB, code_challenge: 'A'.repeat(43), code_challenge_method: 'S256', state: 's', ...q });
  return oauthRoutes['GET /api/oauth/authorize']({ cfg, db, req: new Request('https://gym.example/api/oauth/authorize?' + p, { headers: { 'cf-connecting-ip': '1.2.3.4' } }) });
};

serve(() => new Response(JSON.stringify(doc()), { status: 200 }));
let r = await authorize();
check('文件正確：轉到同意頁', r.status === 302 && /\/#\/connect\/[A-Za-z0-9_-]{24}$/.test(r.headers.get('location')), r.status + ' ' + r.headers.get('location'));
check('抓的時候：不跟轉址、5 秒逾時、要 JSON', seen.at(-1).url === ID && seen.at(-1).init.redirect === 'manual' && !!seen.at(-1).init.signal && seen.at(-1).init.headers.Accept === 'application/json');
const id = r.headers.get('location').split('/#/connect/')[1];
const parked = db.sqlite.prepare("SELECT data FROM oauth_parked WHERE k = ?").get('r:' + id);
check('等同意的請求記成 Claude（原版 assistantOf 看 CIMD 網址）', parked && JSON.parse(parked.data).assistant === 'claude' && JSON.parse(parked.data).refresh === true, parked?.data);

serve(() => new Response(JSON.stringify(doc({ client_id: 'https://evil.example/x' })), { status: 200 }));
r = await authorize();
check('文件說的 client_id 不是它自己：擋', r.status === 400 && (await r.text()).includes('does not name itself'));

serve(() => new Response(JSON.stringify(doc({ junk: 'x'.repeat(6000) })), { status: 200 }));
r = await authorize();
check('文件超過 5 KB：擋', r.status === 400 && (await r.text()).includes('larger than 5 KB'));

serve(() => new Response(null, { status: 301, headers: { location: 'https://evil.example/doc' } }));
r = await authorize();
check('文件網址轉址：不跟、擋', r.status === 400 && (await r.text()).includes('HTTP 301') && seen.at(-1).url === ID);

serve(() => new Response('<html>', { status: 200 }));
r = await authorize();
check('不是 JSON：擋', r.status === 400 && (await r.text()).includes('not JSON'));

serve(() => { throw new TypeError('network'); });
r = await authorize();
check('連不上：擋、說抓不到', r.status === 400 && (await r.text()).includes('could not be fetched'));

serve(() => new Response(JSON.stringify(doc()), { status: 200 }));
r = await authorize({ redirect_uri: 'https://evil.example/cb' });
check('回跳網址不是文件裡的：擋（不轉過去）', r.status === 400 && !r.headers.get('location'));
seen.length = 0;
r = await authorize({ client_id: 'https://localhost/doc' });
check('client_id 是本機網址：不算 CIMD、不去抓', r.status === 400 && seen.length === 0);

globalThis.fetch = realFetch;
console.log(`CIMD 連線 ${pass + fail} 項，通過 ${pass}，失敗 ${fail}`);
process.exit(fail ? 1 : 0);
