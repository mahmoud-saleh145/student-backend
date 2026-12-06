-- CreateEnum
CREATE TYPE "RedgeDashStatus" AS ENUM ('QUEUED', 'PROCESSING', 'READY', 'FAILED');

-- AlterTable
ALTER TABLE "playback_tickets" ADD COLUMN     "redgeAssetId" TEXT;

-- CreateTable
CREATE TABLE "redge_dash_assets" (
    "id" TEXT NOT NULL,
    "videoId" TEXT NOT NULL,
    "rootId" TEXT NOT NULL,
    "status" "RedgeDashStatus" NOT NULL DEFAULT 'QUEUED',
    "objectPrefix" TEXT NOT NULL,
    "heights" INTEGER[],
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "redge_dash_assets_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "redge_dash_assets_objectPrefix_key" ON "redge_dash_assets"("objectPrefix");

-- CreateIndex
CREATE INDEX "redge_dash_assets_videoId_status_publishedAt_idx" ON "redge_dash_assets"("videoId", "status", "publishedAt");

-- AddForeignKey
ALTER TABLE "redge_dash_assets" ADD CONSTRAINT "redge_dash_assets_videoId_fkey" FOREIGN KEY ("videoId") REFERENCES "videos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "playback_tickets" ADD CONSTRAINT "playback_tickets_redgeAssetId_fkey" FOREIGN KEY ("redgeAssetId") REFERENCES "redge_dash_assets"("id") ON DELETE SET NULL ON UPDATE CASCADE;
