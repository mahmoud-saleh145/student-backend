-- Metadata-only, but it needs an exclusive lock on a table every request reads.
-- Give up after 3 s instead of queueing live traffic behind a long transaction.
-- One table per migration, so it cannot deadlock with a refresh in progress.
SET lock_timeout = '3s';

ALTER TABLE "sessions" ADD COLUMN "refreshRecoveryPublicKey" TEXT;

RESET lock_timeout;
