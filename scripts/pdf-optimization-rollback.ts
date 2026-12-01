/**
 * Roll back automatic PDF optimization: point documents at their originals again.
 *
 *   npx ts-node -r tsconfig-paths/register scripts/pdf-optimization-rollback.ts [selection] [--apply]
 *   node dist/scripts/pdf-optimization-rollback.js [selection] [--apply]        (inside the image)
 *
 * Selection (one is required, so a bare run can never roll back everything by accident):
 *   --id <optimizationId>[,<id>...]   specific document_optimizations rows
 *   --target <attachmentOrPartId>     every optimized version of one document
 *   --since <ISO time>                every row optimized at or after this time
 *   --all                             every OPTIMIZED row
 *
 * Without --apply it only prints what it would do.
 *
 * Per row, in one transaction: the attachment / library part goes back to
 * `sourceKey` and `sourceSize` ONLY IF it still points at `optimizedKey`
 * (a document replaced since is left alone), and the row becomes ROLLED_BACK.
 * Nothing is deleted: the original was never touched, and the optimized object
 * stays so the rollback itself can be undone by hand. The next ticket for the
 * document signs the original key; tickets already issued keep working.
 */
import { DocumentOptimizationStatus, DocumentOptimizationTarget, Prisma, PrismaClient } from '@prisma/client';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const ids = arg('--id')?.split(',').map((s) => s.trim()).filter(Boolean);
  const target = arg('--target');
  const since = arg('--since');
  const all = process.argv.includes('--all');
  if (!ids && !target && !since && !all) {
    console.error('Refusing to run without a selection: pass --id, --target, --since or --all (and --apply to change anything).');
    process.exit(64);
  }
  if (since && Number.isNaN(Date.parse(since))) {
    console.error(`--since ${since} is not a date`);
    process.exit(64);
  }

  const where: Prisma.DocumentOptimizationWhereInput = {
    status: DocumentOptimizationStatus.OPTIMIZED,
    ...(ids ? { id: { in: ids } } : {}),
    ...(target ? { targetId: target } : {}),
    ...(since ? { finishedAt: { gte: new Date(since) } } : {}),
  };
  const prisma = new PrismaClient();
  try {
    const rows = await prisma.documentOptimization.findMany({ where, orderBy: { finishedAt: 'asc' } });
    console.log(`${rows.length} optimized document version(s) selected${apply ? '' : ' (dry run: add --apply to change them)'}`);
    let restored = 0;
    let skipped = 0;
    for (const row of rows) {
      const line = `${row.targetType} ${row.targetId}: ${row.optimizedKey} -> ${row.sourceKey}`;
      if (!row.optimizedKey) {
        console.log(`SKIP ${line} (no optimized key recorded)`);
        skipped++;
        continue;
      }
      if (!apply) {
        console.log(`WOULD RESTORE ${line}`);
        continue;
      }
      const done = await prisma.$transaction(async (tx) => {
        const data = { objectKey: row.sourceKey, ...(row.sourceSize !== null ? { sizeBytes: row.sourceSize } : {}) };
        // Never repoint a deleted document (its delete may have removed the original).
        const whereTarget = { id: row.targetId, objectKey: row.optimizedKey as string, deletedAt: null };
        const switched =
          row.targetType === DocumentOptimizationTarget.ATTACHMENT
            ? await tx.attachment.updateMany({ where: whereTarget, data })
            : await tx.libraryPart.updateMany({ where: whereTarget, data });
        if (switched.count !== 1) return false;
        await tx.documentOptimization.update({
          where: { id: row.id },
          data: { status: DocumentOptimizationStatus.ROLLED_BACK, reason: `rolled back ${new Date().toISOString()}` },
        });
        return true;
      });
      console.log(`${done ? 'RESTORED' : 'SKIP'} ${line}${done ? '' : ' (document no longer points at the optimized key)'}`);
      if (done) restored++;
      else skipped++;
    }
    if (apply) console.log(`restored ${restored}, skipped ${skipped}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
