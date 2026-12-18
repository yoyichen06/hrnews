-- =====================================================================
-- 戰隊衣服團購（代購）— Supabase 建表語法
-- 到 Supabase 專案 → SQL Editor → 貼上整份 → Run（重複執行也沒關係）
-- 最後一段記得把 email 換成「你自己登入用的 email」，你才看得到訂單。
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
  items jsonb not null,   -- [{pid,name,size,custom,qty,unit}]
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
  admin_note text
);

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

-- ---------------------------------------------------------------------
-- 下單：價格、運費一律由伺服器依「團購設定」重新計算，買家改不了金額
-- ---------------------------------------------------------------------
create or replace function gb_place_order(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  cfg jsonb; prod jsonb; it jsonb; sz jsonb; ship jsonb;
  qty int; unit int; sub int := 0; fee int := 0; free_over int;
  items jsonb := '[]'::jsonb;
  ph text; nm text; custom text; no text; stype text;
begin
  select data into cfg from gb_config where id = 1;
  if cfg is null or coalesce((cfg ->> 'open')::boolean, false) = false then
    raise exception '目前沒有開放下單';
  end if;
  if coalesce(cfg ->> 'deadline', '') <> '' and now() > (cfg ->> 'deadline')::timestamptz then
    raise exception '已超過下單截止時間';
  end if;

  nm := left(trim(coalesce(p ->> 'name', '')), 40);
  ph := regexp_replace(coalesce(p ->> 'phone', ''), '\D', '', 'g');
  if nm = '' then raise exception '請填寫收件人姓名'; end if;
  if length(ph) < 8 or length(ph) > 15 then raise exception '電話格式不正確'; end if;

  if jsonb_typeof(p -> 'items') is distinct from 'array' or jsonb_array_length(p -> 'items') = 0 then
    raise exception '請至少選一件商品';
  end if;
  if jsonb_array_length(p -> 'items') > 50 then raise exception '品項太多'; end if;

  for it in select value from jsonb_array_elements(p -> 'items') loop
    prod := (select value from jsonb_array_elements(coalesce(cfg -> 'products', '[]'::jsonb))
             where value ->> 'id' = it ->> 'pid' limit 1);
    if prod is null then raise exception '商品已下架或不存在'; end if;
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

    sub := sub + unit * qty;
    items := items || jsonb_build_object(
      'pid', prod ->> 'id', 'name', prod ->> 'name',
      'size', coalesce(sz ->> 'name', ''), 'custom', custom,
      'qty', qty, 'unit', unit);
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

  loop
    no := to_char(now() at time zone 'Asia/Taipei', 'MMDD') || lpad((floor(random() * 10000))::int::text, 4, '0');
    exit when not exists (select 1 from gb_orders where order_no = no);
  end loop;

  insert into gb_orders (order_no, name, phone, email, social, items, ship_id, ship_name, ship_type, ship_fee,
                         zip, city, district, address, ipostbox, subtotal, total, pay_last5, note)
  values (no, nm, ph,
          left(trim(coalesce(p ->> 'email', '')), 120),
          left(trim(coalesce(p ->> 'social', '')), 80),
          items, ship ->> 'id', ship ->> 'name', stype, fee,
          case when stype = 'address' then left(p ->> 'zip', 6) end,
          case when stype = 'address' then left(p ->> 'city', 10) end,
          case when stype = 'address' then left(p ->> 'district', 10) end,
          case when stype = 'address' then left(trim(p ->> 'address'), 150) end,
          case when stype = 'ipostbox' then left(trim(p ->> 'ipostbox'), 80) end,
          sub, sub + fee,
          nullif(left(regexp_replace(coalesce(p ->> 'last5', ''), '\D', '', 'g'), 5), ''),
          left(trim(coalesce(p ->> 'note', '')), 300));

  return jsonb_build_object('order_no', no, 'subtotal', sub, 'ship_fee', fee, 'total', sub + fee, 'items', items);
end;
$$;

-- 查詢訂單（要同時對上 訂單編號 + 電話）
create or replace function gb_lookup(p_no text, p_phone text) returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(o) - 'admin_note' - 'id'
  from gb_orders o
  where o.order_no = upper(trim(p_no))
    and o.phone = regexp_replace(coalesce(p_phone, ''), '\D', '', 'g')
  limit 1;
$$;

-- 回報匯款末五碼（只限「待付款」的訂單）
create or replace function gb_report_payment(p_no text, p_phone text, p_last5 text) returns boolean
language plpgsql security definer set search_path = public as $$
declare d text := left(regexp_replace(coalesce(p_last5, ''), '\D', '', 'g'), 5);
begin
  if length(d) <> 5 then raise exception '請輸入 5 位數字'; end if;
  update gb_orders set pay_last5 = d, updated_at = now()
  where order_no = upper(trim(p_no))
    and phone = regexp_replace(coalesce(p_phone, ''), '\D', '', 'g')
    and status = '待付款';
  return found;
end;
$$;

revoke all on function gb_place_order(jsonb) from public;
revoke all on function gb_lookup(text, text) from public;
revoke all on function gb_report_payment(text, text, text) from public;
grant execute on function gb_place_order(jsonb) to anon, authenticated;
grant execute on function gb_lookup(text, text) to anon, authenticated;
grant execute on function gb_report_payment(text, text, text) to anon, authenticated;
grant execute on function gb_is_admin() to anon, authenticated;

-- ---------------------------------------------------------------------
-- ★ 把下面的 email 換成你自己的（可以放多個主揪），再執行一次這行
-- ---------------------------------------------------------------------
insert into gb_admins (email) values ('換成你的email@gmail.com') on conflict do nothing;
