// 推播用哪種語言（D39，跟原版不同）：跟畫面同一套規則（前端 lib/default-lang.js 的 autoLang）
// 還沒在設定選過語言的人（langAuto: true）存的 lang 是預設的 en，畫面會改用站上預設語言（DEFAULT_LANG）顯示，
// 原版伺服器卻直接拿存的 en 寄，家人沒手動選過就收到英文通知。這裡沒選過就用站上預設語言。
// 前端還會看瀏覽器語言，伺服器看不到，所以站上沒設預設語言時照原版用存的那個。
export function pushLang(S, cfg) {
  if (S?.langAuto === true && cfg?.DEFAULT_LANG) return cfg.DEFAULT_LANG;
  return S?.lang;
}
