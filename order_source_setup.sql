-- Marks orders whose basket was prepared by an AI assistant (ChatGPT, Claude …)
-- through the signed cart link /api/cart-link.
-- Until this runs, checkout still works: the order is saved without the tag
-- (lib/checkout.js logs "[Checkout] orders.source is missing").

alter table public.orders add column if not exists source text;

comment on column public.orders.source is
  'AI assistant that prepared the basket: chatgpt | claude | gemini | perplexity | copilot | whatsapp | agent. NULL for direct orders.';

-- The admin panel filters/labels by this column; a partial index keeps it cheap.
create index if not exists orders_source_idx
  on public.orders (source)
  where source is not null;
