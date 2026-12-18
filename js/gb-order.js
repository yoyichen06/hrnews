// 買家頁：選商品 → 填寄送資料 → 確認 → 送出（價格由伺服器重算）→ 匯款回報 → 查進度。
import {
  sb, $, $$, money, esc, toast, hideToast, copyText, errMsg, fullAddress, productImages,
  fmtTime, timeLeft, statusInfo, LINKS,
} from './gb-common.js';
import { TW_ZIP } from './tw-zip.js';

const K_CART = 'gb.cart', K_ME = 'gb.me', K_MINE = 'gb.myOrders';
// 全形數字也接受（有些注音鍵盤會打出全形）
const digits = (v) => String(v || '').normalize('NFKC').replace(/\D/g, '');
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (_) { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} };

let cfg = null;
let cart = load(K_CART, []);   // [{pid,size,custom,qty}]
const pick = {};               // 每張商品卡目前選的 {size, qty}
const form = $('#gb-form');
const F = (n) => form.elements.namedItem(n);
let client = null;
let cfgDone; const cfgReady = new Promise((r) => { cfgDone = r; });
let shopClosed = false;
const db = async () => (client ||= await sb());

// =================================================================
// 分頁
// =================================================================
function showView(v) {
  $$('.tab').forEach((b) => b.classList.toggle('on', b.dataset.tab === v));
  $('#view-shop').classList.toggle('hidden', v !== 'shop');
  $('#view-track').classList.toggle('hidden', v !== 'track');
  updateBar();
  if (v === 'track' && !$('#track-detail').innerHTML) renderMine();
}
$$('.tab').forEach((b) => b.addEventListener('click', () => {
  if (b.dataset.tab === 'track') closeDetail(); else setUrl();
  showView(b.dataset.tab);
  toTop();
}));
// 捲到內容最上面（扣掉黏在上方的分頁列）
function toTop(el) {
  const y = (el || $('#main')).getBoundingClientRect().top + window.scrollY - $('.tabs').offsetHeight - 8;
  window.scrollTo({ top: Math.max(0, y), behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}
function setUrl(params) {
  const u = new URL(location.href); u.search = ''; u.hash = '';
  if (params) Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
  history.replaceState(null, '', u);
}

// =================================================================
// 載入設定
// =================================================================
async function init() {
  initAddress();
  restoreMe();
  updateMineCount();
  const qs = new URLSearchParams(location.search);
  if (qs.get('o') && qs.get('k')) { showView('track'); openDetail(qs.get('o'), qs.get('k')); }
  else if (location.hash === '#track') showView('track');

  try {
    const s = await db();
    const [{ data, error }, stats] = await Promise.all([
      s.from('gb_config').select('data').eq('id', 1).maybeSingle(),
      s.rpc('gb_public_stats').then((r) => r.data, () => null),
    ]);
    if (error) throw error;
    cfg = data?.data || null;
    cfgDone();
    if (stats?.orders > 0) { const el = $('#gb-stats'); el.textContent = `🔥 已有 ${stats.orders} 人跟團`; el.classList.remove('hidden'); }
  } catch (e) {
    cfgDone();
    $('#shop-loading').outerHTML = `<div class="card center"><p>載入失敗：${esc(errMsg(e))}</p><button class="btn" type="button" onclick="location.reload()">重新整理</button></div>`;
    return;
  }
  $('#shop-loading').classList.add('hidden');
  if (!cfg) return closed('團購還沒開始，敬請期待！');

  document.title = cfg.title || document.title;
  $('#gb-title').textContent = cfg.title || '團購';
  $('#gb-intro').textContent = cfg.intro || '';
  if (cfg.contactUrl) $('#foot-contact').innerHTML = `<a class="btn ghost" href="${esc(cfg.contactUrl)}" target="_blank" rel="noopener">💬 ${esc(cfg.contactLabel || '聯絡主揪')}</a>`;

  const expired = cfg.deadline && Date.now() > new Date(cfg.deadline).getTime();
  renderDeadline();
  setInterval(renderDeadline, 60e3);
  if (!cfg.open || expired) return closed(expired ? '這團已經截止囉，謝謝大家支持！🐰' : '目前暫停收單，開放時間請留意社群公告。');

  renderProducts();
  renderShipping();
  renderNotice();
  sanitizeCart();
  renderCart();
  form.classList.remove('hidden');
  updateBar();
}
function closed(msg) {
  shopClosed = true; $('#gb-deadline').classList.add('hidden');
  const c = $('#shop-closed');
  c.innerHTML = `<p class="big">${esc(msg)}</p><p class="hint">已經下單的人可以到「我的訂單」看進度。</p>
    <button type="button" class="btn primary" id="go-track">查我的訂單</button>`;
  c.classList.remove('hidden');
  $('#go-track').addEventListener('click', () => showView('track'));
}
function renderDeadline() {
  const el = $('#gb-deadline');
  if (!cfg?.deadline || shopClosed) return;
  const left = timeLeft(cfg.deadline);
  el.textContent = left ? `⏰ 還剩 ${left}截止（${fmtTime(cfg.deadline)}）` : `已於 ${fmtTime(cfg.deadline)} 截止`;
  el.classList.toggle('urgent', !!left && new Date(cfg.deadline) - Date.now() < 864e5);
  el.classList.remove('hidden');
}
function renderNotice() {
  const parts = [];
  if (cfg.notice) parts.push(`<h3>注意事項</h3><pre>${esc(cfg.notice)}</pre>`);
  parts.push(`<h3>怎麼付款？</h3><p>送出訂單後會拿到<b>訂單編號</b>和<b>應匯金額</b>，請匯款到主揪帳戶，匯款備註填訂單編號，匯完回來按「我已匯款」回報帳號末五碼。主揪確認收到後，訂單狀態會變成「已確認收款」。</p>`);
  const n = $('#notice'); n.innerHTML = parts.join(''); n.classList.remove('hidden');
}

// =================================================================
// 商品
// =================================================================
const product = (id) => (cfg.products || []).find((p) => p.id === id);
const sizeOf = (p, name) => (p.sizes || []).find((s) => s.name === name);
function unitPrice(p, size, custom) {
  const s = sizeOf(p, size);
  return (+p.price || 0) + (s ? +s.extra || 0 : 0) + (p.customLabel && custom ? +p.customFee || 0 : 0);
}
const needSize = (p) => (p.sizes || []).length > 0;

function galleryHTML(p) {
  const imgs = productImages(p);
  if (!imgs.length) return `<div class="gallery noimg"><span class="logo"></span><small>圖片準備中</small></div>`;
  return `<div class="gallery" data-pid="${esc(p.id)}">
      <div class="slides">${imgs.map((src, i) => `<button type="button" class="slide" data-zoom="${i}" aria-label="放大第 ${i + 1} 張圖"><img src="${esc(src)}" alt="${esc(p.name)} 圖 ${i + 1}" loading="${i ? 'lazy' : 'eager'}" /></button>`).join('')}</div>
      ${imgs.length > 1 ? `<span class="gal-count">1 / ${imgs.length}</span><div class="dots">${imgs.map((_, i) => `<i class="${i ? '' : 'on'}"></i>`).join('')}</div>` : ''}
      <span class="zoom-hint">🔍 點圖放大</span>
    </div>`;
}

function renderProducts() {
  const box = $('#products');
  box.innerHTML = (cfg.products || []).map((p) => {
    const extras = (p.sizes || []).some((s) => s.extra);
    const hasChart = p.sizeChart || p.sizeChartImage;
    return `
    <article class="product${p.soldOut ? ' sold' : ''}" data-pid="${esc(p.id)}">
      ${galleryHTML(p)}
      <div class="p-body">
        <div class="p-top">
          <h3>${esc(p.name)}</h3>
          <p class="price">${money(p.price)}${extras ? '<small> 起</small>' : ''}</p>
        </div>
        ${p.desc ? `<p class="desc">${esc(p.desc)}</p>` : ''}
        ${p.soldOut ? '<p class="sold-tag">已售完，謝謝支持！</p>' : `
        ${needSize(p) ? `
          <div class="opt-head"><span class="label">尺寸 <b class="req">必選</b></span>${hasChart ? `<button type="button" class="link" data-chart="${esc(p.id)}">📏 看尺寸表</button>` : ''}</div>
          <div class="sizes" role="radiogroup" aria-label="${esc(p.name)} 尺寸">${p.sizes.map((s) => `
            <button type="button" class="size" role="radio" aria-checked="false" data-size="${esc(s.name)}">${esc(s.name)}${s.extra ? `<small>+${s.extra}</small>` : ''}</button>`).join('')}
          </div>` : ''}
        ${p.customLabel ? `
          <div class="field custom-field">
            <label for="cus-${esc(p.id)}">${esc(p.customLabel)} ${p.customRequired ? '<b class="req">必填</b>' : '<span class="opt">選填</span>'}${p.customFee ? ` <span class="fee">+${p.customFee} 元</span>` : ''}</label>
            <input class="custom" id="cus-${esc(p.id)}" maxlength="${+p.customMax || 12}" placeholder="${esc(p.customHint || '想印的字')}" autocomplete="off" />
            <p class="hint"><span class="cnt">0</span>/${+p.customMax || 12} 字・送出後不能改，請確認拼字大小寫</p>
          </div>` : ''}
        <p class="picked" aria-live="polite"></p>
        <div class="add-row">
          <div class="stepper" aria-label="數量"><button type="button" data-d="-1" aria-label="減少">−</button><output class="qty">1</output><button type="button" data-d="1" aria-label="增加">＋</button></div>
          <button type="button" class="btn add">${needSize(p) ? '先選尺寸' : '加入清單'}</button>
        </div>`}
      </div>
    </article>`;
  }).join('');

  $$('.product', box).forEach((card) => {
    const p = product(card.dataset.pid);
    pick[p.id] = { size: '', qty: 1 };
    refreshCard(card);
  });
  $$('.gallery .slides', box).forEach(bindGallery);
}

function refreshCard(card) {
  const p = product(card.dataset.pid); if (!p || p.soldOut) return;
  const st = pick[p.id];
  const custom = (card.querySelector('.custom')?.value || '').trim();
  $$('.size', card).forEach((b) => { const on = b.dataset.size === st.size; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
  card.querySelector('.qty').textContent = st.qty;
  const cnt = card.querySelector('.cnt'); if (cnt) cnt.textContent = [...custom].length;
  const add = card.querySelector('.add');
  const ready = !needSize(p) || st.size;
  add.textContent = ready ? '加入清單' : '先選尺寸';
  add.classList.toggle('primary', !!ready);
  const parts = [st.size && `${st.size} 號`, custom && `印「${custom}」`, `${st.qty} 件`].filter(Boolean);
  card.querySelector('.picked').innerHTML = ready && isPending(p)
    ? `已選：${esc(parts.join('・'))}　<b>${money(unitPrice(p, st.size, custom) * st.qty)}</b>`
    : '';
  updateBar();
}
// 選好了但還沒按「加入清單」的商品（結帳時會自動幫忙加進去，免得漏買）
function isPending(p) {
  const st = pick[p.id]; if (!st || p.soldOut) return false;
  return needSize(p) ? !!st.size : !!st.touched;
}
function pendingPicks() {
  if (!cfg) return [];
  return $$('#products .product').map((card) => ({ card, p: product(card.dataset.pid) })).filter(({ p }) => p && isPending(p));
}

$('#products').addEventListener('click', (e) => {
  const card = e.target.closest('.product'); if (!card) return;
  const p = product(card.dataset.pid); const st = pick[p.id];
  const sizeBtn = e.target.closest('.size');
  if (sizeBtn) { st.size = sizeBtn.dataset.size; card.classList.remove('need'); refreshCard(card); return; }
  const step = e.target.closest('.stepper button');
  if (step) { st.qty = Math.min(99, Math.max(1, st.qty + +step.dataset.d)); st.touched = true; refreshCard(card); return; }
  const zoom = e.target.closest('[data-zoom]');
  if (zoom) { openLightbox(p, +zoom.dataset.zoom); return; }
  const chart = e.target.closest('[data-chart]');
  if (chart) { openChart(p); return; }
  if (e.target.closest('.add')) addToCart(card, p);
});
$('#products').addEventListener('input', (e) => {
  if (!e.target.classList.contains('custom')) return;
  const card = e.target.closest('.product'); card.classList.remove('need-custom');
  pick[card.dataset.pid].touched = !!e.target.value.trim() || pick[card.dataset.pid].touched; refreshCard(card);
});

function addToCart(card, p, quiet = false) {
  const st = pick[p.id];
  const input = card.querySelector('.custom');
  const custom = (input?.value || '').trim();
  if (needSize(p) && !st.size) {
    card.classList.add('need'); card.querySelector('.sizes').scrollIntoView({ behavior: 'smooth', block: 'center' });
    toast('請先選尺寸喔 👕'); return false;
  }
  if (p.customLabel && p.customRequired && !custom) {
    card.classList.add('need-custom'); input.scrollIntoView({ behavior: 'smooth', block: 'center' }); input.focus({ preventScroll: true });
    toast(`請填寫${p.customLabel}`); return false;
  }
  const same = cart.find((c) => c.pid === p.id && c.size === st.size && c.custom === custom);
  if (same) same.qty = Math.min(99, same.qty + st.qty); else cart.push({ pid: p.id, size: st.size, custom, qty: st.qty });
  const added = `${p.name}${st.size ? ' ' + st.size : ''}${custom ? `「${custom}」` : ''} ×${st.qty}`;
  if (input) input.value = '';
  st.qty = 1; st.size = ''; st.touched = false;
  refreshCard(card);
  renderCart();
  const btn = card.querySelector('.add');
  btn.textContent = '✓ 已加入'; btn.classList.add('done');
  setTimeout(() => { btn.classList.remove('done'); refreshCard(card); }, 1200);
  if (!quiet) toast(`已加入：${added}`);
  bump();
  return added;
}
function bump() { const b = $('#bar'); b.classList.remove('bump'); void b.offsetWidth; b.classList.add('bump'); }

// 圖庫：滑動、點點、放大
function bindGallery(slides) {
  const gal = slides.parentElement; const n = slides.children.length;
  slides.addEventListener('scroll', () => {
    const i = Math.round(slides.scrollLeft / slides.clientWidth);
    const c = gal.querySelector('.gal-count'); if (c) c.textContent = `${i + 1} / ${n}`;
    $$('.dots i', gal).forEach((d, k) => d.classList.toggle('on', k === i));
  }, { passive: true });
}
let lb = { imgs: [], i: 0, name: '' };
function openLightbox(p, i) {
  lastFocus = document.activeElement;
  lb = { imgs: productImages(p), i, name: p.name };
  showLb(); $('#lightbox').classList.remove('hidden'); document.body.classList.add('lock');
  $('#lightbox .lb-x').focus();
}
function showLb() {
  $('#lb-img').src = lb.imgs[lb.i]; $('#lb-img').alt = `${lb.name} 圖 ${lb.i + 1}`;
  $('#lb-cap').textContent = `${lb.name}　${lb.i + 1} / ${lb.imgs.length}`;
  $$('.lb-nav').forEach((b) => b.classList.toggle('hidden', lb.imgs.length < 2));
}
function lbGo(d) { lb.i = (lb.i + d + lb.imgs.length) % lb.imgs.length; showLb(); }
function closeLb() { $('#lightbox').classList.add('hidden'); document.body.classList.remove('lock'); if (lastFocus?.isConnected) lastFocus.focus({ preventScroll: true }); }
$('#lightbox').addEventListener('click', (e) => {
  const a = e.target.closest('[data-lb]')?.dataset.lb;
  if (a === 'prev') lbGo(-1); else if (a === 'next') lbGo(1); else if (a === 'close' || e.target.id === 'lightbox' || e.target.tagName === 'FIGURE') closeLb();
});
let tx = null;
$('#lightbox').addEventListener('touchstart', (e) => { tx = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
$('#lightbox').addEventListener('touchend', (e) => { if (tx == null) return; const dx = e.changedTouches[0].clientX - tx; if (Math.abs(dx) > 50) lbGo(dx < 0 ? 1 : -1); tx = null; });
document.addEventListener('keydown', (e) => {
  if (!$('#lightbox').classList.contains('hidden')) { if (e.key === 'Escape') closeLb(); if (e.key === 'ArrowLeft') lbGo(-1); if (e.key === 'ArrowRight') lbGo(1); return; }
  if (e.key === 'Escape') $$('.sheet:not(.hidden)').forEach(closeSheet);
});

function openChart(p) {
  $('#sc-title').textContent = `${p.name}・尺寸表`;
  $('#sc-body').innerHTML = `${p.sizeChartImage ? `<img class="chart-img" src="${esc(p.sizeChartImage)}" alt="${esc(p.name)} 尺寸表" />` : ''}
    ${p.sizeChart ? `<pre class="chart-txt">${esc(p.sizeChart)}</pre>` : ''}
    <p class="hint">拿一件自己常穿的衣服平放量胸寬（腋下到腋下）比對最準。</p>`;
  openSheet($('#sizechart'));
}

// =================================================================
// 購物清單
// =================================================================
function sanitizeCart() {
  cart = cart.filter((c) => { const p = product(c.pid); return p && !p.soldOut && (!needSize(p) || sizeOf(p, c.size)); });
  save(K_CART, cart);
}
function renderCart() {
  save(K_CART, cart);
  const ul = $('#cart');
  ul.innerHTML = cart.map((c, i) => {
    const p = product(c.pid); const img = productImages(p)[0];
    return `<li>
      ${img ? `<img class="thumb" src="${esc(img)}" alt="" />` : '<span class="thumb ph"></span>'}
      <div class="ci">
        <b>${esc(p.name)}</b>
        <span class="tags">${c.size ? `<select class="csize" data-i="${i}" aria-label="${esc(p.name)} 尺寸">${p.sizes.map((z) => `<option value="${esc(z.name)}" ${z.name === c.size ? 'selected' : ''}>${esc(z.name)}${z.extra ? ` (+${z.extra})` : ''}</option>`).join('')}</select>` : ''}${c.custom ? `<em class="cus">印「${esc(c.custom)}」</em>` : ''}</span>
        <span class="unit">${money(unitPrice(p, c.size, c.custom))} / 件</span>
      </div>
      <div class="cr">
        <div class="stepper sm"><button type="button" data-i="${i}" data-d="-1" aria-label="減少">−</button><output>${c.qty}</output><button type="button" data-i="${i}" data-d="1" aria-label="增加">＋</button></div>
        <b class="cp">${money(unitPrice(p, c.size, c.custom) * c.qty)}</b>
      </div>
      <button type="button" class="x" data-rm="${i}" aria-label="移除 ${esc(p.name)}">✕</button>
    </li>`;
  }).join('');
  $('#cart-empty').classList.toggle('hidden', cart.length > 0);
  $('#cart-clear').classList.toggle('hidden', cart.length < 2);
  $('.steps li:nth-child(2)')?.classList.toggle('on', cart.length > 0);
  updateBar();
}
$('#cart').addEventListener('click', (e) => {
  const st = e.target.closest('[data-d]');
  if (st) {
    const c = cart[+st.dataset.i];
    if (c.qty + +st.dataset.d < 1) return removeItem(+st.dataset.i);
    c.qty = Math.min(99, c.qty + +st.dataset.d); renderCart(); return;
  }
  const rm = e.target.closest('[data-rm]'); if (rm) removeItem(+rm.dataset.rm);
});
$('#cart').addEventListener('change', (e) => {
  if (!e.target.classList.contains('csize')) return;
  const i = +e.target.dataset.i; const c = cart[i];
  const same = cart.find((x, j) => j !== i && x.pid === c.pid && x.size === e.target.value && x.custom === c.custom);
  if (same) { same.qty = Math.min(99, same.qty + c.qty); cart.splice(i, 1); } else c.size = e.target.value;
  renderCart(); toast(`已改成 ${e.target.value} 號`);
});
function removeItem(i) {
  const [gone] = cart.splice(i, 1); renderCart();
  undoToast(`已移除 ${product(gone.pid).name}`, () => { cart.splice(i, 0, gone); renderCart(); });
}
$('#cart-clear').addEventListener('click', () => {
  const old = cart; cart = []; renderCart();
  undoToast('已清空清單', () => { cart = old; renderCart(); });
});
function undoToast(msg, undo) {
  toast(msg, 4000);
  const t = $('#gb-toast'); const b = document.createElement('button');
  b.type = 'button'; b.className = 'undo'; b.textContent = '復原';
  b.onclick = () => { undo(); t.classList.remove('show'); };
  t.appendChild(b);
}

// =================================================================
// 寄送資料
// =================================================================
function renderShipping() {
  const icons = { address: '📦', ipostbox: '🏤', pickup: '🤝' };
  const desc = { address: '寄到你家或公司', ipostbox: '24 小時自取，到貨簡訊通知', pickup: '活動現場領取' };
  $('#ship').innerHTML = (cfg.shipping || []).map((s) => `
    <label class="ship"><input type="radio" name="ship" value="${esc(s.id)}" />
      <span class="si">${icons[s.type] || '📦'}</span>
      <span class="sn"><b>${esc(s.name)}</b><small>${desc[s.type] || ''}</small></span>
      <b class="sf">${s.fee ? money(s.fee) : '免運'}</b></label>`).join('')
    + (cfg.freeShipOver ? `<p class="hint">🎁 商品滿 ${money(cfg.freeShipOver)} 免運費</p>` : '');
  const me = load(K_ME, {});
  const def = (cfg.shipping || []).find((s) => s.id === me?.ship) || (cfg.shipping || [])[0];
  if (def) form.querySelector(`input[name=ship][value="${CSS.escape(def.id)}"]`).checked = true;
  $$('input[name=ship]').forEach((r) => r.addEventListener('change', onShip));
  $('#ibox-link').href = LINKS.ibox;
  onShip();
}
const curShip = () => (cfg?.shipping || []).find((s) => s.id === form.querySelector('input[name=ship]:checked')?.value) || null;
function onShip() {
  const t = curShip()?.type;
  $('#ship-address').classList.toggle('hidden', t !== 'address');
  $('#ship-ipostbox').classList.toggle('hidden', t !== 'ipostbox');
  $('#ship-pickup').classList.toggle('hidden', t !== 'pickup');
  clearErr($('#ship'));
  updateBar();
}
function initAddress() {
  F('city').innerHTML = '<option value="">請選擇</option>' + Object.keys(TW_ZIP).map((c) => `<option>${c}</option>`).join('');
  F('city').addEventListener('change', () => fillDistricts());
  F('district').addEventListener('change', () => { $('#zip').textContent = F('district').selectedOptions[0]?.dataset.zip || '---'; });
}
function fillDistricts(sel = '') {
  const list = TW_ZIP[F('city').value] || [];
  F('district').innerHTML = `<option value="">${list.length ? '請選擇' : '先選縣市'}</option>` + list.map(([d, z]) => `<option value="${d}" data-zip="${z}" ${d === sel ? 'selected' : ''}>${z} ${d}</option>`).join('');
  $('#zip').textContent = F('district').selectedOptions[0]?.dataset.zip || '---';
}
function restoreMe() {
  const me = load(K_ME, null); if (!me) return;
  for (const k of ['rname', 'phone', 'social', 'email', 'address', 'ipostbox']) if (me[k]) F(k).value = me[k];
  if (me.city) { F('city').value = me.city; fillDistricts(me.district); }
}
function saveMe() {
  if (!$('#f-remember').checked) { localStorage.removeItem(K_ME); return; }
  const me = {}; for (const k of ['rname', 'phone', 'social', 'email', 'city', 'district', 'address', 'ipostbox']) me[k] = F(k).value.trim();
  me.ship = curShip()?.id; save(K_ME, me);
}
// 手機自動整理成數字
const onlyDigits = (e) => { const v = digits(e.target.value); if (v !== e.target.value) e.target.value = v; };
F('phone').addEventListener('input', onlyDigits);
$('#l-phone').addEventListener('input', onlyDigits);
$('#l-no').addEventListener('input', onlyDigits);
form.addEventListener('input', (e) => clearErr(e.target.closest('.field') || e.target));
form.addEventListener('change', (e) => clearErr(e.target.closest('.field') || e.target));

// =================================================================
// 金額 / 底部列
// =================================================================
function totals(pend = []) {
  const extra = pend.map(({ card, p }) => ({ pid: p.id, size: pick[p.id].size, custom: (card.querySelector('.custom')?.value || '').trim(), qty: pick[p.id].qty }));
  const all = cart.concat(extra);
  const sub = all.reduce((n, c) => n + unitPrice(product(c.pid), c.size, c.custom) * c.qty, 0);
  const ship = curShip();
  let fee = ship?.fee || 0;
  const free = !!(cfg.freeShipOver && sub >= cfg.freeShipOver);
  if (free) fee = 0;
  return { sub, fee, total: sub + fee, pcs: all.reduce((n, c) => n + c.qty, 0), ship, free };
}
function updateBar() {
  const bar = $('#bar');
  const show = !!cfg && !$('#view-shop').classList.contains('hidden') && !form.classList.contains('hidden');
  bar.classList.toggle('hidden', !show);
  document.body.classList.toggle('has-bar', show);
  if (!show) return;
  const pend = pendingPicks();
  const t = totals(pend);
  const pp = pend.reduce((n, { p }) => n + pick[p.id].qty, 0);
  $('#bar-count').textContent = t.pcs ? `${t.pcs} 件${pp ? `（${pp} 件還沒加入）` : ''}` : '還沒選商品';
  $('#bar-total').textContent = money(t.pcs ? t.total : 0);
  $('#bar-ship').textContent = t.pcs ? (t.ship ? (t.fee ? `含運費 ${t.fee}` : (t.free ? '已達免運' : '免運')) : '') : '';
  $('#bar-btn').textContent = pp ? '加入並結帳 →' : t.pcs ? '確認訂單 →' : '先選商品';
}
$('#bar-btn').addEventListener('click', () => {
  const pend = pendingPicks();
  if (pend.length) {
    for (const { card, p } of pend) {
      const st = pick[p.id]; const custom = (card.querySelector('.custom')?.value || '').trim();
      const key = { pid: p.id, size: st.size, custom, qty: st.qty };
      if (!addToCart(card, p, true)) return;
      autoAdded.push(key);
    }
  }
  if (!cart.length) { $('#products').scrollIntoView({ behavior: 'smooth' }); return toast('先挑商品、選好尺寸，按「加入清單」'); }
  if (!validate()) { if (autoAdded.length) toast(`已幫你把剛選的 ${autoAdded.length} 項加入清單；還有資料要填喔`, 3500); return; }
  openConfirm();
});
let autoAdded = [];   // 結帳時自動幫忙加入的（在確認視窗提醒，可一鍵移除）

// =================================================================
// 驗證
// =================================================================
function setErr(el, msg) {
  const field = el.closest?.('.field') || el;
  field.classList.add('invalid');
  let p = field.querySelector(':scope > .err-msg');
  if (!p) { p = document.createElement('p'); p.className = 'err-msg'; field.appendChild(p); }
  p.textContent = msg;
}
function clearErr(el) {
  if (!el) return; const field = el.closest?.('.field') || el;
  field.classList.remove('invalid'); const p = field.querySelector(':scope > .err-msg'); if (p) p.textContent = '';
}
function validate() {
  $$('.invalid', form).forEach(clearErr);
  const bad = [];
  const req = (name, msg, ok = (v) => v) => { const el = F(name); if (!ok(el.value.trim())) { setErr(el, msg); bad.push(el); } };
  req('rname', '請填收件人姓名');
  req('phone', '手機格式是 09 開頭共 10 碼', (v) => /^09\d{8}$/.test(v));
  if (F('email').value.trim()) req('email', 'Email 格式好像不對', (v) => /^\S+@\S+\.\S+$/.test(v));
  const ship = curShip();
  if (!ship) { setErr($('#ship'), '請選寄送方式'); bad.push($('#ship')); }
  if (ship?.type === 'address') {
    req('city', '請選縣市'); req('district', '請選鄉鎮市區'); req('address', '請填路名、門牌', (v) => v.length >= 3);
  }
  if (ship?.type === 'ipostbox') req('ipostbox', '請填要取件的 i郵箱');
  if (bad.length) {
    bad[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => bad[0].focus?.({ preventScroll: true }), 350);
    toast(`還有 ${bad.length} 個地方要填喔`);
    return false;
  }
  return true;
}

// =================================================================
// 確認視窗 + 送出
// =================================================================
let lastFocus = null;
function openSheet(el) {
  lastFocus = document.activeElement; hideToast();
  el.classList.remove('hidden'); document.body.classList.add('lock'); requestAnimationFrame(() => el.classList.add('open')); el.querySelector('.x')?.focus();
}
function closeSheet(el) {
  el.classList.remove('open'); document.body.classList.remove('lock'); setTimeout(() => el.classList.add('hidden'), 180);
  if (lastFocus?.isConnected) lastFocus.focus({ preventScroll: true });
}
// Tab 鍵不要跑出彈出視窗
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab') return;
  const box = [...$$('.sheet:not(.hidden)'), ...$$('#lightbox:not(.hidden)')].pop(); if (!box) return;
  const f = $$('button:not([disabled]), a[href], input:not([disabled]), select, textarea', box).filter((x) => x.offsetParent !== null);
  if (!f.length) return;
  if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
  else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
});
$$('.sheet').forEach((sh) => sh.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeSheet(sh); }));

function shipSummary() {
  const s = curShip();
  if (s.type === 'address') return `${$('#zip').textContent} ${F('city').value}${F('district').value}${F('address').value.trim()}`;
  if (s.type === 'ipostbox') return `i郵箱：${F('ipostbox').value.trim()}`;
  return '面交 / 自取';
}
function openConfirm() {
  const t = totals();
  autoAdded = autoAdded.filter((a) => cart.some((c) => c.pid === a.pid && c.size === a.size && c.custom === a.custom));
  $('#sheet-body').innerHTML = `
    ${autoAdded.length ? `<div class="auto-added"><b>⚠️ 你選了但還沒按「加入清單」的，已經幫你加進來：</b>${autoAdded.map((a, i) => {
      const p = product(a.pid);
      return `<div class="row"><span class="grow">${esc(p.name)}${a.size ? ` ${esc(a.size)} 號` : ''}${a.custom ? `・印「${esc(a.custom)}」` : ''} ×${a.qty}</span><button type="button" class="link danger" data-unauto="${i}">不要這個</button></div>`;
    }).join('')}</div>` : ''}
    <ul class="cart-list review">${cart.map((c) => {
      const p = product(c.pid); const img = productImages(p)[0];
      return `<li>${img ? `<img class="thumb" src="${esc(img)}" alt="" />` : '<span class="thumb ph"></span>'}
        <div class="ci"><b>${esc(p.name)}</b>
          <span class="tags">${c.size ? `<em class="big">${esc(c.size)} 號</em>` : ''}${c.custom ? `<em class="cus big">印「${esc(c.custom)}」</em>` : ''}<em>×${c.qty}</em></span></div>
        <b class="cp">${money(unitPrice(p, c.size, c.custom) * c.qty)}</b></li>`;
    }).join('')}</ul>
    <dl class="kv">
      <dt>收件人</dt><dd>${esc(F('rname').value.trim())}・${esc(F('phone').value)}</dd>
      <dt>${esc(t.ship.name)}</dt><dd>${esc(shipSummary())}</dd>
      ${F('note').value.trim() ? `<dt>備註</dt><dd>${esc(F('note').value.trim())}</dd>` : ''}
    </dl>
    <div class="sum">
      <div><span>商品 ${t.pcs} 件</span><b>${money(t.sub)}</b></div>
      <div><span>運費</span><b>${t.fee ? money(t.fee) : '免運'}</b></div>
      <div class="grand"><span>合計</span><b>${money(t.total)}</b></div>
    </div>
    <p class="hint">送出後會拿到訂單編號，${cfg.payDays ? `請在 ${cfg.payDays} 天內` : '再'}匯款 ${money(t.total)} 並回報。</p>`;
  hideToast();
  $('#confirm-ok').checked = false; $('#submit').disabled = true; $('#submit-err').textContent = '';
  $('.steps li:nth-child(3)')?.classList.add('on');
  openSheet($('#sheet'));
}
$('#sheet-body').addEventListener('click', (e) => {
  const b = e.target.closest('[data-unauto]'); if (!b) return;
  const a = autoAdded[+b.dataset.unauto];
  const c = cart.find((x) => x.pid === a.pid && x.size === a.size && x.custom === a.custom);
  if (c) { c.qty -= a.qty; if (c.qty <= 0) cart.splice(cart.indexOf(c), 1); }
  autoAdded.splice(+b.dataset.unauto, 1);
  renderCart();
  if (!cart.length) { closeSheet($('#sheet')); toast('清單空了，再挑一下商品吧'); return; }
  openConfirm();
});
$('#confirm-ok').addEventListener('change', (e) => { $('#submit').disabled = !e.target.checked; });

$('#submit').addEventListener('click', async () => {
  const btn = $('#submit'); const ship = curShip();
  btn.disabled = true; btn.innerHTML = '<span class="spin"></span>送出中…';
  $('#submit-err').textContent = '';
  const payload = {
    name: F('rname').value.trim(), phone: F('phone').value.trim(), social: F('social').value.trim(), email: F('email').value.trim(),
    items: cart, ship: ship.id,
    zip: F('district').selectedOptions[0]?.dataset.zip || '', city: F('city').value, district: F('district').value, address: F('address').value.trim(),
    ipostbox: F('ipostbox').value.trim(), note: F('note').value.trim(),
  };
  try {
    const s = await db();
    const { data: o, error } = await s.rpc('gb_place_order', { p: payload });
    if (error) throw error;
    saveMe();
    remember(o);
    cart = []; autoAdded = []; renderCart();
    closeSheet($('#sheet'));
    showDone(o);
  } catch (e) {
    const m = errMsg(e);
    if (/售完|尺寸|商品|沒有開放|截止/.test(m)) {
      // 設定可能剛被主揪改了：重新載入，把不能買的東西拿掉
      const before = cart.map((c) => product(c.pid)?.name);
      try { const s2 = await db(); const { data } = await s2.from('gb_config').select('data').eq('id', 1).maybeSingle(); if (data?.data) cfg = data.data; } catch (_) {}
      if (!cfg.open) { closeSheet($('#sheet')); location.reload(); return; }
      sanitizeCart(); renderProducts(); renderCart();
      const gone = before.filter((n, i) => !cart.some((c) => product(c.pid)?.name === n) && before.indexOf(n) === i);
      closeSheet($('#sheet'));
      toast(gone.length ? `「${gone.join('、')}」剛剛賣完了，已從清單拿掉，請再確認一次` : m, 6000);
      return;
    }
    $('#submit-err').textContent = '送出失敗：' + m;
    btn.disabled = false;
  } finally {
    btn.textContent = '送出訂單';
  }
});

// =================================================================
// 付款資訊（下單完成 & 訂單頁共用）
// =================================================================
function bankHTML(o) {
  const rows = [
    cfg?.bankName || cfg?.bankCode ? ['銀行', `${esc(cfg.bankName || '')}${cfg.bankCode ? `（${esc(cfg.bankCode)}）` : ''}`, cfg.bankCode] : null,
    cfg?.bankAccount ? ['帳號', `<span class="mono">${esc(cfg.bankAccount)}</span>`, cfg.bankAccount] : null,
    cfg?.bankHolder ? ['戶名', esc(cfg.bankHolder), null] : null,
  ].filter(Boolean);
  return `
    <div class="paybox">
      <div class="amount"><span>應匯金額</span><b>${money(o.total)}</b><button type="button" class="copy" data-copy="${o.total}" data-label="金額 ${o.total}">複製</button></div>
      ${rows.length ? `<dl class="bank">${rows.map(([k, v, c]) => `<dt>${k}</dt><dd>${v}${c ? `<button type="button" class="copy" data-copy="${esc(c)}" data-label="${k}">複製</button>` : ''}</dd>`).join('')}</dl>` : ''}
      <div class="memo">匯款備註填：<b class="mono">${esc(o.order_no)}</b><button type="button" class="copy" data-copy="${esc(o.order_no)}" data-label="訂單編號">複製</button></div>
      ${cfg?.paymentInfo ? `<pre class="hint">${esc(cfg.paymentInfo)}</pre>` : ''}
      ${o.pay_due ? `<p class="due ${new Date(o.pay_due) - Date.now() < 864e5 ? 'urgent' : ''}">⏰ 請在 <b>${fmtTime(o.pay_due)}</b> 前匯款${timeLeft(o.pay_due) ? `（還剩 ${timeLeft(o.pay_due)}）` : '（已超過期限，請盡快匯款或私訊主揪）'}</p>` : ''}
    </div>`;
}
document.addEventListener('click', (e) => {
  const c = e.target.closest('[data-copy]'); if (c) copyText(c.dataset.copy, c.dataset.label || '');
});

const orderLink = (o) => `${location.origin}${location.pathname}?o=${encodeURIComponent(o.order_no)}&k=${encodeURIComponent(o.token || '')}`;
function lineShare(o) {
  const txt = `我的 ${cfg?.title || 'H&R 團購'} 訂單\n編號：${o.order_no}\n金額：${money(o.total)}\n查進度：${orderLink(o)}`;
  return `https://line.me/R/msg/text/?${encodeURIComponent(txt)}`;
}

function showDone(o) {
  hideToast();
  form.classList.add('hidden');
  $('.steps li:nth-child(4)')?.classList.add('on');
  const d = $('#done');
  d.innerHTML = `
    <div class="card done-card">
      <div class="ok-badge">✓</div>
      <h2>${o.duplicate ? '這張訂單剛剛已經送出過囉' : '訂單成立！謝謝跟團 🐰'}</h2>
      <p class="hint">${o.duplicate ? '沒有重複下單，以下是同一張訂單的資料。' : '接下來只要匯款＋回報就完成了。'}</p>
      <div class="order-no"><span>訂單編號</span><b class="mono">${esc(o.order_no)}</b><button type="button" class="copy" data-copy="${esc(o.order_no)}" data-label="訂單編號">複製</button></div>
    </div>
    <h2 class="sec-title"><span class="no">04</span>匯款，然後回報</h2>
    <ol class="paysteps">
      <li><b>匯款</b>到下面的帳戶，金額要一樣喔</li>
      <li>匯款<b>備註填訂單編號</b>，主揪比較好對帳</li>
      <li>匯完按<b>「我已匯款」</b>填帳號末五碼</li>
    </ol>
    ${bankHTML(o)}
    <div class="row stack">
      <button type="button" class="btn primary big" data-open="${esc(o.order_no)}" data-key="${esc(o.token)}" data-report="1">我已匯款，回報 →</button>
      <button type="button" class="btn" data-open="${esc(o.order_no)}" data-key="${esc(o.token)}">先看訂單進度</button>
    </div>
    <div class="card savebox">
      <h3>📌 把訂單存起來</h3>
      <p class="hint">這支手機已經記住這張訂單（「我的訂單」看得到）。換手機或清除瀏覽器資料就會不見，建議存一下專屬連結：</p>
      <div class="row">
        <button type="button" class="btn" data-copy="${esc(orderLink(o))}" data-label="專屬連結">複製專屬連結</button>
        <a class="btn line" href="${esc(lineShare(o))}" target="_blank" rel="noopener">傳到 LINE</a>
      </div>
    </div>
    <p class="center"><button type="button" class="link" id="again">再下一張訂單</button></p>`;
  d.classList.remove('hidden');
  updateBar();
  toTop();
  $('#again').addEventListener('click', () => {
    d.classList.add('hidden'); d.innerHTML = ''; form.classList.remove('hidden');
    $$('.steps li').forEach((li, i) => li.classList.toggle('on', i === 0));
    renderProducts(); renderCart(); window.scrollTo({ top: 0, behavior: 'smooth' });
  });
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-open]'); if (!b) return;
  showView('track'); openDetail(b.dataset.open, b.dataset.key, !!b.dataset.report);
});

// =================================================================
// 我的訂單
// =================================================================
function mine() { return load(K_MINE, []); }
// 用手機查到的單不會拿到專屬碼，就用手機當查詢鑰匙
const keyOf = (o) => o.token || o._key || '';
function remember(o) {
  const list = mine().filter((m) => m.no !== o.order_no);
  list.unshift({ no: o.order_no, key: keyOf(o), at: o.created_at, total: o.total, status: statusInfo(o).label, tone: statusInfo(o).tone });
  list.sort((a, b) => new Date(b.at) - new Date(a.at));
  save(K_MINE, list.slice(0, 30));
  updateMineCount();
}
function updateMineCount() { const n = mine().length; const c = $('#mine-count'); c.textContent = n; c.classList.toggle('hidden', !n); }

async function renderMine() {
  const list = mine(); const box = $('#mine-list');
  if (!list.length) { box.innerHTML = '<div class="card center empty-state"><span class="logo"></span><p>這支手機還沒有訂單紀錄</p><p class="hint">下單後會自動出現在這裡；在別的裝置下的單可以用下面的方式查。</p></div>'; return; }
  box.innerHTML = `<h2 class="sec-title">這支手機的訂單</h2><div class="mine">${list.map((m) => `
    <button type="button" class="mine-item" data-open="${esc(m.no)}" data-key="${esc(m.key)}">
      <span class="mono no">#${esc(m.no)}</span><span class="hint">${fmtTime(m.at)}</span>
      <b>${money(m.total)}</b><span class="badge t-${esc(m.tone || 'mute')}" data-no="${esc(m.no)}">${esc(m.status || '')}</span><span class="chev">›</span>
    </button>`).join('')}</div>`;
  // 背景更新每張單的最新狀態
  try {
    const s = await db();
    const res = await Promise.all(list.map((m) => s.rpc('gb_lookup', { p_no: m.no, p_key: m.key }).then((r) => r.data, () => null)));
    res.forEach((o, i) => {
      if (!o) return; const info = statusInfo(o);
      Object.assign(list[i], { status: info.label, tone: info.tone, total: o.total });
      const b = box.querySelector(`.badge[data-no="${CSS.escape(o.order_no)}"]`); if (b) { b.textContent = info.label; b.className = `badge t-${info.tone}`; }
    });
    save(K_MINE, list);
  } catch (_) {}
}

$('#lookup').addEventListener('submit', async (e) => {
  e.preventDefault();
  const no = $('#l-no').value.trim(), phone = $('#l-phone').value.trim();
  const msg = $('#lookup-msg'); msg.textContent = '';
  if (!no || !phone) { msg.textContent = '請填訂單編號和手機'; return; }
  openDetail(no, phone);
});

function closeDetail() { $('#track-detail').innerHTML = ''; $('#track-home').classList.remove('hidden'); setUrl(); }

async function openDetail(no, key, wantReport = false) {
  const box = $('#track-detail');
  $('#track-home').classList.add('hidden');
  $('#lookup-msg').textContent = '';
  box.innerHTML = '<div class="card skeleton" aria-busy="true"><div class="sk sk-line"></div><div class="sk sk-line"></div><div class="sk sk-line short"></div></div>';
  toTop();
  let o;
  try {
    const s = await db();
    const { data, error } = await s.rpc('gb_lookup', { p_no: no, p_key: key });
    if (error) throw error;
    o = data;
  } catch (e) {
    box.innerHTML = ''; $('#track-home').classList.remove('hidden');
    $('#lookup-msg').textContent = '查詢失敗：' + errMsg(e); return;
  }
  if (!o) {
    box.innerHTML = ''; $('#track-home').classList.remove('hidden'); renderMine();
    $('#lookup-msg').textContent = '查不到這張訂單，請確認訂單編號和手機是不是下單時填的。';
    return;
  }
  if (!o.token) o._key = key;
  await cfgReady;          // 等團購設定（匯款帳號）載入完再畫，不然會缺帳號
  remember(o);
  if (o.token) setUrl({ o: o.order_no, k: o.token }); else setUrl();
  renderDetail(o, wantReport);
}

function renderDetail(o, wantReport) {
  const info = statusInfo(o);
  const steps = [
    ['訂單成立', o.created_at],
    ['回報匯款', o.reported_at],
    ['主揪確認收款', o.paid_at],
    [o.ship_type === 'pickup' ? '已交貨' : '已寄出', o.shipped_at],
  ];
  const curIdx = { unpaid: 0, reported: 1, paid: 2, shipped: 3, cancel: -1 }[info.key];
  const canCancel = o.status === '待付款' && !o.reported_at && !!o.token;
  const box = $('#track-detail');
  box.innerHTML = `
    <button type="button" class="link back" id="back">‹ 返回我的訂單</button>
    <div class="card status-card t-${info.tone}">
      <div class="st-top"><span class="mono">#${esc(o.order_no)}</span><span class="badge t-${info.tone}">${info.label}</span></div>
      <p class="st-text">${info.text}</p>
      ${info.key === 'cancel' ? '' : `<ol class="timeline">${steps.map(([label, t], i) => `
        <li class="${i <= curIdx ? 'done' : ''} ${i === curIdx ? 'cur' : ''}"><i></i><b>${label}</b><span>${t ? fmtTime(t) : (i === curIdx + 1 ? '等待中…' : '')}</span></li>`).join('')}</ol>`}
      ${o.buyer_msg ? `<div class="bubble"><span class="who">主揪留言</span>${esc(o.buyer_msg)}</div>` : ''}
    </div>

    ${o.status === '待付款' ? `
      <h2 class="sec-title">付款</h2>
      ${o.reported_at ? `<details class="fold"><summary>再看一次匯款資訊</summary>${bankHTML(o)}</details>` : bankHTML(o)}
      <div class="card" id="report-card">
        <h3>${o.reported_at ? '✓ 已回報匯款' : '匯完款了嗎？回報一下 👇'}</h3>
        ${o.reported_at ? `<p class="hint">你回報的帳號末五碼：<b class="mono">${esc(o.pay_last5)}</b>${o.pay_note ? `（${esc(o.pay_note)}）` : ''}，${fmtTime(o.reported_at)}。填錯可以重新送出。</p>` : ''}
        <form id="report" class="grid">
          <div class="field"><label for="r-last5">匯款帳號末五碼</label><input id="r-last5" inputmode="numeric" maxlength="5" placeholder="12345" value="${esc(o.pay_last5 || '')}" /><p class="hint">轉帳收據或網銀 App 上看得到</p></div>
          <div class="field"><label for="r-note">補充 <span class="opt">選填</span></label><input id="r-note" maxlength="60" placeholder="例：12/18 晚上用媽媽的帳戶" value="${esc(o.pay_note || '')}" /></div>
          <button type="submit" class="btn primary span2">${o.reported_at ? '更新回報' : '送出回報'}</button>
        </form>
        <p id="report-msg" class="err-msg" role="alert"></p>
      </div>` : ''}

    ${o.tracking_no ? `
      <div class="card track-card">
        <h3>📦 郵件號碼</h3>
        <div class="order-no"><b class="mono">${esc(o.tracking_no)}</b><button type="button" class="copy" data-copy="${esc(o.tracking_no)}" data-label="郵件號碼">複製</button></div>
        <a class="btn" href="${LINKS.track}" target="_blank" rel="noopener">到郵局查包裹 ↗</a>
        <p class="hint">複製號碼，貼到郵局網站就能看到包裹現在在哪。${o.ship_type === 'ipostbox' ? '到 i郵箱 後會收到取件簡訊。' : ''}</p>
      </div>` : ''}

    <h2 class="sec-title">訂單內容</h2>
    <div class="card">
      <ul class="cart-list review">${o.items.map((it) => `<li>
        ${it.image ? `<img class="thumb" src="${esc(it.image)}" alt="" />` : '<span class="thumb ph"></span>'}
        <div class="ci"><b>${esc(it.name)}</b><span class="tags">${it.size ? `<em>${esc(it.size)}</em>` : ''}${it.custom ? `<em class="cus">印「${esc(it.custom)}」</em>` : ''}<em>×${it.qty}</em></span></div>
        <b class="cp">${money(it.unit * it.qty)}</b></li>`).join('')}</ul>
      <div class="sum">
        <div><span>運費（${esc(o.ship_name || '')}）</span><b>${o.ship_fee ? money(o.ship_fee) : '免運'}</b></div>
        <div class="grand"><span>合計</span><b>${money(o.total)}</b></div>
      </div>
      <dl class="kv">
        <dt>收件人</dt><dd>${esc(o.name)}・${esc(o.phone.replace(/^(\d{4})\d{3}/, '$1***'))}</dd>
        <dt>寄送</dt><dd>${esc(fullAddress(o))}</dd>
        ${o.note ? `<dt>備註</dt><dd>${esc(o.note)}</dd>` : ''}
        <dt>下單時間</dt><dd>${fmtTime(o.created_at, true)}</dd>
      </dl>
      <p class="hint">要改尺寸或地址請私訊主揪。</p>
    </div>

    <div class="card savebox">
      <h3>${o.token ? '📌 存下這張訂單' : '🔒 為了保護個資'}</h3>
      ${o.token ? '' : '<p class="hint">用手機查詢時，姓名和地址會部分隱藏、也不能線上取消。用下單時拿到的「專屬連結」打開就能看完整內容。</p>'}
      <div class="row">
        ${o.token ? `<button type="button" class="btn" data-copy="${esc(orderLink(o))}" data-label="專屬連結">複製專屬連結</button>
        <a class="btn line" href="${esc(lineShare(o))}" target="_blank" rel="noopener">傳到 LINE</a>` : ''}
        ${cfg?.contactUrl ? `<a class="btn" href="${esc(cfg.contactUrl)}" target="_blank" rel="noopener">💬 ${esc(cfg.contactLabel || '聯絡主揪')}</a>` : ''}
      </div>
    </div>
    ${canCancel ? '<p class="center"><button type="button" class="link danger" id="cancel">取消這張訂單</button></p>' : ''}`;

  $('#back').addEventListener('click', () => { closeDetail(); renderMine(); });
  $('#report')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const last5 = digits($('#r-last5').value);
    const msg = $('#report-msg'); msg.textContent = '';
    if (last5.length !== 5) { msg.textContent = '末五碼要是 5 位數字'; $('#r-last5').focus(); return; }
    const btn = e.target.querySelector('button[type=submit]'); btn.disabled = true;
    try {
      const s = await db();
      const { data, error } = await s.rpc('gb_report_payment', { p_no: o.order_no, p_key: keyOf(o), p_last5: last5, p_note: $('#r-note').value.trim() });
      if (error) throw error;
      if (!data.token) data._key = keyOf(o);
      remember(data); renderDetail(data);
      toast('回報成功！等主揪對帳就好 🙌');
      toTop();
    } catch (ex) { msg.textContent = errMsg(ex); btn.disabled = false; }
  });
  $('#r-last5')?.addEventListener('input', onlyDigits);
  $('#cancel')?.addEventListener('click', async () => {
    if (!confirm(`確定要取消訂單 #${o.order_no} 嗎？取消後就不能恢復了。`)) return;
    try {
      const s = await db();
      const { data, error } = await s.rpc('gb_cancel_order', { p_no: o.order_no, p_key: o.token });
      if (error) throw error;
      remember(data); renderDetail(data); toast('訂單已取消');
    } catch (ex) { toast(errMsg(ex)); }
  });
  if (wantReport && $('#report-card')) setTimeout(() => { toTop($('#report-card')); $('#r-last5').focus({ preventScroll: true }); }, 300);
}

init();
