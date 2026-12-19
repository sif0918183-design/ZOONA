-- Discount percentage and warehouse stock setup for ZOONA.
-- Run this once in the Supabase SQL editor.
--
-- Discount model: the selling price never changes. `discount` is the percentage
-- shown on the storefront and `old_price` is the struck-through price derived
-- from it, so old_price = ceil(price / (1 - discount/100)).
--
-- Stock model: stock_qty is the units left. NULL means "not tracked" (legacy
-- products), 0 means sold out. Orders decrement it by one per ordered unit.
--
-- Sales model: sold_count is the units sold. Checkout raises it in the same
-- update that lowers the stock, and the admin can overwrite it by hand. The
-- storefront shows "تم بيع N" and sorts by it (الأكثر طلباً).

alter table products add column if not exists stock_qty integer;
alter table products add column if not exists sold_count integer not null default 0;

comment on column products.stock_qty is 'Units left; NULL = not tracked, 0 = sold out';
comment on column products.sold_count is 'Units sold; raised by checkout, editable in the admin';

create index if not exists products_warehouse_idx on products (warehouse);
create index if not exists products_stock_qty_idx on products (stock_qty);
create index if not exists products_sold_count_idx on products (sold_count desc);

-- Apply a percentage discount to a whole warehouse (or every product when
-- p_warehouse is null/empty). The selling price is untouched.
create or replace function apply_warehouse_discount(p_percent numeric, p_warehouse text default null)
returns integer
language plpgsql
as $$
declare
  updated integer;
  pct numeric := round(p_percent);
begin
  if p_percent is null or p_percent <= 0 or p_percent >= 95 then
    raise exception 'percent must be between 1 and 94';
  end if;

  update products
     set discount = pct,
         old_price = ceil(price / (1 - pct / 100.0)),
         updated_at = now()
   where price > 0
     and (p_warehouse is null or p_warehouse = '' or warehouse = p_warehouse);

  get diagnostics updated = row_count;
  return updated;
end;
$$;

-- Remove the discount from a warehouse without touching the selling price.
create or replace function clear_warehouse_discount(p_warehouse text default null)
returns integer
language plpgsql
as $$
declare
  updated integer;
begin
  update products
     set discount = null,
         old_price = null,
         updated_at = now()
   where (p_warehouse is null or p_warehouse = '' or warehouse = p_warehouse);

  get diagnostics updated = row_count;
  return updated;
end;
$$;

-- Set one stock quantity for a whole warehouse (or every product).
create or replace function apply_warehouse_stock(p_qty integer, p_warehouse text default null)
returns integer
language plpgsql
as $$
declare
  updated integer;
  qty integer := greatest(coalesce(p_qty, 0), 0);
begin
  update products
     set stock_qty = qty,
         is_out_of_stock = (qty = 0),
         updated_at = now()
   where (p_warehouse is null or p_warehouse = '' or warehouse = p_warehouse);

  get diagnostics updated = row_count;
  return updated;
end;
$$;
