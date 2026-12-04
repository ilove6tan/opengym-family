// 寄推播給一個人（原版 server.js sendPush，349～390）
// 挑這個人的訂閱（給了裝置編號就只寄那台；沒存裝置編號的舊訂閱照寄）→ 每封重新檢查信箱地址 → 封信寄出
// 推播服務回 404／410（訂閱不在了）、403（不認我們的簽章）就刪掉那筆訂閱；最多同時寄 6 封、每封 10 秒逾時
import { pushEndpointError } from '../../../../api/net-guard.js';
import { subsOf, dropSubStmt } from '../store/push.js';
import { buildPushRequest } from './webpush.js';

const PUSH_TIMEOUT_MS = 10000;
const PUSH_CONCURRENCY = 6;

/**
 * cfg：configOf 的結果（要 VAPID）；fetchFn 給檢查換成假的推播服務
 * 回傳 { sent, dropped }（原版不回傳，檢查用）
 */
export async function sendPush(db, cfg, userId, payload, deviceId, { fetchFn = fetch } = {}) {
  if (!cfg.VAPID) { console.error('push: VAPID 鑰匙沒設定，略過'); return { sent: 0, dropped: 0 }; }
  let subs = await subsOf(db, userId);
  if (deviceId) subs = subs.filter(s => !s.deviceId || s.deviceId === deviceId);
  if (!subs.length) return { sent: 0, dropped: 0 };
  const body = JSON.stringify(payload);
  const drop = [];
  let sent = 0, next = 0;
  const worker = async () => {
    while (next < subs.length) {
      const sub = subs[next++];
      const bad = pushEndpointError(sub.endpoint);
      if (bad) { console.error('push endpoint refused', userId, bad); drop.push(sub.endpoint); continue; }
      try {
        const { url, init } = await buildPushRequest(sub, body, cfg.VAPID);
        // 不跟著轉址：原版 web-push 用 https.request，3xx 算寄失敗；跟著轉的話新網址沒經過上面的位址檢查
        const res = await fetchFn(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(PUSH_TIMEOUT_MS) });
        // 原版 web-push：2xx 以外都算失敗
        if (res.status < 200 || res.status > 299) {
          const text = await res.text().catch(() => '');
          console.error('push send failed', userId, res.status, text.slice(0, 200));
          if (res.status === 404 || res.status === 410 || res.status === 403) drop.push(sub.endpoint);
        } else { sent++; await res.body?.cancel?.(); }
      } catch (e) {
        console.error('push send failed', userId, undefined, e.message);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PUSH_CONCURRENCY, subs.length) }, worker));
  // 刪失效訂閱是記帳，不是寄信本身：失敗只記一行（原版也是）
  if (drop.length) {
    try { await db.batch(drop.map(e => dropSubStmt(db, e))); } catch (e) { console.error('push: could not drop subscriptions', e.message); }
  }
  return { sent, dropped: drop.length };
}
