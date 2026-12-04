// 每個人一個推播盒子（Cloudflare Durable Object）：
// 1. 休息時間到（原版 server.js scheduleRestTimer／cancelRestTimer，399～428）：原版把倒數放在伺服器記憶體（setTimeout），
//    Cloudflare 沒有一直開著的伺服器；盒子裡記「每台裝置一個倒數」（最多 5 個，超過刪最舊的），鬧鐘設在最早到期的那個
// 2. 每分鐘巡一次時，這個人可能要寄提醒，就在他的盒子裡讀資料、判斷、寄出（ticks.js userTick），每人各算各的計算時間
// 原版重開伺服器會丟掉倒數；這裡盒子存在硬碟上，不會丟（比原版多保住，不算行為不同：原版註解說那是限制）
import { meteredEnv } from '../d1-meter.js';
import { configOf } from '../config.js';
import { restTimerPush } from '../../../../api/push-messages.js';
import { sendPush } from './send.js';
import { userTick } from './ticks.js';

const MAX_REST_TIMERS_PER_USER = 5;

// 用一般類別加 fetch 收訊息（不用 cloudflare:workers 的 RPC 寫法），Node 跑的檢查才載得進這支程式
export class PushBox {
  constructor(state, env) { this.ctx = state; this.env = meteredEnv(env); }
  async fetch(req) {
    const { op, args = [] } = await req.json();
    if (!['tick', 'schedule', 'cancel', 'pending'].includes(op)) return new Response('bad op', { status: 400 });
    return Response.json({ result: await this[op](...args) ?? null });
  }
  /** 每分鐘巡一次叫進來：這個人的提醒 */
  async tick(uid) {
    const cfg = configOf(this.env);
    const out = await userTick(this.env.DB, cfg, uid, { send: (u, p) => sendPush(this.env.DB, cfg, u, p, undefined, this.opts()) });
    return out.failed ? -1 : out.length;   // -1：判斷途中出錯，排程不記「不用寄」
  }
  // 檢查用：env.PUSH_FETCH 換成假的推播服務（正式環境沒有這個設定）
  opts() { return typeof this.env.PUSH_FETCH === 'function' ? { fetchFn: this.env.PUSH_FETCH } : {}; }

  /** 開始或重設這台裝置的倒數（原版：同一台先清掉舊的，再放到最後） */
  async schedule(uid, deviceId, sec, lang, next) {
    const timers = (await this.ctx.storage.get('timers')) || [];
    const k = deviceId || '';
    let list = timers.filter(t => t.k !== k);
    // 原版：超過上限先刪最舊的，留位置給這一個
    list = list.slice(Math.max(0, list.length - MAX_REST_TIMERS_PER_USER + 1));
    list.push({ k, uid, at: Date.now() + sec * 1000, lang: lang ?? null, next: next ?? null });
    await this.save(list);
  }
  /** 取消：有裝置編號只取消那台；沒有（舊版手機）取消這個人全部 */
  async cancel(deviceId) {
    const timers = (await this.ctx.storage.get('timers')) || [];
    await this.save(deviceId ? timers.filter(t => t.k !== deviceId) : []);
  }
  async pending() { return (await this.ctx.storage.get('timers')) || []; }
  async save(list) {
    await this.ctx.storage.put('timers', list);
    if (list.length) await this.ctx.storage.setAlarm(Math.min(...list.map(t => t.at)));
    else await this.ctx.storage.deleteAlarm();
  }
  async alarm() {
    const now = Date.now();
    const timers = (await this.ctx.storage.get('timers')) || [];
    const due = timers.filter(t => t.at <= now);
    // 先存「已經寄了」再寄：鬧鐘重試時不會寄兩次（寄失敗就算了，跟原版一樣不重寄）
    await this.save(timers.filter(t => t.at > now));
    let cfg;
    try { cfg = configOf(this.env); } catch (e) { console.error('rest timer', e.message); return; }
    for (const t of due) {
      try { await sendPush(this.env.DB, cfg, t.uid, restTimerPush(t.lang, t.next), t.k || undefined, this.opts()); }
      catch (e) { console.error('rest timer push', t.uid, e.message); }
    }
  }
}

/** 接口用：拿到這個人的盒子 */
const call = async (stub, op, ...args) => {
  const res = await stub.fetch('https://push-box/', { method: 'POST', body: JSON.stringify({ op, args }) });
  if (!res.ok) throw new Error('push box ' + op + ' ' + res.status);
  return (await res.json()).result;
};
/** 接口用：這個人的盒子；回傳跟盒子方法同名的函式 */
export const boxOf = (env, uid) => {
  const stub = env.PUSH_BOX.get(env.PUSH_BOX.idFromName(uid));
  return { tick: u => call(stub, 'tick', u), schedule: (...a) => call(stub, 'schedule', ...a), cancel: d => call(stub, 'cancel', d ?? null), pending: () => call(stub, 'pending') };
};
