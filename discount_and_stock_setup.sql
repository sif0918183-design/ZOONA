-- Discount percentage and warehouse stock setup for ZOONA.
-- Run this once in the Supabase SQL editor.
--
-- Discount model: the selling price never changes. `discount` is the percentage
-- shown on the storefront and `old_price` is the struck-through price derived
-- from it, so old_price = ceil(price / (1 - discount/100)).
--
-- Stock model: stock_qty is the units left. NULL means "not tracked" (legacy
-- products), 0 means sold out. Orders decrement it by one per ordered unit.

alter table products add column if not exists stock_qty integer;

comment on column products.stock_qty is 'Units left; NULL = not tracked, 0 = sold out';

create index if not exists products_warehouse_idx on products (warehouse);
create index if not exists products_stock_qty_idx on products (stock_qty);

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

-- Decrement stock when an order is recorded. Returns the remaining units
-- (or null when the product is not tracked).
create or replace function decrement_product_stock(p_product_id bigint, p_quantity integer default 1)
returns integer
language plpgsql
as $$
declare
  remaining integer;
begin
  update products
     set stock_qty = greatest(coalesce(stock_qty, 0) - greatest(coalesce(p_quantity, 1), 1), 0),
         is_out_of_stock = (greatest(coalesce(stock_qty, 0) - greatest(coalesce(p_quantity, 1), 1), 0) = 0),
         updated_at = now()
   where id = p_product_id
     and stock_qty is not null
  returning stock_qty into remaining;

  return remaining;
end;
$$;
