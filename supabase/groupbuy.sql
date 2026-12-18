-- =====================================================================
-- H&R 團購（代購）— Supabase 建表語法
-- 到 Supabase 專案 → SQL Editor → 貼上整份 → Run
-- ・重複執行沒關係（已經建過的會自動略過／升級）
-- ・最後一段記得把 email 換成「你自己登入用的 email」，你才看得到訂單
-- =====================================================================

-- 管理員名單（只有這裡面的 email 登入後能看/改訂單、改商品設定）
create table if not exists gb_admins (
  email text primary key
);

-- 團購設定（只有一列 id=1：標題、商品、尺寸、運送方式、匯款資訊…）
create table if not exists gb_config (
  id int primary key default 1 check (id = 1),
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz default now()
);

-- 訂單
create table if not exists gb_orders (
  id bigserial primary key,
  order_no text unique not null,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  name text not null,
  phone text not null,
  email text,
  social text,            -- 社群暱稱 / LINE / IG / Discord
  items jsonb not null,   -- [{pid,name,size,custom,qty,unit,image}]
  ship_id text,
  ship_name text,
  ship_type text,         -- address（郵局宅配）/ ipostbox（i郵箱）/ pickup（面交自取）
  ship_fee int default 0,
  zip text, city text, district text, address text,
  ipostbox text,
  subtotal int,
  total int,
  pay_last5 text,         -- 匯款帳號末五碼
  note text,
  status text not null default '待付款',  -- 待付款 / 已付款 / 已寄出 / 取消
  tracking_no text,       -- 郵件號碼
  admin_note text         -- 主揪內部備註（買家看不到）
);

-- v2：付款流程、時間軸、專屬連結
alter table gb_orders add column if not exists token text;
alter table gb_orders add column if not exists pay_due timestamptz;      -- 匯款期限
alter table gb_orders add column if not exists pay_note text;           -- 買家回報匯款時的補充（時間、帳戶名…）
alter table gb_orders add column if not exists reported_at timestamptz; -- 買家回報已匯款
alter table gb_orders add column if not exists paid_at timestamptz;     -- 主揪確認收款
alter table gb_orders add column if not exists shipped_at timestamptz;  -- 寄出
alter table gb_orders add column if not exists cancelled_at timestamptz;
alter table gb_orders add column if not exists buyer_msg text;          -- 主揪給買家的留言（買家看得到）
update gb_orders set token = substr(md5(random()::text || clock_timestamp()::text), 1, 10) where token is null;
create index if not exists gb_orders_phone_idx on gb_orders (phone);

alter table gb_admins enable row level security;
alter table gb_config enable row level security;
alter table gb_orders enable row level security;

-- 目前登入者是不是管理員
create or replace function gb_is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from gb_admins
    where lower(email) = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
$$;

-- RLS 規則
drop policy if exists "gb_admins_admin_read" on gb_admins;
create policy "gb_admins_admin_read" on gb_admins for select using (gb_is_admin());

drop policy if exists "gb_config_public_read" on gb_config;
create policy "gb_config_public_read" on gb_config for select using (true);
drop policy if exists "gb_config_admin_insert" on gb_config;
create policy "gb_config_admin_insert" on gb_config for insert with check (gb_is_admin());
drop policy if exists "gb_config_admin_update" on gb_config;
create policy "gb_config_admin_update" on gb_config for update using (gb_is_admin()) with check (gb_is_admin());

-- 訂單：只有管理員能直接讀寫；買家下單/查詢一律走下面的函式（不能直接看到別人的資料）
drop policy if exists "gb_orders_admin_all" on gb_orders;
create policy "gb_orders_admin_all" on gb_orders for all using (gb_is_admin()) with check (gb_is_admin());

grant select on gb_config to anon, authenticated;
grant insert, update on gb_config to authenticated;
grant select on gb_admins to authenticated;
grant select, update, delete on gb_orders to authenticated;

-- 狀態改變時自動記時間（確認收款時間、寄出時間…）
create or replace function gb_orders_stamp() returns trigger
language plpgsql as $$
begin
  if new.status is distinct from old.status then
    if new.status = '待付款' then
      new.paid_at := null; new.shipped_at := null; new.cancelled_at := null;
    elsif new.status = '已付款' then
      new.paid_at := coalesce(new.paid_at, now()); new.shipped_at := null; new.cancelled_at := null;
    elsif new.status = '已寄出' then
      new.paid_at := coalesce(new.paid_at, now()); new.shipped_at := coalesce(new.shipped_at, now()); new.cancelled_at := null;
    elsif new.status = '取消' then
      new.cancelled_at := now();
    end if;
  end if;
  new.updated_at := now();
  return new;
end;
$$;
drop trigger if exists gb_orders_stamp on gb_orders;
create trigger gb_orders_stamp before update on gb_orders for each row execute function gb_orders_stamp();

-- 買家用：訂單編號 + (手機 或 專屬連結代碼) 對得上才算本人
create or replace function gb_match(o gb_orders, p_key text) returns boolean
language sql immutable as $$
  select coalesce(p_key, '') <> '' and (
    o.token = trim(p_key)
    or o.phone = regexp_replace(p_key, '\D', '', 'g')
  );
$$;

-- 買家看得到的訂單內容（不含內部備註）
create or replace function gb_public_order(o gb_orders) returns jsonb
language sql immutable as $$
  select to_jsonb(o) - 'admin_note' - 'id';
$$;

-- ---------------------------------------------------------------------
-- 下單：價格、運費一律由伺服器依「團購設定」重新計算，買家改不了金額
-- ---------------------------------------------------------------------
drop function if exists gb_place_order(jsonb);
create or replace function gb_place_order(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  cfg jsonb; prod jsonb; it jsonb; sz jsonb; ship jsonb;
  qty int; unit int; sub int := 0; fee int := 0; free_over int; pay_days int;
  v_items jsonb := '[]'::jsonb;
  ph text; nm text; custom text; no text; stype text; img text;
  dup gb_orders;
begin
  select data into cfg from gb_config where id = 1;
  if cfg is null or coalesce((cfg ->> 'open')::boolean, false) = false then
    raise exception '目前沒有開放下單';
  end if;
  if coalesce(cfg ->> 'deadline', '') <> '' and now() > (cfg ->> 'deadline')::timestamptz then
    raise exception '已超過下單截止時間';
  end if;

  nm := left(trim(coalesce(p ->> 'name', '')), 40);
  ph := regexp_replace(normalize(coalesce(p ->> 'phone', ''), NFKC), '\D', '', 'g');
  if nm = '' then raise exception '請填寫收件人姓名'; end if;
  if length(ph) < 8 or length(ph) > 15 then raise exception '電話格式不正確'; end if;

  if jsonb_typeof(p -> 'items') is distinct from 'array' or jsonb_array_length(p -> 'items') = 0 then
    raise exception '請至少選一件商品';
  end if;
  if jsonb_array_length(p -> 'items') > 50 then raise exception '品項太多'; end if;

  for it in select value from jsonb_array_elements(p -> 'items') loop
    prod := (select value from jsonb_array_elements(coalesce(cfg -> 'products', '[]'::jsonb))
             where value ->> 'id' = it ->> 'pid' limit 1);
    if prod is null then raise exception '有商品已下架，請重新整理頁面'; end if;
    if coalesce((prod ->> 'soldOut')::boolean, false) then
      raise exception '「%」已售完', prod ->> 'name';
    end if;

    qty := coalesce((it ->> 'qty')::int, 0);
    if qty < 1 or qty > 99 then raise exception '數量不正確'; end if;

    unit := coalesce((prod ->> 'price')::int, 0);
    sz := null;
    if jsonb_array_length(coalesce(prod -> 'sizes', '[]'::jsonb)) > 0 then
      sz := (select value from jsonb_array_elements(prod -> 'sizes')
             where value ->> 'name' = coalesce(it ->> 'size', '') limit 1);
      if sz is null then raise exception '請選擇「%」的尺寸', prod ->> 'name'; end if;
      unit := unit + coalesce((sz ->> 'extra')::int, 0);
    end if;

    custom := '';
    if coalesce(prod ->> 'customLabel', '') <> '' then
      custom := left(trim(coalesce(it ->> 'custom', '')), 40);
      if custom = '' and coalesce((prod ->> 'customRequired')::boolean, false) then
        raise exception '請填寫「%」的%', prod ->> 'name', prod ->> 'customLabel';
      end if;
      if custom <> '' then unit := unit + coalesce((prod ->> 'customFee')::int, 0); end if;
    end if;

    img := coalesce(prod -> 'images' ->> 0, prod ->> 'image', '');
    if img like 'data:%' then img := ''; end if;   -- 內嵌圖片太大，不存進訂單

    sub := sub + unit * qty;
    v_items := v_items || jsonb_build_object(
      'pid', prod ->> 'id', 'name', prod ->> 'name',
      'size', coalesce(sz ->> 'name', ''), 'custom', custom,
      'qty', qty, 'unit', unit, 'image', img);
  end loop;

  ship := (select value from jsonb_array_elements(coalesce(cfg -> 'shipping', '[]'::jsonb))
           where value ->> 'id' = p ->> 'ship' limit 1);
  if ship is null then raise exception '請選擇寄送方式'; end if;
  stype := coalesce(ship ->> 'type', 'address');
  fee := coalesce((ship ->> 'fee')::int, 0);
  free_over := coalesce((cfg ->> 'freeShipOver')::int, 0);
  if free_over > 0 and sub >= free_over then fee := 0; end if;

  if stype = 'address' and (coalesce(p ->> 'zip', '') = '' or coalesce(trim(p ->> 'address'), '') = '') then
    raise exception '請填寫完整收件地址';
  end if;
  if stype = 'ipostbox' and coalesce(trim(p ->> 'ipostbox'), '') = '' then
    raise exception '請填寫 i郵箱 名稱或編號';
  end if;

  -- 防止網路卡住時按兩次：2 分鐘內同一支手機、同樣內容 → 回傳同一張單
  select * into dup from gb_orders
  where phone = ph and items = v_items and total = sub + fee and status = '待付款'
    and created_at > now() - interval '2 minutes'
  order by created_at desc limit 1;
  if dup.id is not null then
    return gb_public_order(dup) || jsonb_build_object('duplicate', true);
  end if;

  loop
    no := to_char(now() at time zone 'Asia/Taipei', 'MMDD') || lpad((floor(random() * 100000))::int::text, 5, '0');
    exit when not exists (select 1 from gb_orders where order_no = no);
  end loop;

  pay_days := coalesce((cfg ->> 'payDays')::int, 0);

  insert into gb_orders (order_no, token, name, phone, email, social, items, ship_id, ship_name, ship_type, ship_fee,
                         zip, city, district, address, ipostbox, subtotal, total, note, pay_due)
  values (no, substr(md5(random()::text || clock_timestamp()::text), 1, 10), nm, ph,
          left(trim(coalesce(p ->> 'email', '')), 120),
          left(trim(coalesce(p ->> 'social', '')), 80),
          v_items, ship ->> 'id', ship ->> 'name', stype, fee,
          case when stype = 'address' then left(p ->> 'zip', 6) end,
          case when stype = 'address' then left(p ->> 'city', 10) end,
          case when stype = 'address' then left(p ->> 'district', 10) end,
          case when stype = 'address' then left(trim(p ->> 'address'), 150) end,
          case when stype = 'ipostbox' then left(trim(p ->> 'ipostbox'), 80) end,
          sub, sub + fee,
          left(trim(coalesce(p ->> 'note', '')), 300),
          case when pay_days > 0 then now() + make_interval(days => pay_days) end)
  returning * into dup;

  return gb_public_order(dup);
end;
$$;

-- 查詢訂單：訂單編號 + 手機（或專屬連結代碼）
drop function if exists gb_lookup(text, text);
-- 用「訂單編號＋專屬碼(token)」或「訂單編號＋手機」找訂單。
-- 用手機找：同一支手機 15 分鐘內猜錯 8 次就暫停，避免有人知道手機號碼後亂猜訂單編號。
create table if not exists gb_lookup_fails (phone text not null, at timestamptz not null default now());
alter table gb_lookup_fails add column if not exists ip text not null default '';
create index if not exists gb_lookup_fails_idx on gb_lookup_fails (phone, at);
alter table gb_lookup_fails enable row level security;

create or replace function gb_find(p_no text, p_key text) returns gb_orders
language plpgsql security definer set search_path = public as $$
declare o gb_orders; k text := trim(coalesce(p_key, '')); d text; v_ip text;
begin
  if k = '' or coalesce(trim(p_no), '') = '' then return null; end if;
  select * into o from gb_orders g where g.order_no = upper(trim(p_no)) and g.token = k;
  if o.id is not null then return o; end if;
  d := regexp_replace(normalize(k, NFKC), '\D', '', 'g');
  if d !~ '^09\d{8}$' then return null; end if;
  -- 來源 IP：優先用 Cloudflare 給的 cf-connecting-ip；否則用 x-forwarded-for 的「最後一個」（代理加上去的，買家改不了）
  begin
    v_ip := coalesce(nullif(current_setting('request.headers', true)::json ->> 'cf-connecting-ip', ''),
                     trim(regexp_replace(coalesce(current_setting('request.headers', true)::json ->> 'x-forwarded-for', ''), '^.*,', '')));
  exception when others then v_ip := ''; end;
  -- 同一個來源猜同一支手機：15 分鐘 8 次；全部來源合計：1 小時 40 次（避免別人故意把買家鎖住）
  if (select count(*) from gb_lookup_fails f where f.phone = d and f.ip = coalesce(v_ip, '') and f.at > now() - interval '15 minutes') >= 8
     or (select count(*) from gb_lookup_fails f where f.phone = d and f.at > now() - interval '1 hour') >= 40 then
    raise exception '查詢錯太多次了，請晚一點（最多 1 小時）再試，或用下單時的專屬連結查詢';
  end if;
  select * into o from gb_orders g where g.order_no = regexp_replace(upper(normalize(trim(p_no), NFKC)), '\s', '', 'g') and g.phone = d;
  if o.id is null then
    insert into gb_lookup_fails (phone, ip) values (d, coalesce(v_ip, ''));
    delete from gb_lookup_fails where at < now() - interval '1 day';
  end if;
  return o;
end;
$$;

-- 買家看到的內容：用手機查的只給部分遮蔽的姓名地址，也不給專屬碼（不能取消訂單）
create or replace function gb_buyer_view(o gb_orders, p_key text) returns jsonb
language sql immutable as $$
  select case when o.token = trim(coalesce(p_key, '')) then gb_public_order(o)
  else gb_public_order(o) - 'token' - 'email' - 'social' || jsonb_build_object(
    'masked', true,
    'name', left(o.name, 1) || repeat('○', greatest(char_length(o.name) - 2, 1)) || case when char_length(o.name) > 2 then right(o.name, 1) else '' end,
    'address', case when coalesce(o.address, '') = '' then '' else left(o.address, 3) || '…（已隱藏）' end,
    'ipostbox', o.ipostbox,
    'note', '')
  end;
$$;

drop function if exists gb_lookup(text, text);
create or replace function gb_lookup(p_no text, p_key text) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare o gb_orders := gb_find(p_no, p_key);
begin
  if o.id is null then return null; end if;
  return gb_buyer_view(o, p_key);
end;
$$;

-- 回報已匯款（末五碼 + 補充說明），只限「待付款」
drop function if exists gb_report_payment(text, text, text);
create or replace function gb_report_payment(p_no text, p_key text, p_last5 text, p_note text default '') returns jsonb
language plpgsql security definer set search_path = public as $$
declare d text := left(regexp_replace(normalize(coalesce(p_last5, ''), NFKC), '\D', '', 'g'), 5); o gb_orders := gb_find(p_no, p_key);
begin
  if length(d) <> 5 then raise exception '帳號末五碼要是 5 位數字'; end if;
  if o.id is null then raise exception '找不到這張訂單'; end if;
  update gb_orders g set pay_last5 = d, pay_note = left(trim(coalesce(p_note, '')), 120), reported_at = now()
  where g.id = o.id and g.status = '待付款'
  returning * into o;
  if o.id is null then raise exception '這張訂單目前不能回報匯款（可能已確認或已取消）'; end if;
  return gb_buyer_view(o, p_key);
end;
$$;

-- 買家自己取消（只限還沒回報匯款的「待付款」訂單，而且要有專屬碼）
create or replace function gb_cancel_order(p_no text, p_key text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare o gb_orders;
begin
  if not exists (select 1 from gb_orders g where g.order_no = upper(trim(p_no)) and g.token = trim(coalesce(p_key, ''))) then
    raise exception '要取消訂單請用下單時的專屬連結打開，或私訊主揪';
  end if;
  update gb_orders g set status = '取消',
         admin_note = trim(coalesce(g.admin_note, '') || ' 買家自行取消')
  where g.order_no = upper(trim(p_no)) and g.token = trim(coalesce(p_key, ''))
    and g.status = '待付款' and g.reported_at is null
  returning * into o;
  if o.id is null then raise exception '這張訂單已經回報匯款或處理中，要取消請私訊主揪'; end if;
  return gb_public_order(o);
end;
$$;

-- 公開統計（只有數字，沒有個資）：目前幾張單、幾件
create or replace function gb_public_stats() returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'orders', count(*),
    'pieces', coalesce(sum((select sum((i ->> 'qty')::int) from jsonb_array_elements(items) i)), 0))
  from gb_orders where status <> '取消';
$$;

revoke all on function gb_place_order(jsonb) from public;
revoke all on function gb_lookup(text, text) from public;
revoke all on function gb_find(text, text) from public;
revoke all on function gb_report_payment(text, text, text, text) from public;
revoke all on function gb_cancel_order(text, text) from public;
revoke all on function gb_public_stats() from public;
grant execute on function gb_place_order(jsonb) to anon, authenticated;
grant execute on function gb_lookup(text, text) to anon, authenticated;
grant execute on function gb_report_payment(text, text, text, text) to anon, authenticated;
grant execute on function gb_cancel_order(text, text) to anon, authenticated;
grant execute on function gb_public_stats() to anon, authenticated;
grant execute on function gb_is_admin() to anon, authenticated;

-- ---------------------------------------------------------------------
-- 商品圖片空間（Supabase Storage，公開讀取；只有主揪能上傳/刪除）
-- ---------------------------------------------------------------------
do $do$
begin
  if exists (select 1 from pg_namespace where nspname = 'storage') then
    insert into storage.buckets (id, name, public) values ('gb-images', 'gb-images', true)
      on conflict (id) do update set public = true;
    execute 'drop policy if exists "gb_images_admin_select" on storage.objects';
    execute 'drop policy if exists "gb_images_admin_insert" on storage.objects';
    execute 'drop policy if exists "gb_images_admin_update" on storage.objects';
    execute 'drop policy if exists "gb_images_admin_delete" on storage.objects';
    execute $p$create policy "gb_images_admin_select" on storage.objects for select to authenticated using (bucket_id = 'gb-images' and public.gb_is_admin())$p$;
    execute $p$create policy "gb_images_admin_insert" on storage.objects for insert to authenticated with check (bucket_id = 'gb-images' and public.gb_is_admin())$p$;
    execute $p$create policy "gb_images_admin_update" on storage.objects for update to authenticated using (bucket_id = 'gb-images' and public.gb_is_admin())$p$;
    execute $p$create policy "gb_images_admin_delete" on storage.objects for delete to authenticated using (bucket_id = 'gb-images' and public.gb_is_admin())$p$;
  end if;
exception when others then
  -- 圖片空間建不起來也不影響下單功能；後台上傳圖片時會自動改存進設定檔
  raise warning 'gb-images storage setup skipped: %', sqlerrm;
end
$do$;

-- ---------------------------------------------------------------------
-- ★ 把下面的 email 換成你自己的（可以放多個主揪），再執行一次這行
-- ---------------------------------------------------------------------
insert into gb_admins (email) values ('換成你的email@gmail.com') on conflict do nothing;
