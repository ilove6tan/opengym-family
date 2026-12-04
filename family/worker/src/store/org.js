// 教練關係（第 4 段）：原版 org.json 整份存 D1 一列（org 表），每次請求讀出來交給原版 org-store.js，原檔一行不改
// 原版把這份放記憶體、每次改就寫檔；Cloudflare 每次請求可能在不同機器，所以每次讀、有改才寫回
// 寫回時「讀到的版本還在」才寫（ver），兩個請求同時改，後到的那個回 409 請手機再送一次，不會互相蓋掉
// 防什麼：兩個請求同時改教練關係，後寫的蓋掉先寫的（例如同時連線，碼的使用次數少算）
// 抓不到什麼：原版 org-store 本身的規則（照搬，對照組 phase-d 比回應）
import { createOrgStore } from '../../../../api/trainers/org-store.js';

export class OrgBusy extends Error {}

/** 讀出來交給原版程式。回 { org（原版 store）, save() }：有改才寫，沒寫成丟 OrgBusy */
export async function loadOrg(db, { leadMode = 'row' } = {}) {
  const row = await db.prepare('SELECT ver, data FROM org WHERE id = 1').first();
  const org = createOrgStore({ file: null, leadMode });
  if (row) Object.assign(org.get(), JSON.parse(row.data));
  let ver = row ? row.ver : 0;
  let before = JSON.stringify(org.get());
  return {
    org,
    /** 有改才寫回；寫成功後同一個請求可以再改再存 */
    async save() {
      const text = JSON.stringify(org.get());
      if (text === before) return;
      const r = ver === 0
        ? await db.prepare('INSERT INTO org (id, ver, data) VALUES (1, 1, ?) ON CONFLICT(id) DO NOTHING').bind(text).run()
        : await db.prepare('UPDATE org SET ver = ver + 1, data = ? WHERE id = 1 AND ver = ?').bind(text, ver).run();
      if (r.meta.changes !== 1) throw new OrgBusy('org changed meanwhile');
      ver += 1; before = text;
    },
  };
}
