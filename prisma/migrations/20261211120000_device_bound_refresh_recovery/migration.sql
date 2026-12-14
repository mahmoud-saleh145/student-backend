ALTER TABLE "sessions" ADD COLUMN "refreshRecoveryPublicKey" TEXT;

ALTER TABLE "refresh_tokens"
  ADD COLUMN "recoveryOperation" TEXT,
  ADD COLUMN "recoveryUntil" TIMESTAMP(3),
  ADD COLUMN "recoveryNonces" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "recoveryRemaining" INTEGER NOT NULL DEFAULT 0;
