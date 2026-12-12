-- ZOONA: multi-image products + price freshness support
-- Run this in the Supabase SQL Editor.

-- 1) Primary image file id (ImageKit fileId for the current main image)
ALTER TABLE products ADD COLUMN IF NOT EXISTS image_file_id TEXT;

-- 2) Additional images (max 8 total including the primary image).
--    Each entry: { "url": "https://...", "fileId": "imagekit-file-id-or-null" }
ALTER TABLE products ADD COLUMN IF NOT EXISTS additional_images JSONB DEFAULT '[]'::jsonb;

-- Normalize legacy nulls so the API always returns an array.
UPDATE products SET additional_images = '[]'::jsonb WHERE additional_images IS NULL;

-- 3) Price freshness metadata. The API writes updated_at on every product save,
--    and the trigger keeps it correct for direct SQL/bulk updates too.
ALTER TABLE products ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
UPDATE products SET updated_at = NOW() WHERE updated_at IS NULL;

CREATE OR REPLACE FUNCTION set_products_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_products_updated_at ON products;
CREATE TRIGGER trg_products_updated_at
BEFORE UPDATE ON products
FOR EACH ROW
EXECUTE FUNCTION set_products_updated_at();

CREATE INDEX IF NOT EXISTS idx_products_updated_at ON products(updated_at DESC);
