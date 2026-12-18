// 買家下單頁：選商品 → 填收件資料 → 送出（價格由伺服器重算）→ 顯示訂單編號與匯款資訊。
import { sb, $, $$, money, esc, toast, errMsg, itemLine, fullAddress } from './gb-common.js';
import { TW_ZIP } from './tw-zip.js';

const MINE_KEY = 'gb.myOrders';
let cfg = null;
let cart = [];          // [{pid, size, custom, qty}]
const form = $('#gb-form');

// ---------- 分頁 ----------
$$('.gb-tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
function showTab(t) {
  $$('.gb-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  $('#tab-order').classList.toggle('hidden', t !== 'order');
  $('#tab-lookup').classList.toggle('hidden', t !== 'lookup');
  if (t === 'lookup') renderMine();
}

// ---------- 載入設定 ----------
async function load() {
  try {
    const s = await sb();
    const { data, error } = await s.from('gb_config').select('data').eq('id', 1).maybeSingle();
    if (error) throw error;
    cfg = data?.data || null;
  } catch (e) {
    $('#gb-loading').textContent = '載入失敗：' + errMsg(e);
    return;
  }
  $('#gb-loading').classList.add('hidden');
  if (!cfg) { closed('團購還沒開始，敬請期待！'); return; }

  document.title = cfg.title || document.title;
  $('#gb-title').textContent = cfg.title || '團購';
  $('#gb-intro').textContent = cfg.intro || '';
  const dl = cfg.deadline ? new Date(cfg.deadline) : null;
  const expired = dl && Date.now() > dl.getTime();
  if (dl) $('#gb-state').textContent = (expired ? '已於 ' : '下單截止：') + dl.toLocaleString('zh-TW', { dateStyle: 'medium', timeStyle: 'short' }) + (expired ? ' 截止' : '');
  if (!cfg.open || expired) { closed(expired ? '這團已經截止囉，謝謝大家支持！' : '目前沒有開放下單。'); return; }

  renderProducts();
  renderShipping();
  fillCities();
  $('#gb-payinfo').innerHTML = cfg.paymentInfo ? `<h4>匯款資訊</h4><pre>${esc(cfg.paymentInfo)}</pre>` : '';
  $('#gb-notice').innerHTML = cfg.notice ? `<h4>注意事項</h4><pre>${esc(cfg.notice)}</pre>` : '';
  form.classList.remove('hidden');
  renderCart();
}
function closed(msg) {
  const c = $('#gb-closed');
  c.innerHTML = `<p>${esc(msg)}</p><p class="muted">已經下單的人可以到「查詢訂單」看進度。</p>`;
  c.classList.remove('hidden');
}

// ---------- 商品 ----------
const product = (id) => (cfg.products || []).find((p) => p.id === id);
function unitPrice(p, sizeName, custom) {
  const s = (p.sizes || []).find((x) => x.name === sizeName);
  return (+p.price || 0) + (s ? +s.extra || 0 : 0) + (p.customLabel && custom ? +p.customFee || 0 : 0);
}

function renderProducts() {
  const box = $('#gb-products');
  box.innerHTML = (cfg.products || []).map((p) => {
    const sizes = p.sizes || [];
    return `
    <article class="product${p.soldOut ? ' sold' : ''}" data-pid="${esc(p.id)}">
      ${p.image ? `<img src="${esc(p.image)}" alt="${esc(p.name)}" loading="lazy" />` : ''}
      <div class="p-body">
        <h3>${esc(p.name)}</h3>
        <p class="price">${money(p.price)}</p>
        ${p.desc ? `<p class="muted small">${esc(p.desc)}</p>` : ''}
        ${p.soldOut ? '<p class="sold-tag">已售完</p>' : `
        ${sizes.length ? `<div class="sizes">${sizes.map((s, i) => `
          <label class="chip"><input type="radio" name="size-${esc(p.id)}" value="${esc(s.name)}" ${i === 0 ? 'checked' : ''}/><span>${esc(s.name)}${s.extra ? ` <small>+${s.extra}</small>` : ''}</span></label>`).join('')}
        </div>` : ''}
        ${p.customLabel ? `<input class="custom" maxlength="40" placeholder="${esc(p.customLabel)}${p.customRequired ? '（必填）' : '（選填）'}${p.customFee ? ` +${p.customFee}元` : ''}" />` : ''}
        <div class="add-row">
          <div class="stepper"><button type="button" data-d="-1" aria-label="減少">−</button><input class="qty" type="number" min="1" max="99" value="1" inputmode="numeric" aria-label="數量" /><button type="button" data-d="1" aria-label="增加">＋</button></div>
          <button type="button" class="btn add">加入</button>
        </div>`}
        ${p.sizeChart ? `<details class="small"><summary>尺寸表</summary><pre>${esc(p.sizeChart)}</pre></details>` : ''}
      </div>
    </article>`;
  }).join('');

  box.querySelectorAll('.product').forEach((card) => {
    const q = card.querySelector('.qty');
    card.querySelectorAll('.stepper button').forEach((b) => b.addEventListener('click', () => {
      q.value = Math.min(99, Math.max(1, (+q.value || 1) + +b.dataset.d));
    }));
    card.querySelector('.add')?.addEventListener('click', () => {
      const p = product(card.dataset.pid);
      const size = card.querySelector('input[type=radio]:checked')?.value || '';
      const custom = (card.querySelector('.custom')?.value || '').trim();
      const qty = Math.min(99, Math.max(1, +q.value || 1));
      if ((p.sizes || []).length && !size) return toast('請選尺寸');
      if (p.customLabel && p.customRequired && !custom) return toast(`請填寫${p.customLabel}`);
      const same = cart.find((c) => c.pid === p.id && c.size === size && c.custom === custom);
      if (same) same.qty = Math.min(99, same.qty + qty); else cart.push({ pid: p.id, size, custom, qty });
      if (card.querySelector('.custom')) card.querySelector('.custom').value = '';
      q.value = 1;
      renderCart();
      toast(`已加入：${p.name}${size ? ' ' + size : ''} ×${qty}`);
    });
  });
}

function renderCart() {
  const ul = $('#gb-cart');
  ul.innerHTML = cart.map((c, i) => {
    const p = product(c.pid);
    const u = unitPrice(p, c.size, c.custom);
    return `<li>
      <span class="ci">${esc(itemLine({ name: p.name, size: c.size, custom: c.custom, qty: c.qty }))}</span>
      <span class="cp">${money(u * c.qty)}</span>
      <button type="button" class="x" data-i="${i}" aria-label="移除">✕</button>
    </li>`;
  }).join('');
  ul.querySelectorAll('.x').forEach((b) => b.addEventListener('click', () => { cart.splice(+b.dataset.i, 1); renderCart(); }));
  $('#gb-cart-empty').classList.toggle('hidden', cart.length > 0);
  updateTotal();
}

// ---------- 寄送 ----------
function renderShipping() {
  $('#gb-ship').innerHTML = (cfg.shipping || []).map((s, i) => `
    <label class="ship"><input type="radio" name="ship" value="${esc(s.id)}" ${i === 0 ? 'checked' : ''}/>
      <span>${esc(s.name)}</span><b>${s.fee ? money(s.fee) : '免運'}</b></label>`).join('')
    + (cfg.freeShipOver ? `<p class="muted small">商品滿 ${money(cfg.freeShipOver)} 免運費</p>` : '');
  $$('input[name=ship]').forEach((r) => r.addEventListener('change', onShip));
  onShip();
}
const curShip = () => (cfg.shipping || []).find((s) => s.id === form.ship?.value) || null;
function onShip() {
  const t = curShip()?.type;
  $('#ship-address').classList.toggle('hidden', t !== 'address');
  $('#ship-ipostbox').classList.toggle('hidden', t !== 'ipostbox');
  $('#ship-pickup').classList.toggle('hidden', t !== 'pickup');
  updateTotal();
}

function fillCities() {
  form.city.innerHTML = '<option value="">請選擇</option>' + Object.keys(TW_ZIP).map((c) => `<option>${c}</option>`).join('');
  form.city.addEventListener('change', () => {
    const list = TW_ZIP[form.city.value] || [];
    form.district.innerHTML = '<option value="">請選擇</option>' + list.map(([d, z]) => `<option value="${d}" data-zip="${z}">${z} ${d}</option>`).join('');
    $('#gb-zip').textContent = '—';
  });
  form.district.addEventListener('change', () => {
    $('#gb-zip').textContent = form.district.selectedOptions[0]?.dataset.zip || '—';
  });
}

// ---------- 金額 ----------
function totals() {
  const sub = cart.reduce((n, c) => n + unitPrice(product(c.pid), c.size, c.custom) * c.qty, 0);
  let fee = curShip()?.fee || 0;
  if (cfg.freeShipOver && sub >= cfg.freeShipOver) fee = 0;
  return { sub, fee, total: sub + fee };
}
function updateTotal() {
  if (!cfg) return;
  const t = totals();
  $('#t-sub').textContent = money(t.sub);
  $('#t-ship').textContent = t.fee ? money(t.fee) : '免運';
  $('#t-total').textContent = money(t.total);
}

// ---------- 送出 ----------
form.addEventListener('input', () => { $('#gb-err').textContent = ''; });
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#gb-err');
  err.textContent = '';
  const f = form;
  const ship = curShip();
  const phone = f.phone.value.replace(/\D/g, '');
  const problems = [];
  if (!cart.length) problems.push('請至少加入一件商品');
  if (!f.rname.value.trim()) problems.push('請填收件人姓名');
  if (phone.length < 8) problems.push('請填正確的手機');
  if (!ship) problems.push('請選寄送方式');
  if (ship?.type === 'address' && (!f.city.value || !f.district.value || !f.address.value.trim())) problems.push('請填完整地址（縣市、區、詳細地址）');
  if (ship?.type === 'ipostbox' && !f.ipostbox.value.trim()) problems.push('請填 i郵箱名稱或編號');
  if (f.last5.value && !/^\d{5}$/.test(f.last5.value.trim())) problems.push('匯款末五碼要是 5 位數字');
  if (problems.length) { err.textContent = problems.join('、'); return; }

  const btn = $('#gb-submit');
  btn.disabled = true; btn.textContent = '送出中…';
  const payload = {
    name: f.rname.value.trim(), phone, social: f.social.value.trim(), email: f.email.value.trim(),
    items: cart, ship: ship.id,
    zip: form.district.selectedOptions[0]?.dataset.zip || '', city: f.city.value, district: f.district.value, address: f.address.value.trim(),
    ipostbox: f.ipostbox.value.trim(), last5: f.last5.value.trim(), note: f.note.value.trim(),
  };
  try {
    const s = await sb();
    const { data, error } = await s.rpc('gb_place_order', { p: payload });
    if (error) throw error;
    saveMine(data.order_no, phone);
    showDone(data, payload, ship);
  } catch (ex) {
    err.textContent = '送出失敗：' + errMsg(ex);
  } finally {
    btn.disabled = false; btn.textContent = '送出訂單';
  }
});

function showDone(r, p, ship) {
  form.classList.add('hidden');
  const d = $('#gb-done');
  d.innerHTML = `
    <p class="ok">✓ 訂單已送出</p>
    <p>訂單編號</p>
    <p class="order-no">${esc(r.order_no)}</p>
    <p class="muted small">請截圖保存；查詢訂單需要「訂單編號＋手機」。</p>
    <ul class="cart-list">${(r.items || []).map((it) => `<li><span class="ci">${esc(itemLine(it))}</span><span class="cp">${money(it.unit * it.qty)}</span></li>`).join('')}</ul>
    <div class="total">
      <div><span>運費（${esc(ship.name)}）</span><b>${r.ship_fee ? money(r.ship_fee) : '免運'}</b></div>
      <div class="grand"><span>應付金額</span><b>${money(r.total)}</b></div>
    </div>
    ${cfg.paymentInfo ? `<div class="payinfo"><h4>匯款資訊</h4><pre>${esc(cfg.paymentInfo)}</pre></div>` : ''}
    ${p.last5 ? '' : '<p class="muted small">匯款後到「查詢訂單」回報末五碼即可。</p>'}
    <button class="btn" type="button" id="gb-again">再下一張訂單</button>`;
  d.classList.remove('hidden');
  d.scrollIntoView({ behavior: 'smooth', block: 'start' });
  $('#gb-again').addEventListener('click', () => {
    cart = []; form.reset(); renderCart(); onShip(); $('#gb-zip').textContent = '—';
    d.classList.add('hidden'); form.classList.remove('hidden');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
}

// ---------- 這台裝置下過的訂單 ----------
function mine() { try { return JSON.parse(localStorage.getItem(MINE_KEY) || '[]'); } catch (_) { return []; } }
function saveMine(no, phone) {
  const list = mine().filter((m) => m.no !== no);
  list.unshift({ no, phone, at: Date.now() });
  localStorage.setItem(MINE_KEY, JSON.stringify(list.slice(0, 20)));
}
function renderMine() {
  const list = mine();
  const box = $('#gb-mine');
  if (!list.length) { box.innerHTML = ''; return; }
  box.innerHTML = `<p class="muted small">這台裝置下過的訂單（點一下查詢）：</p><div class="mine">${list.map((m) =>
    `<button type="button" class="chip-btn" data-no="${esc(m.no)}" data-phone="${esc(m.phone)}">${esc(m.no)}</button>`).join('')}</div>`;
  box.querySelectorAll('.chip-btn').forEach((b) => b.addEventListener('click', () => {
    const lf = $('#gb-lookup'); lf.no.value = b.dataset.no; lf.phone.value = b.dataset.phone; lookup();
  }));
}

// ---------- 查詢 ----------
$('#gb-lookup').addEventListener('submit', (e) => { e.preventDefault(); lookup(); });
async function lookup() {
  const lf = $('#gb-lookup');
  const no = lf.no.value.trim(), phone = lf.phone.value.replace(/\D/g, '');
  const out = $('#gb-result');
  if (!no || !phone) { out.innerHTML = '<div class="card err">請填訂單編號和手機</div>'; return; }
  out.innerHTML = '<div class="card muted">查詢中…</div>';
  try {
    const s = await sb();
    const { data: o, error } = await s.rpc('gb_lookup', { p_no: no, p_phone: phone });
    if (error) throw error;
    if (!o) { out.innerHTML = '<div class="card err">查不到這張訂單，請確認編號與手機是否正確。</div>'; return; }
    const steps = ['待付款', '已付款', '已寄出'];
    const cur = steps.indexOf(o.status);
    out.innerHTML = `
      <div class="card">
        <p class="order-no sm">${esc(o.order_no)}</p>
        ${o.status === '取消' ? '<p class="err">此訂單已取消</p>' : `<ol class="progress">${steps.map((s, i) => `<li class="${i <= cur ? 'on' : ''}">${s}</li>`).join('')}</ol>`}
        <ul class="cart-list">${o.items.map((it) => `<li><span class="ci">${esc(itemLine(it))}</span><span class="cp">${money(it.unit * it.qty)}</span></li>`).join('')}</ul>
        <div class="total"><div><span>運費（${esc(o.ship_name || '')}）</span><b>${money(o.ship_fee)}</b></div>
        <div class="grand"><span>合計</span><b>${money(o.total)}</b></div></div>
        <p class="small">收件：${esc(o.name)}・${esc(fullAddress(o))}</p>
        ${o.tracking_no ? `<p>郵件號碼：<b class="mono">${esc(o.tracking_no)}</b>　<a href="https://postserv.post.gov.tw/pstmail/main_mail.html" target="_blank" rel="noopener">到郵局查包裹</a></p>` : ''}
        ${o.status === '待付款' ? `
          <form id="gb-pay" class="pay-row">
            <input name="last5" inputmode="numeric" maxlength="5" placeholder="匯款末五碼" value="${esc(o.pay_last5 || '')}" />
            <button class="btn primary" type="submit">${o.pay_last5 ? '更新' : '回報匯款'}</button>
          </form>
          ${o.pay_last5 ? '<p class="muted small">已回報，等主揪對帳中。</p>' : ''}` : ''}
      </div>`;
    $('#gb-pay')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const v = e.target.last5.value.trim();
      if (!/^\d{5}$/.test(v)) return toast('請輸入 5 位數字');
      try {
        const { data: ok, error: er } = await s.rpc('gb_report_payment', { p_no: no, p_phone: phone, p_last5: v });
        if (er) throw er;
        toast(ok ? '已回報，謝謝！' : '這張訂單目前不能回報');
        lookup();
      } catch (ex) { toast('回報失敗：' + errMsg(ex)); }
    });
  } catch (e) {
    out.innerHTML = `<div class="card err">查詢失敗：${esc(errMsg(e))}</div>`;
  }
}

if (location.hash === '#lookup') showTab('lookup');
addEventListener('hashchange', () => showTab(location.hash === '#lookup' ? 'lookup' : 'order'));
load();
