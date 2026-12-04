// 暫時：Charlie 用第一張碼註冊（管理員），再發一張給媽
import { FakePasskey } from '../fake-passkey.mjs';
const BASE = 'http://localhost:8814';
const jar = {};
async function call(method, p, body) {
  const h = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...(jar.c ? { cookie: jar.c } : {}) };
  const r = await fetch(BASE + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  for (const c of r.headers.getSetCookie()) { const [pair] = c.split(';'); if (pair.startsWith('gymsid=')) jar.c = pair; }
  return { status: r.status, body: await r.json().catch(() => null) };
}
const key = new FakePasskey({ rpId: 'localhost', origin: BASE });
const o = await call('POST', '/api/register/options', { name: 'Charlie', code: 'FIRSTCODE0000001' });

const v = await call('POST', '/api/register/verify', { cid: o.body.cid, credential: key.register(o.body.options) });

const inv = await call('POST', '/api/admin/invites/new', { note: '媽' });
console.log(inv.body.invite.code + ' ' + jar.c.split('=')[1]);
