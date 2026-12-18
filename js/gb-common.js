// 團購（代購）頁面共用：Supabase 連線、格式化小工具、預設設定。
// 連線沿用主站的 Supabase 專案（js/sync.js 的預設 URL / publishable key）。
import { syncCfg } from './sync.js';

let client = null;
export async function sb() {
  if (client) return client;
  const c = syncCfg.get();
  const mod = await import('https://esm.sh/@supabase/supabase-js@2');
  // storageKey 與主站相同：在主站登入過，管理頁就不用再登入一次
  client = mod.createClient(c.url, c.key, {
    auth: { persistSession: true, storageKey: 'hrnews.sb', autoRefreshToken: true, detectSessionInUrl: true },
  });
  return client;
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
export const money = (n) => 'NT$ ' + Number(n || 0).toLocaleString('zh-TW');
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const uid = () => Math.random().toString(36).slice(2, 8);

export function toast(msg, ms = 2600) {
  let t = $('#gb-toast');
  if (!t) { t = document.createElement('div'); t.id = 'gb-toast'; document.body.appendChild(t); }
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove('show'), ms);
}

// 把 Supabase / Postgres 的錯誤轉成看得懂的中文
export function errMsg(e) {
  const m = (e && (e.message || e.error_description || e.msg)) || String(e);
  if (/Failed to fetch|NetworkError/i.test(m)) return '連不上伺服器，請檢查網路後再試一次';
  if (/gb_place_order|gb_config|gb_orders/.test(m) && /does not exist|not find/i.test(m)) return '後台還沒建立資料表（請主揪先執行 supabase/groupbuy.sql）';
  return m;
}

export const STATUSES = ['待付款', '已付款', '已寄出', '取消'];
export const SHIP_TYPES = { address: '郵局宅配（填地址）', ipostbox: 'i郵箱（填郵箱名稱）', pickup: '面交 / 自取' };

// 第一次開設定頁時的範例內容
export const DEFAULT_CONFIG = {
  open: false,
  title: '戰隊衣服團購',
  intro: '戰隊應援衣第一批團購開跑！\n下單後請在 3 天內匯款，並回報帳號末五碼。',
  deadline: '',
  paymentInfo: '中華郵政 (700)\n帳號：0000000-0000000\n戶名：○○○\n匯款後請回到本頁「查詢訂單」回報末五碼。',
  notice: '・訂單送出後如需修改請私訊主揪\n・團購商品非瑕疵恕不退換',
  freeShipOver: 0,
  products: [
    {
      id: 'jersey', name: '戰隊球衣', price: 890, image: '', desc: '吸濕排汗材質',
      sizes: [{ name: 'S', extra: 0 }, { name: 'M', extra: 0 }, { name: 'L', extra: 0 }, { name: 'XL', extra: 0 }, { name: '2XL', extra: 50 }, { name: '3XL', extra: 50 }],
      customLabel: '背號/背名', customFee: 100, customRequired: false, soldOut: false,
    },
    {
      id: 'hoodie', name: '戰隊帽T', price: 1280, image: '', desc: '',
      sizes: [{ name: 'M', extra: 0 }, { name: 'L', extra: 0 }, { name: 'XL', extra: 0 }],
      customLabel: '', customFee: 0, customRequired: false, soldOut: false,
    },
  ],
  shipping: [
    { id: 'post', name: '郵局宅配', fee: 80, type: 'address' },
    { id: 'ipost', name: 'i郵箱取件', fee: 60, type: 'ipostbox' },
    { id: 'meet', name: '面交（活動現場）', fee: 0, type: 'pickup' },
  ],
};

// 尺寸字串 "S, M, 2XL+50" ⇄ [{name,extra}]
export function parseSizes(str) {
  return String(str || '').split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean).map((s) => {
    const m = s.match(/^(.+?)\+(\d+)$/);
    return m ? { name: m[1], extra: +m[2] } : { name: s, extra: 0 };
  });
}
export const sizesToStr = (arr) => (arr || []).map((s) => s.extra ? `${s.name}+${s.extra}` : s.name).join(', ');

export function itemLine(it) {
  return `${it.name}${it.size ? ` / ${it.size}` : ''}${it.custom ? ` / 印「${it.custom}」` : ''} ×${it.qty}`;
}
export function fullAddress(o) {
  if (o.ship_type === 'address') return `${o.zip || ''} ${o.city || ''}${o.district || ''}${o.address || ''}`.trim();
  if (o.ship_type === 'ipostbox') return `i郵箱：${o.ipostbox || ''}`;
  return '面交 / 自取';
}
