// A8 準備：註冊一個帳號、登入兩次（兩支「手機」），兩個登入憑證存檔不印
import fs from 'node:fs';
import { FakePasskey } from '../fake-passkey.mjs';
const BASE = 'http://localhost:8796';
const key = new FakePasskey({ rpId: 'localhost', origin: BASE });
async function call(method, p, body, jar) {
  const h = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...(jar ? { cookie: jar } : {}) };
  const r = await fetch(BASE + p, { method, headers: h, body: JSON.stringify(body) });
  let sid = null;
  for (const c of r.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); if (k === 'gymsid' && v) sid = v; }
  return { status: r.status, body: await r.json().catch(() => null), sid };
}
const o = await call('POST', '/api/register/options', { name: 'Charlie' });
const reg = await call('POST', '/api/register/verify', { cid: o.body.cid, credential: key.register(o.body.options) });
console.log('註冊', reg.status);
const sids = [];
for (let i = 0; i < 2; i++) {
  const lo = await call('POST', '/api/login/options', {});
  const lv = await call('POST', '/api/login/verify', { cid: lo.body.cid, credential: key.login(lo.body.options) });
  console.log('登入', i + 1, lv.status, lv.sid ? '拿到憑證' : '沒拿到');
  sids.push(lv.sid);
}
fs.writeFileSync(new URL('./cookies.json', import.meta.url), JSON.stringify(sids));
