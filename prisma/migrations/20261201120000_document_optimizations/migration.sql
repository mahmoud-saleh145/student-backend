-- Post-upload PDF optimization bookkeeping. Additive only: no existing table
-- or column changes, so it is safe to deploy before the feature is enabled.

-- CreateEnum
CREATE TYPE "DocumentOptimizationTarget" AS ENUM ('ATTACHMENT', 'LIBRARY_PART');

-- CreateEnum
CREATE TYPE "DocumentOptimizationStatus" AS ENUM ('PENDING', 'RUNNING', 'OPTIMIZED', 'SKIPPED', 'FAILED', 'ROLLED_BACK');

-- CreateTable
CREATE TABLE "document_optimizations" (
    "id" TEXT NOT NULL,
    "targetType" "DocumentOptimizationTarget" NOT NULL,
    "targetId" TEXT NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "sourceSize" BIGINT,
    "sourceSha256" TEXT,
    "optimizedKey" TEXT,
    "optimizedSize" BIGINT,
    "optimizedSha256" TEXT,
    "status" "DocumentOptimizationStatus" NOT NULL DEFAULT 'PENDING',
    "reason" TEXT,
    "details" JSONB,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "document_optimizations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "document_optimizations_targetType_targetId_sourceKey_key" ON "document_optimizations"("targetType", "targetId", "sourceKey");

-- CreateIndex
CREATE INDEX "document_optimizations_status_updatedAt_idx" ON "document_optimizations"("status", "updatedAt");
