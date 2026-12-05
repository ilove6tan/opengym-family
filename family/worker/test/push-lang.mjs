// 推播語言（D39）：沒選過語言的人用站上預設語言，選過的照他選的；站上沒設預設語言就照原版用存的那個
import { pushLang } from '../src/push/lang.js';
let pass = 0, fail = 0;
const check = (name, got, want) => { if (got === want) pass++; else { fail++; console.log(`失敗  ${name}：得到 ${got}，應該 ${want}`); } };
const cfg = { DEFAULT_LANG: 'zh-TW' };
check('沒選過、站上預設繁中', pushLang({ lang: 'en', langAuto: true }, cfg), 'zh-TW');
check('自己選了英文', pushLang({ lang: 'en' }, cfg), 'en');
check('自己選了英文（標記已清掉）', pushLang({ lang: 'en', langAuto: false }, cfg), 'en');
check('自己選了德文', pushLang({ lang: 'de' }, cfg), 'de');
check('沒選過、站上沒設預設語言', pushLang({ lang: 'en', langAuto: true }, {}), 'en');
check('沒有資料', pushLang(undefined, cfg), undefined);
check('標記不是 true（字串）不算沒選過', pushLang({ lang: 'en', langAuto: 'true' }, cfg), 'en');
console.log(`推播語言共 ${pass + fail} 項，通過 ${pass}，失敗 ${fail}`);
process.exit(fail ? 1 : 0);
