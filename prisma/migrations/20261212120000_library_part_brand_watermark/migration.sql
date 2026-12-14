BEGIN;

-- The initial default preserves the branded artwork for rows that predate this
-- migration. Changing the default affects only future inserts. A retry skips
-- the column addition and preserves every saved preference.
ALTER TABLE "library_parts"
  ADD COLUMN IF NOT EXISTS "showBrandWatermark" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "library_parts"
  ALTER COLUMN "showBrandWatermark" SET DEFAULT false;

COMMIT;
