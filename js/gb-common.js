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

export function hideToast() { const t = $('#gb-toast'); if (t) { clearTimeout(t._h); t.classList.remove('show'); } }
export function toast(msg, ms = 2600) {
  let t = $('#gb-toast');
  if (!t) { t = document.createElement('div'); t.id = 'gb-toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove('show'), ms);
}

export async function copyText(text, label = '') {
  try { await navigator.clipboard.writeText(text); }
  catch (_) {
    const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); } catch (__) {} ta.remove();
  }
  toast(`已複製${label ? '：' + label : ''}`);
}

// 把 Supabase / Postgres 的錯誤轉成看得懂的中文
export function errMsg(e) {
  const m = (e && (e.message || e.error_description || e.msg)) || String(e);
  if (/Failed to fetch|NetworkError|Load failed|fetch failed/i.test(m)) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return '網路好像斷了，請確認連線後再試一次';
    // 有網路卻連不到：多半是 Supabase 專案被暫停或網址設錯
    if (typeof document !== 'undefined' && document.body?.classList.contains('admin'))
      return '連不到 Supabase 資料庫。請到 supabase.com 確認專案還在、沒有被暫停（Paused 的話按 Restore），網址和金鑰在 js/sync.js';
    return '團購系統暫時連不上，請稍後再試，或私訊主揪';
  }
  if (/gb_|schema cache/.test(m) && /does not exist|not find|schema cache/i.test(m)) return '後台還沒設定好（請主揪先執行 supabase/groupbuy.sql）';
  return m;
}

export const STATUSES = ['待付款', '已付款', '已寄出', '取消'];
export const SHIP_TYPES = { address: '郵局宅配（填地址）', ipostbox: 'i郵箱（填郵箱名稱）', pickup: '面交 / 自取' };
export const LINKS = {
  ibox: 'https://www.post.gov.tw/post/internet/Postal/index.jsp?ID=1467189235792',
  track: 'https://postserv.post.gov.tw/pstmail/main_mail.html?targetTxn=EB500100',
};

// 第一次開設定頁時的範例內容
export const DEFAULT_CONFIG = {
  open: false,
  title: 'H&R 戰隊隊服 第一團',
  intro: '戰隊應援隊服開團啦！\n選尺寸 → 填資料 → 匯款回報，就等著穿上身 🐰',
  deadline: '',
  payDays: 3,
  bankName: '中華郵政',
  bankCode: '700',
  bankAccount: '00000000000000',
  bankHolder: '○○○',
  paymentInfo: '請在匯款備註（或附言）填「訂單編號」，主揪比較好對帳。',
  notice: '・訂單送出後要改尺寸或地址，請私訊主揪\n・客製印字送出後無法更改，請再三確認\n・團購商品非瑕疵恕不退換',
  contactLabel: 'IG 私訊主揪',
  contactUrl: '',
  freeShipOver: 0,
  products: [
    {
      id: 'jersey', name: '戰隊球衣', price: 890, images: [], desc: '吸濕排汗材質，正面隊徽、背面可客製背號背名',
      sizes: [{ name: 'S', extra: 0 }, { name: 'M', extra: 0 }, { name: 'L', extra: 0 }, { name: 'XL', extra: 0 }, { name: '2XL', extra: 50 }, { name: '3XL', extra: 50 }],
      sizeChart: 'S 胸寬 48 / 衣長 68\nM 胸寬 51 / 衣長 70\nL 胸寬 54 / 衣長 72\nXL 胸寬 57 / 衣長 74\n2XL 胸寬 60 / 衣長 76\n3XL 胸寬 63 / 衣長 78（單位 cm）',
      sizeChartImage: '',
      customLabel: '背號/背名', customHint: '例：07 RABBIT（最多 12 字）', customMax: 12, customFee: 100, customRequired: false, soldOut: false,
    },
    {
      id: 'hoodie', name: '戰隊帽T', price: 1280, images: [], desc: '刷毛內裡，冬天必備',
      sizes: [{ name: 'M', extra: 0 }, { name: 'L', extra: 0 }, { name: 'XL', extra: 0 }],
      sizeChart: '', sizeChartImage: '',
      customLabel: '', customHint: '', customMax: 12, customFee: 0, customRequired: false, soldOut: false,
    },
  ],
  shipping: [
    { id: 'post', name: '郵局宅配', fee: 80, type: 'address' },
    { id: 'ipost', name: 'i郵箱取件', fee: 60, type: 'ipostbox' },
    { id: 'meet', name: '面交（活動現場）', fee: 0, type: 'pickup' },
  ],
};

// 商品圖片：新版 images[]，相容舊版 image
export const productImages = (p) => (p.images && p.images.length ? p.images : (p.image ? [p.image] : []));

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

export function fmtTime(t, withYear = false) {
  if (!t) return '';
  const d = new Date(t);
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  const hm = d.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${withYear ? d.getFullYear() + '/' : ''}${md} ${hm}`;
}
// 「還剩 2 天 3 小時」
export function timeLeft(t) {
  const ms = new Date(t).getTime() - Date.now();
  if (ms <= 0) return '';
  const h = Math.floor(ms / 3600e3), d = Math.floor(h / 24);
  if (d >= 1) return `${d} 天 ${h % 24} 小時`;
  if (h >= 1) return `${h} 小時 ${Math.floor((ms % 3600e3) / 60e3)} 分`;
  return `${Math.max(1, Math.floor(ms / 60e3))} 分鐘`;
}

// 買家看到的狀態說明
export function statusInfo(o) {
  if (o.status === '取消') return { key: 'cancel', label: '已取消', tone: 'mute', text: '這張訂單已取消。如果有疑問請私訊主揪。' };
  if (o.status === '已寄出') return { key: 'shipped', label: '已寄出', tone: 'ok', text: o.ship_type === 'pickup' ? '已交貨，謝謝跟團！' : '包裹已經寄出囉！可以用郵件號碼查包裹進度。' };
  if (o.status === '已付款') return { key: 'paid', label: '已確認收款', tone: 'blue', text: '主揪已經確認收到你的匯款 🙌 商品到貨後會盡快寄出。' };
  if (o.reported_at) return { key: 'reported', label: '等待主揪對帳', tone: 'warn', text: '已收到你的匯款回報，主揪對完帳就會幫你改成「已確認收款」。' };
  return { key: 'unpaid', label: '待匯款', tone: 'red', text: '訂單成立！請在期限內匯款，匯完記得按「我已匯款」回報。' };
}
