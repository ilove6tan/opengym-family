// 兩條「不要拿舊的蓋掉新的」規則（原版一次只處理一個請求不會撞；Cloudflare 上兩個請求可以同時跑）
//   1. 金鑰寫回只更新讀的時候還在的那筆：中間被收回（刪掉）就維持刪掉，不會被換新卡寫回來（B04-R11）
//   2. 排程只在「判斷完、沒出錯、一封都沒寄」才記「不用寄」：出錯時不記，下一分鐘照樣重判（B08-R2、D31）
// 防什麼：收回的金鑰復活還能讀資料；資料庫偶爾出錯一次，整段提醒時段都被跳過、那天的提醒漏寄
// 抓不到什麼：兩個請求在 Cloudflare 上真的同時跑的時間差（這裡用「讀完、別人改、再寫回」的順序模擬）
process.env.TZ = 'UTC';
const { newD1 } = await import('./d1-shim.mjs');
const { tokensOf } = await import('../src/store/tokens.js');
const { runTick } = await import('../src/push/ticks.js');
const { docToRows } = await import('../../shared/sync-rows.js');
const { commitDelta } = await import('../src/sync/commit.js');
const { writeDoc } = await import('../src/store/docs.js');
const { MemStore } = await import('./gen.mjs');

let pass = 0, fail = 0;
const check = (name, ok, why = '') => { ok ? pass++ : fail++; if (!ok || process.env.VERBOSE) console.log(`${ok ? '通過' : '失敗'}  ${name}${ok ? '' : '\n      ' + why}`); };

// ---------- 1. 金鑰 ----------
{
  const db = newD1();
  const row = { id: 't1', userId: 'u1', h: 'hash1', name: 'Claude', scopes: { workouts: 'view' }, created: 1, connector: true };
  db.sqlite.prepare('INSERT INTO api_tokens (id, user_id, hash, exp, data) VALUES (?, ?, ?, ?, ?)').run('t1', 'u1', 'hash1', null, JSON.stringify(row));
  // 換新卡：先讀
  const t = await tokensOf(db, 'u1');
  // 同時另一個請求收回（刪掉）
  db.sqlite.prepare('DELETE FROM api_tokens WHERE id = ?').run('t1');
  // 換新卡算完寫回（換了雜湊）
  t.box.apiTokens[0] = { ...t.box.apiTokens[0], h: 'hash2', used: 2 };
  await db.batch(t.stmts());
  const n = db.sqlite.prepare('SELECT COUNT(*) AS n FROM api_tokens').get().n;
  check('換新卡寫回時那筆已被收回：維持刪掉、不復活', n === 0, `還剩 ${n} 筆`);
  // 正常情況：新發的照樣新增、沒被動到的照樣更新
  const t2 = await tokensOf(db, 'u1');
  t2.box.apiTokens.push({ ...row, id: 't2', h: 'hash3' });
  await db.batch(t2.stmts());
  const t3 = await tokensOf(db, 'u1');
  t3.box.apiTokens[0] = { ...t3.box.apiTokens[0], used: 9 };
  await db.batch(t3.stmts());
  const got = db.sqlite.prepare('SELECT data FROM api_tokens WHERE id = ?').get('t2');
  check('新發的金鑰照樣新增、之後照樣更新', got && JSON.parse(got.data).used === 9, got?.data);
}

// ---------- 2. 排程記號 ----------
{
  const db = newD1();
  const now = Date.now();
  const hhmm = new Date(now).toISOString().slice(11, 16);
  db.sqlite.prepare('INSERT INTO users (id, name, disabled, created, data) VALUES (?, ?, 0, ?, ?)').run('u1', 'u1', '2026-01-01', '{}');
  db.sqlite.prepare('INSERT INTO push_subs (endpoint, user_id, data) VALUES (?, ?, ?)').run('https://web.push.apple.com/u1', 'u1', '{}');
  // 課表提醒設在「現在」（UTC），時段開著
  const S = { reminder: { on: true, time: hhmm, tz: 'UTC', nudge: false }, routines: [], workouts: [] };
  const first = docToRows(structuredClone(S));
  const r0 = await commitDelta(new MemStore(), { baseRev: 0, stamped: true, keys: first.keys, put: [...first.rows.values()].map(r => [r.p, r.k, r.text]), del: [] }, { now, newWid: 'w0' });
  await writeDoc(db, 'u1', null, r0.writes, now);
  const mark = () => JSON.parse(db.sqlite.prepare('SELECT data FROM users WHERE id = ?').get('u1').data).tickQuiet;
  let calls = 0;
  await runTick({ DB: db }, { runUser: async () => { calls++; return -1; } });
  check('判斷途中出錯：不記「不用寄」', mark() === undefined, `記號 ${mark()}`);
  await runTick({ DB: db }, { runUser: async () => { calls++; return Object.assign([], { failed: true }); } });
  check('出錯（直接呼叫的清單帶 failed）：不記', mark() === undefined, `記號 ${mark()}`);
  check('出錯後下一分鐘照樣重判', calls === 2, `叫了 ${calls} 次`);
  await runTick({ DB: db }, { runUser: async () => { calls++; return 0; } });
  check('沒出錯、一封都沒寄：記下記號', typeof mark() === 'string', `記號 ${mark()}`);
  await runTick({ DB: db }, { runUser: async () => { calls++; return 0; } });
  check('記號沒變：下一分鐘跳過不讀', calls === 3, `叫了 ${calls} 次`);
}

console.log(`不拿舊的蓋新的 ${pass + fail} 項，通過 ${pass}，失敗 ${fail}`);
process.exit(fail ? 1 : 0);
