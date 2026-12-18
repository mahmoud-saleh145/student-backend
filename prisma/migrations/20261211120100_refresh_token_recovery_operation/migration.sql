-- Metadata-only, but it needs an exclusive lock on a table every request reads.
-- Give up after 3 s instead of queueing live traffic behind a long transaction.
-- One table per migration, so it cannot deadlock with a refresh in progress.
SET lock_timeout = '3s';

ALTER TABLE "refresh_tokens"
  ADD COLUMN "recoveryOperation" TEXT,
  ADD COLUMN "recoveryUntil" TIMESTAMP(3),
  ADD COLUMN "recoveryNonces" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "recoveryRemaining" INTEGER NOT NULL DEFAULT 0;

RESET lock_timeout;
