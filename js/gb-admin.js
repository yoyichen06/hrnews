// 團購後台：訂單（對帳、寄出、通知買家）、叫貨統計、郵局寄件匯出、團購設定。
import {
  sb, $, $$, money, esc, uid, toast, hideToast, copyText, errMsg, STATUSES, SHIP_TYPES, DEFAULT_CONFIG,
  parseSizes, sizesToStr, itemLine, fullAddress, productImages, fmtTime, timeLeft, statusInfo, LINKS,
} from './gb-common.js';

const XLSX_URL = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs';
let XLSX = null;
const xlsx = async () => (XLSX ||= await import(XLSX_URL));

let s = null;          // supabase client
let orders = [];
let cfg = null;
let dirty = false;     // 設定有沒有改了還沒存
const selected = new Set();
let view = 'all';
const recent = new Set();   // 剛確認收款的單：留在畫面上給你「復原」，換分類才消失
const expanded = new Set(); // 剛確認、又按「展開」的單：完整顯示（可填單號/已交貨）

// =============== 登入 ===============
async function boot() {
  s = await sb();
  const { data } = await s.auth.getUser();
  if (!data.user) return showLogin();
  $('#who').textContent = data.user.email || '';
  $('#logout').classList.remove('hidden');
  const { data: isAdmin, error } = await s.rpc('gb_is_admin');
  if (error) { showNoAdmin(data.user.email, errMsg(error)); return; }
  if (!isAdmin) { showNoAdmin(data.user.email); return; }
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  await Promise.all([loadConfig(), loadOrders(true)]);
}
function showLogin() { $('#login').classList.remove('hidden'); $('#app').classList.add('hidden'); }
function showNoAdmin(email, err) {
  const n = $('#noadmin');
  n.innerHTML = err
    ? `<h3>後台還沒設定好</h3><p class="err-msg">${esc(err)}</p><p>請到 Supabase → SQL Editor 執行 <code>supabase/groupbuy.sql</code>。</p>`
    : `<h3>這個帳號不是主揪</h3><p>目前登入：<b>${esc(email)}</b></p>
       <p>請到 Supabase → SQL Editor 執行下面這行，把自己加成管理員，再重新整理：</p>
       <pre class="help mono">insert into gb_admins (email) values ('${esc(email)}');</pre>`;
  n.classList.remove('hidden');
}
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#login-err').textContent = '';
  try {
    const { error } = await s.auth.signInWithPassword({ email: e.target.email.value.trim(), password: e.target.pw.value });
    if (error) throw error;
    location.reload();
  } catch (ex) { $('#login-err').textContent = errMsg(ex); }
});
$('#gh-login').addEventListener('click', async () => {
  const { error } = await s.auth.signInWithOAuth({ provider: 'github', options: { redirectTo: location.origin + location.pathname } });
  if (error) $('#login-err').textContent = errMsg(error);
});
$('#logout').addEventListener('click', async () => { await s.auth.signOut(); location.reload(); });
const shopUrl = () => new URL('order.html', location.href).href;
$('#copy-link').addEventListener('click', () => copyText(shopUrl(), '下單連結'));

// =============== 分頁 ===============
$$('.adm-tabs .tab').forEach((b) => b.addEventListener('click', () => {
  $$('.adm-tabs .tab').forEach((x) => x.classList.toggle('on', x === b));
  ['orders', 'tally', 'post', 'settings'].forEach((t) => $('#tab-' + t).classList.toggle('hidden', t !== b.dataset.tab));
  if (b.dataset.tab === 'tally') renderTally();
  if (b.dataset.tab === 'post') renderPost();
}));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && s && !$('#app').classList.contains('hidden') && !document.querySelector('.ocard :focus')) loadOrders(true);
});

// =============== 訂單 ===============
async function loadOrders(quiet = false) {
  const { data, error } = await s.from('gb_orders').select('*').order('created_at', { ascending: false }).limit(5000);
  if (error) { toast('讀取訂單失敗：' + errMsg(error)); return; }
  orders = data || [];
  const shipNames = [...new Set(orders.map((o) => o.ship_name).filter(Boolean))];
  const cur = $('#f-ship').value;
  $('#f-ship').innerHTML = '<option value="">全部寄送方式</option>' + shipNames.map((n) => `<option ${n === cur ? 'selected' : ''}>${esc(n)}</option>`).join('');
  for (const id of [...selected]) if (!orders.some((o) => o.id === id)) selected.delete(id);
  renderOrders();
  if (!quiet) toast(`已載入 ${orders.length} 筆訂單`);
}
$('#bulk-status').innerHTML += STATUSES.map((x) => `<option>${x}</option>`).join('');
['#q', '#f-ship'].forEach((id) => $(id).addEventListener('input', renderOrders));
$('#reload').addEventListener('click', () => loadOrders());

// 篩選分類
const isReported = (o) => o.status === '待付款' && !!o.reported_at;
const VIEWS = [
  ['all', '全部', (o) => o.status !== '取消'],
  ['reported', '待對帳', isReported],
  ['unpaid', '未匯款', (o) => o.status === '待付款' && !o.reported_at],
  ['paid', '待寄出', (o) => o.status === '已付款'],
  ['shipped', '已寄出', (o) => o.status === '已寄出'],
  ['cancel', '取消', (o) => o.status === '取消'],
];
const viewFn = () => VIEWS.find((v) => v[0] === view)[2];
function renderFilters() {
  $('#filters').innerHTML = VIEWS.map(([k, label, fn]) => {
    const n = orders.filter(fn).length;
    return `<button type="button" role="tab" aria-selected="${k === view}" class="fchip${k === view ? ' on' : ''}${k === 'reported' && n ? ' hot' : ''}" data-view="${k}">${label}<b>${n}</b></button>`;
  }).join('');
  const todo = orders.filter(isReported).length;
  $('#todo-count').textContent = todo; $('#todo-count').classList.toggle('hidden', !todo);
}
$('#filters').addEventListener('click', (e) => {
  const b = e.target.closest('[data-view]'); if (!b) return;
  view = b.dataset.view; selected.clear(); recent.clear(); expanded.clear(); renderOrders();
});

function filtered() {
  const q = $('#q').value.trim().toLowerCase();
  const sh = $('#f-ship').value; const fn = viewFn();
  const list = orders.filter((o) => (fn(o) || recent.has(o.id) || expanded.has(o.id)) && (!sh || o.ship_name === sh) && (!q ||
    [o.order_no, o.name, o.phone, o.social, o.pay_last5, o.email, o.tracking_no, o.note].some((v) => String(v || '').toLowerCase().includes(q))));
  // 待對帳：先回報的先處理
  if (view === 'reported') list.sort((a, b) => new Date(a.reported_at) - new Date(b.reported_at));
  return list;
}

function renderStats() {
  const live = orders.filter((o) => o.status !== '取消');
  const paid = live.filter((o) => o.status !== '待付款');
  const pcs = live.reduce((n, o) => n + o.items.reduce((m, i) => m + i.qty, 0), 0);
  const stat = (v, l) => `<div class="stat"><b>${v}</b><span>${l}</span></div>`;
  $('#stats').innerHTML = stat(live.length, '有效訂單') + stat(pcs, '總件數')
    + stat(money(paid.reduce((n, o) => n + o.total, 0)), '已收金額')
    + stat(money(live.filter((o) => o.status === '待付款').reduce((n, o) => n + o.total, 0)), '還沒收到');
}

function payInfo(o) {
  if (o.status === '取消') return o.cancelled_at ? `<span class="muted">${fmtTime(o.cancelled_at)} 取消</span>` : '';
  if (o.status !== '待付款') return `<span class="badge t-ok">已收款</span> ${o.paid_at ? `<span class="muted">${fmtTime(o.paid_at)}</span>` : ''}${o.pay_last5 ? `<br>末五碼 <span class="mono">${esc(o.pay_last5)}</span>` : ''}`;
  if (o.reported_at) return `<span class="badge t-warn">買家已回報</span><br>末五碼 <span class="mono">${esc(o.pay_last5 || '')}</span><br><span class="muted">${fmtTime(o.reported_at)}${o.pay_note ? `・${esc(o.pay_note)}` : ''}</span>`;
  const late = o.pay_due && new Date(o.pay_due) < Date.now();
  return `<span class="badge ${late ? 't-red' : 't-mute'}">${late ? '已超過匯款期限' : '還沒回報匯款'}</span>${o.pay_due ? `<br><span class="muted">期限 ${fmtTime(o.pay_due)}${late ? '' : `（剩 ${timeLeft(o.pay_due)}）`}</span>` : ''}`;
}

function actions(o) {
  const main = o.status === '待付款'
      ? `<button type="button" class="btn ok" data-act="paid">✓ 確認收款 ${money(o.total)}</button>`
      : o.status === '已付款' && o.ship_type === 'pickup'
        ? '<button type="button" class="btn" data-act="handed">🤝 已交貨</button>'
        : '';
  const trk = o.ship_type !== 'pickup' && o.status !== '取消' && o.status !== '待付款'
    ? `<input class="trk mono" inputmode="numeric" placeholder="郵件號碼（填了自動標已寄出）" value="${esc(o.tracking_no || '')}" aria-label="郵件號碼" />` : '';
  return `${main}${trk}
    <div class="row">
      <button type="button" class="btn" data-act="notify">✉ 通知買家</button>
      <button type="button" class="btn o-more" data-act="more" aria-expanded="false">更多 ▾</button>
    </div>
    <div class="o-extra">
      <input class="bmsg" placeholder="💬 給買家的留言（買家看得到）" value="${esc(o.buyer_msg || '')}" aria-label="給買家的留言" />
      <input class="anote" placeholder="🔒 內部備註（只有你看得到）" value="${esc(o.admin_note || '')}" aria-label="內部備註" />
      <div class="row">
        <select class="st grow" aria-label="狀態">${STATUSES.map((x) => `<option ${x === o.status ? 'selected' : ''}>${x}</option>`).join('')}</select>
        <button type="button" class="btn" data-act="del" aria-label="刪除訂單">🗑</button>
      </div>
    </div>`;
}

function renderOrders() {
  renderStats(); renderFilters(); renderSetupWarn();
  const list = filtered();
  $('#empty').classList.toggle('hidden', list.length > 0);
  $('#olist').innerHTML = list.map((o) => {
    const info = statusInfo(o);
    if (recent.has(o.id) && !expanded.has(o.id) && o.status === '已付款') return `
    <article class="ocard mini" data-id="${o.id}">
      <span class="badge t-ok">✓ 已確認收款</span>
      <span class="o-no">#${esc(o.order_no)}</span><b>${esc(o.name)}</b><span class="mono">${money(o.total)}</span>
      <span class="mini-acts"><button type="button" class="link" data-act="expand">展開</button><button type="button" class="link" data-act="unpaid" data-at="${Date.now()}">復原</button></span>
    </article>`;
    return `
    <article class="ocard${selected.has(o.id) ? ' sel' : ''}${isReported(o) ? ' hl' : ''}${o.status === '取消' ? ' cancel' : ''}" data-id="${o.id}">
      <input type="checkbox" class="sel" ${selected.has(o.id) ? 'checked' : ''} aria-label="選取 ${esc(o.order_no)}" />
      <div class="o-meta">
        <div class="row" style="gap:8px;align-items:center"><span class="o-no">#${esc(o.order_no)}</span><span class="badge t-${info.tone}">${info.label}</span></div>
        <div>${fmtTime(o.created_at)} 下單</div>
        <div style="margin-top:6px"><b>${esc(o.name)}</b>　<a class="mono o-tel" href="tel:${esc(o.phone)}">${esc(o.phone)}</a></div>
        ${o.social ? `<div>${esc(o.social)}</div>` : ''}
        <div class="o-extra">${o.email ? `<div>${esc(o.email)}</div>` : ''}<div style="margin-top:6px">${esc(o.ship_name || '')}：${esc(fullAddress(o))}</div></div>
      </div>
      <div class="o-items">
        <ul>${o.items.map((i) => `<li>${esc(itemLine(i))}</li>`).join('')}</ul>
        ${o.note ? `<p class="small" style="color:var(--warn);margin:6px 0 0">買家備註：${esc(o.note)}</p>` : ''}
      </div>
      <div class="o-pay">
        <div class="o-amt">${money(o.total)}</div>
        <div class="muted o-extra">商品 ${money(o.subtotal)}・運費 ${o.ship_fee}</div>
        <div style="margin-top:6px">${payInfo(o)}</div>
        ${o.tracking_no ? `<div style="margin-top:6px">📦 <span class="mono">${esc(o.tracking_no)}</span></div>` : ''}
      </div>
      <div class="o-act">${actions(o)}</div>
    </article>`;
  }).join('');
  $('#sel-all').checked = list.length > 0 && list.every((o) => selected.has(o.id));
  updateSel();
}
function updateSel() {
  const n = selected.size;
  $('#sel-count').textContent = n ? `已選 ${n} 筆` : '';
  $('#bulk-paid').disabled = !n; $('#bulk-apply').disabled = !n;
}
function renderSetupWarn() {
  const warn = [];
  if (cfg && (!cfg.bankAccount || /^0+$/.test(cfg.bankAccount))) warn.push('還沒填<b>收款帳號</b>，買家會看不到要匯到哪裡');
  if (cfg && !cfg.open) warn.push('目前<b>沒有開放下單</b>');
  $('#setup-warn').innerHTML = warn.length ? `<div class="card" style="border-color:var(--warn)">⚠️ ${warn.join('；')}。<button type="button" class="link" data-goto="settings">去團購設定 →</button></div>` : '';
}
document.addEventListener('click', (e) => {
  const g = e.target.closest('[data-goto]'); if (g) $(`.adm-tabs .tab[data-tab=${g.dataset.goto}]`).click();
});

const byId = (id) => orders.find((o) => o.id === id);
// 更新後拿回整筆（觸發器會蓋上 paid_at / shipped_at 時間）
async function patch(ids, fields) {
  ids = [].concat(ids);
  const { data, error } = await s.from('gb_orders').update(fields).in('id', ids).select();
  if (error) { toast('儲存失敗：' + errMsg(error)); return false; }
  (data || []).forEach((row) => { const o = byId(row.id); if (o) Object.assign(o, row); });
  if (!data?.length) ids.forEach((id) => Object.assign(byId(id) || {}, fields));
  return true;
}

$('#olist').addEventListener('change', async (e) => {
  const card = e.target.closest('.ocard'); if (!card) return;
  const id = +card.dataset.id, o = byId(id);
  if (e.target.classList.contains('sel')) {
    e.target.checked ? selected.add(id) : selected.delete(id);
    card.classList.toggle('sel', e.target.checked); updateSel(); return;
  }
  if (e.target.classList.contains('st')) {
    const st = e.target.value;
    if (st === '取消' && !confirm(`把 #${o.order_no}（${o.name}）改成取消？`)) { e.target.value = o.status; return; }
    if (await patch(id, { status: st })) { toast(`#${o.order_no} → ${st}`); renderOrders(); }
  }
  if (e.target.classList.contains('trk')) {
    const v = e.target.value.normalize('NFKC').trim().replace(/[\s-]+/g, '');
    if (v && !/^\d{12,22}$/.test(v) && !confirm(`「${v}」看起來不像郵局的郵件號碼（通常是 14 位數字）。\n確定要存，並把訂單標成已寄出嗎？`)) { e.target.value = o.tracking_no || ''; return; }
    e.target.value = v;
    const f = { tracking_no: v || null };
    if (v && o.status !== '已寄出') f.status = '已寄出';
    if (await patch(id, f)) { toast(f.status ? `#${o.order_no} 已標成已寄出` : '已儲存郵件號碼'); renderOrders(); }
  }
  if (e.target.classList.contains('bmsg')) {
    if (await patch(id, { buyer_msg: e.target.value.trim() || null })) toast('已更新給買家的留言');
  }
  if (e.target.classList.contains('anote')) {
    if (await patch(id, { admin_note: e.target.value.trim() || null })) toast('已儲存內部備註');
  }
});
$('#olist').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('.ocard input:not([type=checkbox])')) e.target.blur(); });
$('#olist').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  const card = b.closest('.ocard'); const id = +card.dataset.id, o = byId(id);
  if (b.dataset.act === 'paid') {
    b.disabled = true;
    if (await patch(id, { status: '已付款' })) {
      recent.add(id); renderOrders();
      toast(`✓ #${o.order_no} 已確認收款 ${money(o.total)}`, 1800);
    } else b.disabled = false;
  }
  if (b.dataset.act === 'expand') { expanded.add(id); renderOrders(); $(`.ocard[data-id="${id}"]`)?.scrollIntoView({ block: 'center' }); return; }
  if (b.dataset.act === 'unpaid') {
    if (Date.now() - +(b.dataset.at || 0) < 1200) return;      // 防止連點把剛確認的又復原
    if (await patch(id, { status: '待付款' })) { recent.delete(id); renderOrders(); toast(`#${o.order_no} 已改回待付款`); }
  }
  if (b.dataset.act === 'more') { const open = card.classList.toggle('open'); b.setAttribute('aria-expanded', open); b.textContent = open ? '收起 ▴' : '更多 ▾'; }
  if (b.dataset.act === 'handed' && await patch(id, { status: '已寄出' })) { renderOrders(); toast(`#${o.order_no} 已交貨`); }
  if (b.dataset.act === 'notify') openNotify(o);
  if (b.dataset.act === 'del') {
    if (!confirm(`確定「刪除」訂單 #${o.order_no}（${o.name}）？刪除後無法復原。\n只是不要了的話，建議把狀態改成「取消」。`)) return;
    const { error } = await s.from('gb_orders').delete().eq('id', id);
    if (error) return toast('刪除失敗：' + errMsg(error));
    orders = orders.filter((x) => x.id !== id); selected.delete(id); renderOrders(); toast('已刪除');
  }
});
function undoToast(msg, undo) {
  toast(msg, 5000);
  const t = $('#gb-toast'); const b = document.createElement('button');
  b.type = 'button'; b.className = 'undo'; b.textContent = '復原';
  b.onclick = () => { t.classList.remove('show'); undo(); };
  t.appendChild(b);
}
$('#sel-all').addEventListener('change', (e) => {
  filtered().forEach((o) => (e.target.checked ? selected.add(o.id) : selected.delete(o.id)));
  renderOrders();
});
$('#bulk-paid').addEventListener('click', async () => {
  const ids = [...selected].filter((id) => byId(id)?.status === '待付款');
  if (!ids.length) return toast('勾選的訂單裡沒有「待付款」的');
  const sum = ids.reduce((n, id) => n + byId(id).total, 0);
  if (!confirm(`把 ${ids.length} 筆訂單標成「已確認收款」？合計 ${money(sum)}`)) return;
  if (await patch(ids, { status: '已付款' })) { ids.forEach((id) => recent.add(id)); selected.clear(); renderOrders(); toast(`已確認收款 ${ids.length} 筆，共 ${money(sum)}`); }
});
$('#bulk-apply').addEventListener('click', async () => {
  const st = $('#bulk-status').value;
  if (!st) return toast('先選要改成什麼狀態');
  const ids = [...selected];
  if (!confirm(`把 ${ids.length} 筆訂單改成「${st}」？`)) return;
  if (await patch(ids, { status: st })) { selected.clear(); renderOrders(); toast(`已將 ${ids.length} 筆改成「${st}」`); }
});

// ---------- 對話框 ----------
function openDlg(title, body, foot = '') {
  hideToast();
  $('#dlg-title').textContent = title; $('#dlg-body').innerHTML = body; $('#dlg-foot').innerHTML = foot;
  const d = $('#dlg'); d.classList.remove('hidden'); document.body.classList.add('lock');
  requestAnimationFrame(() => d.classList.add('open'));
}
function closeDlg() { const d = $('#dlg'); d.classList.remove('open'); document.body.classList.remove('lock'); setTimeout(() => d.classList.add('hidden'), 180); }
$('#dlg').addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeDlg(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#dlg').classList.contains('hidden')) closeDlg(); });

// ---------- 通知買家的文字（貼到 IG / LINE 私訊） ----------
const orderLink = (o) => `${shopUrl()}?o=${encodeURIComponent(o.order_no)}&k=${encodeURIComponent(o.token)}`;
function notifyTexts(o) {
  const hi = `${o.name} 你好～這裡是「${cfg?.title || 'H&R 團購'}」的主揪`;
  const link = `訂單進度：${orderLink(o)}`;
  const bank = [cfg?.bankName && `${cfg.bankName}${cfg.bankCode ? `（${cfg.bankCode}）` : ''}`, cfg?.bankAccount && `帳號 ${cfg.bankAccount}`, cfg?.bankHolder && `戶名 ${cfg.bankHolder}`].filter(Boolean).join('\n');
  const t = [];
  if (o.status === '待付款') t.push(['匯款提醒', `${hi} 🐰\n你的訂單 #${o.order_no} 還沒收到匯款喔！\n應匯金額：${money(o.total)}\n${bank}\n匯款備註請填：${o.order_no}\n${o.pay_due ? `請在 ${fmtTime(o.pay_due)} 前完成，` : ''}匯完到下面連結按「我已匯款」回報，謝謝！\n${link}`]);
  if (isReported(o)) t.push(['對不到帳', `${hi}\n你回報的訂單 #${o.order_no}（末五碼 ${o.pay_last5}）目前還沒對到這筆款項，可以幫我確認一下匯款金額 ${money(o.total)} 和帳號末五碼嗎？謝謝！\n${link}`]);
  if (o.status === '已付款') t.push(['收款確認', `${hi} 🙌\n已經收到訂單 #${o.order_no} 的款項 ${money(o.total)}，謝謝！\n商品到貨後會盡快${o.ship_type === 'pickup' ? '通知你取貨' : '寄出'}，進度可以看這裡：\n${link}`]);
  if (o.status === '已寄出') t.push([o.ship_type === 'pickup' ? '交貨完成' : '寄出通知', o.ship_type === 'pickup' ? `${hi}\n訂單 #${o.order_no} 已交貨，謝謝跟團！🐰` : `${hi} 📦\n你的訂單 #${o.order_no} 已經寄出囉！\n郵件號碼：${o.tracking_no || '（還沒填）'}\n查包裹：${LINKS.track}\n${o.ship_type === 'ipostbox' ? '到 i郵箱 後會收到取件簡訊，記得去拿～\n' : ''}${link}`]);
  t.push(['訂單連結', `${hi}\n這是你的訂單 #${o.order_no} 專屬連結，可以隨時看進度：\n${link}`]);
  return t;
}
function openNotify(o) {
  const texts = notifyTexts(o);
  openDlg(`通知 ${o.name}（#${o.order_no}）`, `
    <p class="hint">複製後貼到 IG / LINE 私訊給買家。${o.social ? `買家社群：<b>${esc(o.social)}</b>` : ''}</p>
    <div class="filters" id="nt-tabs">${texts.map(([k], i) => `<button type="button" class="fchip${i ? '' : ' on'}" data-i="${i}">${k}</button>`).join('')}</div>
    <textarea id="nt-text" class="dlg-txt" rows="9">${esc(texts[0][1])}</textarea>`,
  `<div class="row">
    <button type="button" class="btn primary grow" id="nt-copy">複製文字</button>
    <a class="btn line" id="nt-line" target="_blank" rel="noopener">LINE</a>
    <a class="btn" id="nt-sms">📱 簡訊</a>
    <a class="btn" href="tel:${esc(o.phone)}">📞</a>
  </div>`);
  const links = () => {
    const t = $('#nt-text').value;
    $('#nt-line').href = `https://line.me/R/msg/text/?${encodeURIComponent(t)}`;
    $('#nt-sms').href = `sms:${o.phone}${/iPhone|iPad|Mac/.test(navigator.userAgent) ? '&' : '?'}body=${encodeURIComponent(t)}`;
  };
  links(); $('#nt-text').addEventListener('input', links);
  $('#nt-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-i]'); if (!b) return;
    $$('#nt-tabs .fchip').forEach((x) => x.classList.toggle('on', x === b));
    $('#nt-text').value = texts[+b.dataset.i][1]; links();
  });
  $('#nt-copy').addEventListener('click', () => copyText($('#nt-text').value, '通知文字'));
}

// ---------- 批次貼郵件號碼 ----------
function parseTracking(text) {
  const byNo = new Map(orders.map((o) => [o.order_no, o]));
  const byPhone = new Map(); orders.filter((o) => o.status !== '取消').forEach((o) => { const k = o.phone; byPhone.set(k, byPhone.has(k) ? null : o); });
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const toks = line.split(/[\s,，;\t|]+/).map((t) => t.replace(/[#＃"']/g, '')).filter(Boolean);
    let o = null; let hit = '';
    for (const t of toks) if (byNo.has(t)) { o = byNo.get(t); hit = t; break; }
    if (!o) for (const t of toks) { const d = t.replace(/\D/g, ''); if (/^09\d{8}$/.test(d) && byPhone.get(d)) { o = byPhone.get(d); hit = t; break; } }
    const trk = toks.filter((t) => t !== hit && /^[A-Z0-9]{10,24}$/i.test(t) && !/^09\d{8}$/.test(t)).sort((a, b) => b.length - a.length)[0] || '';
    out.push({ line: line.trim(), o, trk });
  }
  return out;
}
$('#paste-trk').addEventListener('click', () => {
  openDlg('批次貼郵件號碼', `
    <p class="hint">一行一筆，裡面有<b>訂單編號（或收件人手機）</b>和<b>郵件號碼</b>就行，順序、分隔符號都沒關係。
    從 EZPost 的寄件清單整列複製貼上也可以（匯出時備註欄有放訂單編號）。</p>
    <textarea id="trk-in" class="dlg-txt" rows="8" placeholder="12181234  12345678901234&#10;12181235, 12345678901235"></textarea>
    <div id="trk-preview"></div>`,
  '<button type="button" class="btn primary" id="trk-apply" disabled>套用</button>');
  let parsed = [];
  $('#trk-in').addEventListener('input', () => {
    parsed = parseTracking($('#trk-in').value);
    const ok = parsed.filter((r) => r.o && r.trk);
    $('#trk-preview').innerHTML = parsed.length ? `<ul class="cart-list review">${parsed.map((r) => `<li><div class="ci">
      ${r.o && r.trk ? `<b>✓ #${esc(r.o.order_no)} ${esc(r.o.name)}</b><span class="mono">${esc(r.trk)}</span>${r.o.tracking_no && r.o.tracking_no !== r.trk ? `<span class="hint">會取代原本的 ${esc(r.o.tracking_no)}</span>` : ''}`
        : `<b style="color:var(--red-2)">✕ ${r.o ? '找不到郵件號碼' : '對不到訂單'}</b><span class="hint">${esc(r.line)}</span>`}</div></li>`).join('')}</ul>` : '';
    $('#trk-apply').disabled = !ok.length;
    $('#trk-apply').textContent = ok.length ? `套用 ${ok.length} 筆（自動標成已寄出）` : '套用';
  });
  $('#trk-apply').addEventListener('click', async () => {
    const ok = parsed.filter((r) => r.o && r.trk);
    $('#trk-apply').disabled = true;
    let n = 0;
    for (const r of ok) if (await patch(r.o.id, { tracking_no: r.trk, status: r.o.status === '取消' ? '取消' : '已寄出' })) n++;
    closeDlg(); renderOrders(); toast(`已更新 ${n} 筆郵件號碼`);
  });
  setTimeout(() => $('#trk-in').focus(), 200);
});

// ---------- Excel 小工具 ----------
// 自己產生 Blob 下載（確保檔名正確，手機 Safari 也能存）
async function saveBook(wb, filename, bookType = 'xlsx') {
  const X = await xlsx();
  const data = X.write(wb, { type: 'array', bookType });
  const mime = bookType === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/vnd.ms-excel';
  const url = URL.createObjectURL(new Blob([data], { type: mime }));
  const a = document.createElement('a');
  a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
async function downloadSheet(rows, filename, sheetName = '工作表1') {
  const X = await xlsx();
  const ws = X.utils.aoa_to_sheet(rows);
  ws['!cols'] = rows[0].map((_, c) => ({ wch: Math.min(50, Math.max(8, ...rows.slice(0, 200).map((r) => String(r[c] ?? '').length * 1.6))) }));
  const wb = X.utils.book_new();
  X.utils.book_append_sheet(wb, ws, sheetName);
  await saveBook(wb, filename);
}
const today = () => new Date().toLocaleDateString('sv').replaceAll('-', '');

$('#export-all').addEventListener('click', () => {
  const head = ['訂單編號', '下單時間', '狀態', '收件人', '手機', 'Email', '社群暱稱', '商品明細', '件數', '商品小計', '運費', '合計', '匯款末五碼',
    '回報匯款時間', '匯款補充', '確認收款時間', '寄送方式', '郵遞區號', '縣市', '鄉鎮區', '地址', 'i郵箱', '買家備註', '郵件號碼', '寄出時間', '給買家留言', '內部備註', '訂單連結'];
  const rows = filtered().map((o) => [o.order_no, new Date(o.created_at).toLocaleString('zh-TW'), o.status, o.name, o.phone, o.email, o.social,
    o.items.map(itemLine).join('\n'), o.items.reduce((n, i) => n + i.qty, 0), o.subtotal, o.ship_fee, o.total, o.pay_last5,
    fmtTime(o.reported_at, true), o.pay_note, fmtTime(o.paid_at, true),
    o.ship_name, o.zip, o.city, o.district, o.address, o.ipostbox, o.note, o.tracking_no, fmtTime(o.shipped_at, true), o.buyer_msg, o.admin_note, orderLink(o)]);
  downloadSheet([head, ...rows], `團購訂單_${today()}.xlsx`, '訂單');
});

// =============== 叫貨統計 ===============
$('#tally-unpaid').addEventListener('change', renderTally);
function tallyData() {
  const ok = $('#tally-unpaid').checked ? ['待付款', '已付款', '已寄出'] : ['已付款', '已寄出'];
  const map = new Map(); const customs = [];
  orders.filter((o) => ok.includes(o.status)).forEach((o) => o.items.forEach((i) => {
    const k = i.name + '｜' + (i.size || '-');
    map.set(k, (map.get(k) || 0) + i.qty);
    if (i.custom) customs.push([i.name, i.size, i.custom, i.qty, o.order_no, o.name]);
  }));
  const rows = [...map].map(([k, q]) => [...k.split('｜'), q]).sort((a, b) => a[0].localeCompare(b[0]) || sizeRank(a[1]) - sizeRank(b[1]));
  return { rows, customs };
}
const SIZE_ORDER = ['XXS', 'XS', 'S', 'M', 'L', 'XL', '2XL', 'XXL', '3XL', 'XXXL', '4XL', '5XL'];
const sizeRank = (x) => { const i = SIZE_ORDER.indexOf(String(x).toUpperCase()); return i < 0 ? 99 : i; };
function renderTally() {
  const { rows, customs } = tallyData();
  const total = rows.reduce((n, r) => n + r[2], 0);
  $('#tally').innerHTML = `
    <div class="tbl-wrap"><table><thead><tr><th>商品</th><th>尺寸</th><th>數量</th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td>${esc(r[0])}</td><td>${esc(r[1])}</td><td><b>${r[2]}</b></td></tr>`).join('') || '<tr><td colspan="3" class="muted">沒有資料</td></tr>'}
      <tr><td colspan="2"><b>合計</b></td><td><b>${total}</b></td></tr></tbody></table></div>
    ${customs.length ? `<h3 style="margin:18px 0 8px">客製印字清單（${customs.length}）</h3>
    <div class="tbl-wrap"><table><thead><tr><th>商品</th><th>尺寸</th><th>印字</th><th>數量</th><th>訂單</th><th>訂購人</th></tr></thead><tbody>
      ${customs.map((c) => `<tr>${c.map((v) => `<td>${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : ''}`;
}
$('#tally-csv').addEventListener('click', async () => {
  const { rows, customs } = tallyData();
  const X = await xlsx();
  const wb = X.utils.book_new();
  X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([['商品', '尺寸', '數量'], ...rows]), '叫貨統計');
  X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([['商品', '尺寸', '印字', '數量', '訂單編號', '訂購人'], ...customs]), '客製印字');
  await saveBook(wb, `叫貨統計_${today()}.xlsx`);
});

// =============== 郵局寄件匯出 ===============
const POST_KEY = 'gb.post';
const postPrefs = () => { try { return JSON.parse(localStorage.getItem(POST_KEY) || '{}'); } catch (_) { return {}; } };
const savePrefs = (p) => localStorage.setItem(POST_KEY, JSON.stringify({ ...postPrefs(), ...p }));

// 可以對應到郵局範本欄位的資料
const FIELDS = {
  '': '（留空）',
  recv_name: '收件人姓名',
  recv_phone: '收件人手機',
  recv_zip: '收件人郵遞區號',
  recv_addr: '收件人完整地址（含縣市區）',
  recv_addr_nozip: '收件人地址（不含郵遞區號）',
  recv_city: '收件人縣市',
  recv_district: '收件人鄉鎮區',
  recv_street: '收件人路段門牌（不含縣市區）',
  recv_email: '收件人 Email',
  addr_type: '地址類型（一般地址 / i郵箱）',
  order_no: '訂單編號',
  content: '內裝物品（預設文字）',
  items: '內裝物品（每單商品明細）',
  qty: '件數',
  total: '訂單金額',
  weight: '重量（預設值）',
  note: '備註（訂單編號＋買家備註）',
  s_name: '寄件人姓名',
  s_phone: '寄件人電話',
  s_zip: '寄件人郵遞區號',
  s_addr: '寄件人地址',
};
function guess(h) {
  const t = String(h).replace(/\s/g, '').replace(/^\*+|\*+$/g, '');
  if (/類型|種類|型態/.test(t) && /地址/.test(t)) return 'addr_type';
  const recv = /收件|收貨|收方/.test(t), send = /寄件|寄方|寄貨/.test(t);
  if (send) {
    if (/姓名|名稱|寄件人$/.test(t)) return 's_name';
    if (/電話|手機/.test(t)) return 's_phone';
    if (/郵遞|區號/.test(t)) return 's_zip';
    if (/地址/.test(t)) return 's_addr';
  }
  if (/郵遞|區號/.test(t)) return 'recv_zip';
  if (/手機|電話/.test(t)) return 'recv_phone';
  if (/地址/.test(t)) return 'recv_addr';
  if (/縣市/.test(t)) return 'recv_city';
  if (/鄉鎮|區域/.test(t)) return 'recv_district';
  if (/mail/i.test(t)) return 'recv_email';
  if ((recv && /姓名|名稱|人$/.test(t)) || t === '姓名') return 'recv_name';
  if (/內裝|內容|品名|物品/.test(t)) return 'content';
  if (/重量/.test(t)) return 'weight';
  if (/件數|數量/.test(t)) return 'qty';
  if (/訂單|參考|客戶編號|自訂/.test(t)) return 'order_no';
  if (/備註|附註|說明/.test(t)) return 'note';
  return '';
}

function senderPrefs() {
  return {
    s_name: $('#s-name').value.trim(), s_phone: $('#s-phone').value.trim(), s_zip: $('#s-zip').value.trim(),
    s_addr: $('#s-addr').value.trim(), content: $('#s-content').value.trim() || '衣服', weight: $('#s-weight').value.trim(),
  };
}
function value(o, key, sp) {
  switch (key) {
    case 'recv_name': return o.name;
    case 'recv_phone': return o.phone;
    case 'recv_zip': return o.ship_type === 'address' ? o.zip : '';
    case 'recv_addr': return o.ship_type === 'address' ? `${o.city}${o.district}${o.address}` : fullAddress(o);
    case 'recv_addr_nozip': return o.ship_type === 'address' ? `${o.city}${o.district}${o.address}` : fullAddress(o);
    case 'recv_city': return o.city || '';
    case 'recv_district': return o.district || '';
    case 'recv_street': return o.ship_type === 'address' ? o.address : fullAddress(o);
    case 'recv_email': return o.email || '';
    case 'addr_type': return o.ship_type === 'ipostbox' ? 'i郵箱' : '一般地址';
    case 'order_no': return o.order_no;
    case 'content': return sp.content;
    case 'items': return o.items.map(itemLine).join('、');
    case 'qty': return o.items.reduce((n, i) => n + i.qty, 0);
    case 'total': return o.total;
    case 'weight': return sp.weight;
    case 'note': return [o.order_no, o.note].filter(Boolean).join(' ');
    case 's_name': case 's_phone': case 's_zip': case 's_addr': return sp[key];
    default: return '';
  }
}
function postOrders() {
  const sts = $('#p-status').value.split(',');
  const types = [$('#p-addr').checked && 'address', $('#p-ibox').checked && 'ipostbox'].filter(Boolean);
  return orders.filter((o) => sts.includes(o.status) && types.includes(o.ship_type)).sort((a, b) => a.order_no.localeCompare(b.order_no));
}

function renderPost() {
  const p = postPrefs();
  for (const k of ['s-name', 's-phone', 's-zip', 's-addr', 's-content', 's-weight']) if (p[k] != null && !$('#' + k).value) $('#' + k).value = p[k];
  $('#p-count').textContent = `共 ${postOrders().length} 筆`;
  renderMap();
}
['#p-status', '#p-addr', '#p-ibox'].forEach((id) => $(id).addEventListener('change', () => { $('#p-count').textContent = `共 ${postOrders().length} 筆`; }));
['s-name', 's-phone', 's-zip', 's-addr', 's-content', 's-weight'].forEach((k) => $('#' + k).addEventListener('change', (e) => savePrefs({ [k]: e.target.value })));

// 範本：存在 localStorage（base64）＋ 使用的工作表 ＋ 標題列位置 ＋ 欄位對應
// 郵局範本（111年7月版之後）有「託運清單」與「託運清單(整段地址)」兩個分頁；
// 我們有完整地址，預設用「整段地址」那頁。郵局一個檔案最多 100 筆。
const POST_MAX_ROWS = 100;
async function readTemplate() {
  const p = postPrefs();
  if (!p.tplB64) return null;
  const X = await xlsx();
  const wb = X.read(p.tplB64, { type: 'base64' });
  return { wb, p };
}
function findHeaderRow(X, ws) {
  const rows = X.utils.sheet_to_json(ws, { header: 1, blankrows: true, defval: '' }).slice(0, 15);
  let best = 0, bestN = -1;
  rows.forEach((r, i) => { const n = r.filter((c) => String(c).trim()).length; if (n > bestN) { bestN = n; best = i; } });
  // sheet_to_json 從 !ref 的左上角開始算，換算回工作表的絕對位置
  const range = X.utils.decode_range(ws['!ref'] || 'A1');
  return { idx: range.s.r + best, col: range.s.c, headers: (rows[best] || []).map((c) => String(c).trim()) };
}
const isDataSheet = (name) => /託運|清單|郵件資料|寄件/.test(name) && !/說明|範例說明|代碼|注意/.test(name);
function pickSheet(names) {
  return names.find((n) => /整段/.test(n)) || names.find(isDataSheet) || names[0];
}
function analyzeSheet(X, wb, name) {
  const { idx, col, headers } = findHeaderRow(X, wb.Sheets[name]);
  return { tplSheet: name, tplHeaderRow: idx, tplCol: col, tplHeaders: headers, tplMap: headers.map(guess) };
}
$('#tpl-file').addEventListener('change', async (e) => {
  const f = e.target.files[0]; if (!f) return;
  const X = await xlsx();
  const buf = new Uint8Array(await f.arrayBuffer());
  const wb = X.read(buf, { type: 'array' });
  let b64 = ''; for (let i = 0; i < buf.length; i += 0x8000) b64 += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  try {
    savePrefs({ tplB64: btoa(b64), tplName: f.name, tplSheets: wb.SheetNames, ...analyzeSheet(X, wb, pickSheet(wb.SheetNames)) });
  } catch (_) { toast('範本檔太大，存不進瀏覽器（請改用通用格式）'); return; }
  toast('已讀取範本，請確認欄位對應');
  renderMap();
});
$('#tpl-clear').addEventListener('click', () => {
  savePrefs({ tplB64: null, tplName: null, tplSheets: null, tplSheet: null, tplHeaders: null, tplMap: null, tplHeaderRow: null });
  $('#tpl-file').value = ''; renderMap();
});
function renderMap() {
  const p = postPrefs();
  $('#tpl-info').textContent = p.tplName ? `目前範本：${p.tplName}` : '尚未上傳範本';
  if (!p.tplHeaders) { $('#tpl-map').innerHTML = ''; return; }
  const sheets = p.tplSheets || [p.tplSheet];
  $('#tpl-map').innerHTML = `
    <div class="toolbar">
      <label class="inline small">填入分頁
        <select id="tpl-sheet">${sheets.map((n) => `<option ${n === p.tplSheet ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>
      </label>
      <span class="muted small">標題在第 ${p.tplHeaderRow + 1} 列；有「整段地址」分頁時建議用它。</span>
    </div>
    <p class="muted small">左邊是郵局範本的欄位，右邊選要放哪個資料（紅字必填欄位請務必對應到）。</p>
    <div class="tbl-wrap"><table class="map-tbl"><thead><tr><th>#</th><th>郵局範本欄位</th><th>放入資料</th></tr></thead><tbody>
    ${p.tplHeaders.map((h, i) => h ? `<tr><td>${i + 1}</td><td>${esc(h)}</td><td><select data-i="${i}">${Object.entries(FIELDS).map(([k, l]) =>
      `<option value="${k}" ${p.tplMap[i] === k ? 'selected' : ''}>${l}</option>`).join('')}</select></td></tr>` : '').join('')}
    </tbody></table></div>`;
  $$('#tpl-map select[data-i]').forEach((sel) => sel.addEventListener('change', () => {
    const m = postPrefs().tplMap; m[+sel.dataset.i] = sel.value; savePrefs({ tplMap: m });
  }));
  $('#tpl-sheet').addEventListener('change', async (e) => {
    const t = await readTemplate(); const X = await xlsx();
    savePrefs(analyzeSheet(X, t.wb, e.target.value)); renderMap();
  });
}

// 清掉某分頁標題列以下的資料（範本裡的範例列）
function clearBelowHeader(X, ws, headerRow) {
  const range = X.utils.decode_range(ws['!ref'] || 'A1');
  for (let r = headerRow + 1; r <= range.e.r; r++) for (let c = range.s.c; c <= range.e.c; c++) delete ws[X.utils.encode_cell({ r, c })];
  range.e.r = Math.max(range.s.r, headerRow);
  ws['!ref'] = X.utils.encode_range(range);
}

$('#dl-post').addEventListener('click', async () => {
  const list = postOrders();
  if (!list.length) return toast('沒有符合條件的訂單');
  if (!(await readTemplate())) return toast('請先上傳郵局範本（或改用通用格式）');
  const X = await xlsx();
  const sp = senderPrefs();
  const parts = Math.ceil(list.length / POST_MAX_ROWS);
  for (let n = 0; n < parts; n++) {
    const t = await readTemplate();       // 每個檔案都從乾淨的範本開始
    const sheet = t.p.tplSheet && t.wb.Sheets[t.p.tplSheet] ? t.p.tplSheet : t.wb.SheetNames[0];
    // 其他「託運清單」類分頁的範例列也清掉，避免郵局把範例當成要寄的件
    for (const name of t.wb.SheetNames) {
      if (name === sheet || !isDataSheet(name)) continue;
      clearBelowHeader(X, t.wb.Sheets[name], findHeaderRow(X, t.wb.Sheets[name]).idx);
    }
    const ws = t.wb.Sheets[sheet];
    const start = t.p.tplHeaderRow + 1;
    clearBelowHeader(X, ws, t.p.tplHeaderRow);
    const range = X.utils.decode_range(ws['!ref'] || 'A1');
    const chunk = list.slice(n * POST_MAX_ROWS, (n + 1) * POST_MAX_ROWS);
    const rows = chunk.map((o) => t.p.tplMap.map((k) => value(o, k, sp) ?? ''));
    const col0 = t.p.tplCol || 0;
    X.utils.sheet_add_aoa(ws, rows, { origin: { r: start, c: col0 } });
    ws['!ref'] = X.utils.encode_range({ s: { r: Math.min(range.s.r, start), c: Math.min(range.s.c, col0) }, e: { r: start + rows.length - 1, c: Math.max(range.e.c, col0 + t.p.tplMap.length - 1) } });
    const ext = /\.xls$/i.test(t.p.tplName) ? 'xls' : 'xlsx';
    await saveBook(t.wb, `郵局寄件_${today()}${parts > 1 ? `_${n + 1}of${parts}` : ''}.${ext}`, ext === 'xls' ? 'biff8' : 'xlsx');
    if (n < parts - 1) await new Promise((r) => setTimeout(r, 600));   // 讓瀏覽器一個一個存
  }
  toast(parts > 1 ? `共 ${list.length} 筆，郵局一檔最多 100 筆，已分成 ${parts} 個檔案` : `已匯出 ${list.length} 筆`);
});
$('#dl-generic').addEventListener('click', () => {
  const list = postOrders();
  if (!list.length) return toast('沒有符合條件的訂單');
  const sp = senderPrefs();
  const head = ['訂單編號', '收件人姓名', '收件人手機', '收件人郵遞區號', '收件人地址', '內裝物品', '件數', '重量(g)', '備註', '寄件人姓名', '寄件人電話', '寄件人郵遞區號', '寄件人地址'];
  const keys = ['order_no', 'recv_name', 'recv_phone', 'recv_zip', 'recv_addr', 'content', 'qty', 'weight', 'note', 's_name', 's_phone', 's_zip', 's_addr'];
  downloadSheet([head, ...list.map((o) => keys.map((k) => value(o, k, sp)))], `郵局寄件_通用_${today()}.xlsx`, '寄件');
});


// =============== 團購設定 ===============
const TEXT_KEYS = ['title', 'intro', 'paymentInfo', 'notice', 'bankName', 'bankCode', 'bankAccount', 'bankHolder', 'contactLabel', 'contactUrl'];
async function loadConfig() {
  const { data, error } = await s.from('gb_config').select('data').eq('id', 1).maybeSingle();
  if (error) { toast('讀取設定失敗：' + errMsg(error)); return; }
  cfg = data?.data ? data.data : structuredClone(DEFAULT_CONFIG);
  // 舊版設定：單張 image → images[]
  for (const p of cfg.products || []) {
    if (!Array.isArray(p.images)) p.images = p.image ? [p.image] : [];
    delete p.image;
  }
  for (const k of Object.keys(DEFAULT_CONFIG)) if (cfg[k] === undefined && k !== 'products' && k !== 'shipping') cfg[k] = DEFAULT_CONFIG[k];
  if (!data) $('#cfg-msg').textContent = '這是範例設定，改好後按「儲存設定」就會生效。';
  fillConfig();
  renderSetupWarn();
}
function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso); const off = d.getTimezoneOffset();
  return new Date(d.getTime() - off * 60000).toISOString().slice(0, 16);
}
function fillConfig() {
  const f = $('#cfg-form');
  f.open.checked = !!cfg.open;
  f.deadline.value = toLocalInput(cfg.deadline);
  for (const k of TEXT_KEYS) f[k].value = cfg[k] || '';
  f.freeShipOver.value = cfg.freeShipOver || 0;
  f.payDays.value = cfg.payDays ?? 3;
  renderProdEditors();
  renderShipEditors();
}
const markDirty = () => { dirty = true; $('#cfg-msg').textContent = '有修改還沒儲存'; };
$('#cfg-form').addEventListener('input', markDirty);
window.addEventListener('beforeunload', (e) => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });

function imgStrip(list, kind) {
  return `<div class="img-strip">${list.map((src, j) => `
      <figure>${j === 0 && kind === 'images' ? '<span class="cover">封面</span>' : ''}<img src="${esc(src)}" alt="" />
        <div class="acts">${kind === 'images' ? `<button type="button" data-img="left" data-j="${j}" aria-label="往前">←</button>` : ''}<button type="button" data-img="del" data-kind="${kind}" data-j="${j}" aria-label="刪除圖片">✕</button>${kind === 'images' ? `<button type="button" data-img="right" data-j="${j}" aria-label="往後">→</button>` : ''}</div>
      </figure>`).join('')}
      ${kind === 'images' || !list.length ? `<label class="upl">＋<span>${kind === 'images' ? '上傳圖片' : '上傳尺寸表'}</span><input type="file" accept="image/*" ${kind === 'images' ? 'multiple' : ''} data-upload="${kind}" /></label>` : ''}
    </div>`;
}
function renderProdEditors() {
  $('#prod-list').innerHTML = (cfg.products || []).map((p, i) => `
    <div class="prod-edit" data-i="${i}">
      <div class="row" style="align-items:center;justify-content:space-between">
        <h3 style="margin:0">${esc(p.name || '未命名商品')}</h3>
        <div class="row" style="gap:6px">
          <button class="btn sm" type="button" data-act="up" aria-label="往上移">↑</button>
          <button class="btn sm" type="button" data-act="down" aria-label="往下移">↓</button>
          <button class="btn sm" type="button" data-act="del">刪除商品</button>
        </div>
      </div>
      <p class="label" style="margin-top:10px">商品圖片 <span class="opt">建議放正面、背面、細節，避免買錯</span></p>
      ${imgStrip(p.images || [], 'images')}
      <div class="row" style="margin-top:8px"><input class="grow" data-url="images" placeholder="或貼圖片網址 https://…" style="min-height:40px;padding:8px 12px;font-size:14px" /><button type="button" class="btn sm" data-act="addurl">加入</button></div>
      <div class="grid" style="margin-top:14px">
        <label>商品名稱<input data-k="name" value="${esc(p.name)}" /></label>
        <label>價格<input data-k="price" type="number" min="0" inputmode="numeric" value="${p.price ?? 0}" /></label>
        <label class="span2">尺寸（逗號分隔，沒有尺寸就留空）<input data-k="sizes" value="${esc(sizesToStr(p.sizes))}" placeholder="S, M, L, XL, 2XL+50" /></label>
        <label class="span2">簡短說明<input data-k="desc" value="${esc(p.desc || '')}" /></label>
        <label>客製欄位名稱（留空＝不開放）<input data-k="customLabel" value="${esc(p.customLabel || '')}" placeholder="背號/背名" /></label>
        <label>客製加價<input data-k="customFee" type="number" min="0" inputmode="numeric" value="${p.customFee || 0}" /></label>
        <label>客製提示文字<input data-k="customHint" value="${esc(p.customHint || '')}" placeholder="例：07 RABBIT" /></label>
        <label>客製最多幾個字<input data-k="customMax" type="number" min="1" max="40" inputmode="numeric" value="${p.customMax || 12}" /></label>
        <label class="span2">尺寸表文字（選填）<textarea data-k="sizeChart" rows="3">${esc(p.sizeChart || '')}</textarea></label>
      </div>
      <p class="label">尺寸表圖片 <span class="opt">選填</span></p>
      ${imgStrip(p.sizeChartImage ? [p.sizeChartImage] : [], 'chart')}
      <div class="row" style="margin-top:12px">
        <label class="inline"><input type="checkbox" data-k="customRequired" ${p.customRequired ? 'checked' : ''}/> 客製必填</label>
        <label class="inline"><input type="checkbox" data-k="soldOut" ${p.soldOut ? 'checked' : ''}/> 已售完</label>
      </div>
    </div>`).join('');
}
function renderShipEditors() {
  $('#ship-list').innerHTML = (cfg.shipping || []).map((sh, i) => `
    <div class="prod-edit" data-i="${i}">
      <div class="grid">
        <label>名稱<input data-k="name" value="${esc(sh.name)}" /></label>
        <label>運費<input data-k="fee" type="number" min="0" inputmode="numeric" value="${sh.fee || 0}" /></label>
        <label>類型<select data-k="type">${Object.entries(SHIP_TYPES).map(([k, l]) => `<option value="${k}" ${sh.type === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label style="align-self:end"><button class="btn sm" type="button" data-act="del">刪除這個方式</button></label>
      </div>
    </div>`).join('');
}

// 編輯欄位 → 直接寫回 cfg（按儲存才上傳）
$('#prod-list').addEventListener('input', (e) => {
  const box = e.target.closest('.prod-edit'); const k = e.target.dataset.k; if (!box || !k) return;
  const p = cfg.products[+box.dataset.i];
  if (k === 'sizes') p.sizes = parseSizes(e.target.value);
  else if (['price', 'customFee'].includes(k)) p[k] = Math.max(0, +e.target.value || 0);
  else if (k === 'customMax') p[k] = Math.min(40, Math.max(1, +e.target.value || 12));
  else if (['customRequired', 'soldOut'].includes(k)) p[k] = e.target.checked;
  else p[k] = e.target.value;
  if (k === 'name') box.querySelector('h3').textContent = e.target.value || '未命名商品';
});
$('#prod-list').addEventListener('change', async (e) => {
  const kind = e.target.dataset.upload; if (!kind || !e.target.files.length) return;
  const box = e.target.closest('.prod-edit'); const p = cfg.products[+box.dataset.i];
  const lab = e.target.closest('.upl'); lab.classList.add('busy'); lab.querySelector('span').textContent = '上傳中…';
  try {
    for (const f of [...e.target.files]) {
      const url = await uploadImage(f, p.id);
      if (kind === 'images') (p.images ||= []).push(url); else p.sizeChartImage = url;
    }
    markDirty(); toast('圖片已上傳，記得按「儲存設定」');
  } catch (ex) { toast('圖片處理失敗：' + errMsg(ex)); }
  renderProdEditors();
});
$('#prod-list').addEventListener('click', (e) => {
  const box = e.target.closest('.prod-edit'); if (!box) return;
  const i = +box.dataset.i; const arr = cfg.products; const p = arr[i];
  const im = e.target.closest('[data-img]');
  if (im) {
    const j = +im.dataset.j; const L = p.images || [];
    if (im.dataset.img === 'del') { if (im.dataset.kind === 'chart') p.sizeChartImage = ''; else L.splice(j, 1); }
    if (im.dataset.img === 'left' && j > 0) [L[j - 1], L[j]] = [L[j], L[j - 1]];
    if (im.dataset.img === 'right' && j < L.length - 1) [L[j + 1], L[j]] = [L[j], L[j + 1]];
    markDirty(); renderProdEditors(); return;
  }
  const act = e.target.closest('[data-act]')?.dataset.act; if (!act) return;
  if (act === 'addurl') {
    const v = box.querySelector('[data-url]').value.trim();
    if (!/^(https?:\/\/|\/|images\/)/.test(v)) return toast('請貼 https:// 開頭的圖片網址');
    (p.images ||= []).push(v); markDirty(); renderProdEditors(); return;
  }
  if (act === 'del' && confirm(`刪除「${p.name}」？（已下的訂單不受影響）`)) arr.splice(i, 1);
  else if (act === 'del') return;
  if (act === 'up' && i > 0) [arr[i - 1], arr[i]] = [arr[i], arr[i - 1]];
  if (act === 'down' && i < arr.length - 1) [arr[i + 1], arr[i]] = [arr[i], arr[i + 1]];
  markDirty(); renderProdEditors();
});
$('#add-prod').addEventListener('click', () => {
  (cfg.products ||= []).push({ id: 'p' + uid(), name: '新商品', price: 0, images: [], desc: '', sizes: parseSizes('S, M, L, XL'), sizeChart: '', sizeChartImage: '', customLabel: '', customHint: '', customMax: 12, customFee: 0, customRequired: false, soldOut: false });
  markDirty(); renderProdEditors();
  $('#prod-list .prod-edit:last-child')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
});
$('#ship-list').addEventListener('input', (e) => {
  const box = e.target.closest('.prod-edit'); const k = e.target.dataset.k; if (!box || !k) return;
  const sh = cfg.shipping[+box.dataset.i];
  sh[k] = k === 'fee' ? Math.max(0, +e.target.value || 0) : e.target.value;
});
$('#ship-list').addEventListener('click', (e) => {
  if (e.target.dataset.act !== 'del') return;
  cfg.shipping.splice(+e.target.closest('.prod-edit').dataset.i, 1); markDirty(); renderShipEditors();
});
$('#add-ship').addEventListener('click', () => {
  (cfg.shipping ||= []).push({ id: 's' + uid(), name: '郵局宅配', fee: 80, type: 'address' });
  markDirty(); renderShipEditors();
});

$('#cfg-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  cfg.open = f.open.checked;
  cfg.deadline = f.deadline.value ? new Date(f.deadline.value).toISOString() : '';
  for (const k of TEXT_KEYS) cfg[k] = k === 'intro' || k === 'notice' || k === 'paymentInfo' ? f[k].value : f[k].value.trim();
  cfg.bankAccount = cfg.bankAccount.replace(/[\s-]/g, '');
  cfg.freeShipOver = Math.max(0, +f.freeShipOver.value || 0);
  cfg.payDays = Math.max(0, Math.min(60, +f.payDays.value || 0));
  if (!(cfg.products || []).length) return toast('至少要有一個商品');
  if (!(cfg.shipping || []).length) return toast('至少要有一種寄送方式');
  if (cfg.products.some((p) => !String(p.name).trim())) return toast('有商品沒填名稱');
  if (cfg.contactUrl && !/^https?:\/\//.test(cfg.contactUrl)) return toast('聯絡連結要 https:// 開頭');
  const btn = f.querySelector('button[type=submit]'); btn.disabled = true;
  const { error } = await s.from('gb_config').upsert({ id: 1, data: cfg, updated_at: new Date().toISOString() });
  btn.disabled = false;
  if (error) { $('#cfg-msg').textContent = '儲存失敗：' + errMsg(error); return; }
  dirty = false;
  $('#cfg-msg').textContent = '✓ 已儲存 ' + new Date().toLocaleTimeString('zh-TW') + (cfg.open ? '・目前開放下單中' : '・目前「未開放」下單');
  renderSetupWarn();
  toast('設定已儲存');
});

// ---------- 圖片：壓縮後上傳到 Supabase Storage（gb-images），失敗就退回存進設定檔 ----------
function loadImg(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('讀不到這張圖片'));
    img.src = URL.createObjectURL(file);
  });
}
function draw(img, max) {
  const r = Math.min(1, max / Math.max(img.width, img.height));
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * r); c.height = Math.round(img.height * r);
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.drawImage(img, 0, 0, c.width, c.height);
  return c;
}
let storageOk = true;
async function uploadImage(file, pid) {
  const img = await loadImg(file);
  try {
    if (storageOk) {
      try {
        const blob = await new Promise((r) => draw(img, 1400).toBlob(r, 'image/jpeg', 0.85));
        const path = `products/${pid}/${Date.now()}-${uid()}.jpg`;
        const { error } = await s.storage.from('gb-images').upload(path, blob, { contentType: 'image/jpeg', cacheControl: '31536000', upsert: false });
        if (error) throw error;
        return s.storage.from('gb-images').getPublicUrl(path).data.publicUrl;
      } catch (ex) {
        storageOk = false;
        console.warn('storage upload failed', ex);
        toast('圖片空間還沒設定好，先把小圖存進設定檔（建議重新執行 groupbuy.sql）', 5000);
      }
    }
    return draw(img, 640).toDataURL('image/jpeg', 0.78);
  } finally { URL.revokeObjectURL(img.src); }
}

boot().catch((e) => toast('啟動失敗：' + errMsg(e)));
