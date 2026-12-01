/**
 * READ-ONLY audit of the extra objects PDF optimization keeps in storage.
 *
 *   npx ts-node -r tsconfig-paths/register scripts/pdf-optimization-retention-audit.ts [--json out.json] [--no-head]
 *   node dist/scripts/pdf-optimization-retention-audit.js
 *
 * Optimization never deletes the uploaded original; it is the rollback copy.
 * Every original and every optimized copy is recorded in `document_optimizations`,
 * so both stay identifiable after the document is later replaced, deleted or
 * rolled back. This script classifies each recorded object and sums its bytes:
 *
 *   original-rollback-copy   the document serves the optimized copy; the original is the rollback copy
 *   original-live            the document serves the original again (rolled back)
 *   original-orphan-replaced the document was replaced since; nothing references the original
 *   original-orphan-deleted  the document was deleted; nothing references the original
 *   optimized-live           the optimized copy the document serves
 *   optimized-orphan         an optimized copy nothing references (rolled back, replaced, deleted)
 *
 * It changes nothing (SELECT + HEAD only). Sizes come from storage (HEAD)
 * unless --no-head, in which case the recorded sizes are used.
 *
 * Future cleanup (NOT implemented; see docs/PDF_OPTIMIZATION.md, "Retention"):
 * only `*-orphan-*` objects older than the retention window are candidates,
 * each re-verified as unreferenced by any attachment / library part right
 * before deletion, after a backup snapshot, with owner approval.
 */
import { DocumentOptimizationTarget, PrismaClient } from '@prisma/client';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { writeFileSync } from 'node:fs';

import { storageConfig } from '../src/config/configuration';

type Category =
  | 'original-rollback-copy'
  | 'original-live'
  | 'original-orphan-replaced'
  | 'original-orphan-deleted'
  | 'optimized-live'
  | 'optimized-orphan';

async function main(): Promise<void> {
  const noHead = process.argv.includes('--no-head');
  const jsonAt = process.argv.indexOf('--json');
  const jsonOut = jsonAt >= 0 ? process.argv[jsonAt + 1] : undefined;
  const prisma = new PrismaClient();
  // The application's own storage settings (src/config/configuration.ts), so
  // this audit reads exactly where the API and worker write. Rebuilding them
  // here once got `R2_ENDPOINT=` (empty, as in production) wrong.
  const cfg = storageConfig();
  const s3 = new S3Client({
    region: cfg.region,
    endpoint: cfg.endpoint,
    forcePathStyle: cfg.forcePathStyle,
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
  });
  const bucketFor = (key: string) => (key.startsWith('library/') ? cfg.buckets.library : cfg.buckets.media);
  const head = async (key: string, recorded: bigint | null): Promise<number | null> => {
    if (noHead) return recorded === null ? null : Number(recorded);
    try {
      const h = await s3.send(new HeadObjectCommand({ Bucket: bucketFor(key), Key: key }));
      return h.ContentLength ?? null;
    } catch {
      return null; // missing (or unreachable): reported as such
    }
  };

  try {
    const rows = await prisma.documentOptimization.findMany({
      where: { OR: [{ optimizedKey: { not: null } }, { status: { in: ['OPTIMIZED', 'ROLLED_BACK'] } }] },
      orderBy: { createdAt: 'asc' },
    });
    const items: { category: Category; key: string; bytes: number | null; targetType: string; targetId: string; optimizationId: string }[] = [];
    for (const row of rows) {
      const target =
        row.targetType === DocumentOptimizationTarget.ATTACHMENT
          ? await prisma.attachment.findUnique({ where: { id: row.targetId }, select: { objectKey: true, deletedAt: true } })
          : await prisma.libraryPart.findUnique({ where: { id: row.targetId }, select: { objectKey: true, deletedAt: true } });
      const deleted = !target || target.deletedAt !== null;
      const current = target?.objectKey;
      const base = { targetType: row.targetType, targetId: row.targetId, optimizationId: row.id };
      // Any OTHER row/document may also point at a key (it should not, but never assume).
      const referenced = async (key: string) =>
        (await prisma.attachment.count({ where: { objectKey: key, deletedAt: null } })) +
          (await prisma.libraryPart.count({ where: { objectKey: key, deletedAt: null } })) >
        0;

      let originalCategory: Category;
      if (!deleted && current === row.sourceKey) originalCategory = 'original-live';
      else if (!deleted && current === row.optimizedKey) originalCategory = 'original-rollback-copy';
      else if (await referenced(row.sourceKey)) originalCategory = 'original-live';
      else originalCategory = deleted ? 'original-orphan-deleted' : 'original-orphan-replaced';
      items.push({ ...base, category: originalCategory, key: row.sourceKey, bytes: await head(row.sourceKey, row.sourceSize) });

      if (row.optimizedKey) {
        const live = (!deleted && current === row.optimizedKey) || (await referenced(row.optimizedKey));
        items.push({ ...base, category: live ? 'optimized-live' : 'optimized-orphan', key: row.optimizedKey, bytes: await head(row.optimizedKey, row.optimizedSize) });
      }
    }

    const summary: Record<string, { objects: number; bytes: number; missing: number }> = {};
    for (const i of items) {
      const s = (summary[i.category] ??= { objects: 0, bytes: 0, missing: 0 });
      s.objects++;
      if (i.bytes === null) s.missing++;
      else s.bytes += i.bytes;
    }
    console.log(`document_optimizations rows with stored objects: ${rows.length}`);
    for (const [category, s] of Object.entries(summary).sort()) {
      console.log(`${category.padEnd(26)} ${String(s.objects).padStart(6)} objects ${(s.bytes / 1e6).toFixed(1).padStart(10)} MB${s.missing ? `  (${s.missing} not found in storage)` : ''}`);
    }
    const reclaimable = ['original-orphan-replaced', 'original-orphan-deleted', 'optimized-orphan']
      .map((c) => summary[c]?.bytes ?? 0)
      .reduce((a, b) => a + b, 0);
    console.log(`unreferenced (future cleanup candidates, NOT deleted): ${(reclaimable / 1e6).toFixed(1)} MB`);
    if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ at: new Date().toISOString(), summary, items }, null, 1));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
