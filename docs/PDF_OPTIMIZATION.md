# Automatic PDF optimization (post-upload)

Heavy scanned PDFs (600 dpi bilevel page scans) are re-encoded at 300 dpi in the
background after upload. The change is visually lossless at every size the
readers draw. Files get about 70–79% smaller, and each page needs about a
quarter of the memory to display (139 MB → 35 MB RGBA for an A4 page). Heavy
pages crashed the mobile PDF reader on low-RAM phones in November 2026.

**Status: OFF by default.** Nothing happens until `PDF_OPTIMIZATION_ENABLED=true`
is set on the API and on a worker that consumes the `document-optimization`
queue. The database migration is additive and safe to deploy first.

## What is covered

| Upload | Registered by | Bucket / new key |
|---|---|---|
| Course attachments: course, section, and lecture (lesson) scope | `POST /attachments` (`AttachmentsService.create`) | `media`, `attachments/<courseId>/<uuid>.pdf` |
| Library documents | `POST /admin/library/materials/:id/parts` and a document replacement via `PATCH /admin/library/parts/:id` | `library`, `library/<uuid>.pdf` |

Only PDFs are considered: `mimeType` is `application/pdf`, or the key ends in `.pdf`.

## Architecture

```
dashboard upload ─► R2 (original)            API (Render)                 Worker (laptop Docker)
                    POST /attachments ─► row created ─► document_optimizations    document-optimization queue
                                         (response returns)     row PENDING ─► BullMQ job ─► DocumentOptimizationProcessor
                                                                                          │ 1. re-read target (stand down if replaced/deleted)
                                                                                          │ 2. download original (resumable, ETag-pinned)
                                                                                          │ 3. python pdf_optimizer.py optimize   (pikepdf/qpdf + Pillow)
                                                                                          │ 4. python pdf_optimizer.py compare    (object-graph identity)
                                                                                          │ 5. node validate.mjs                  (pdf.js, the readers' renderer)
                                                                                          │ 6. upload NEW key (If-None-Match: *) + read-back SHA-256
                                                                                          └ 7. ONE transaction: switch target IF still on the original; row OPTIMIZED
```

- **The upload is never blocked.** Registration writes the row and enqueues
  without waiting (`void`). Every error is caught and logged, and the queue call
  has a 5 s bound. The response does not depend on any of it.
- **Isolated queue.** `document-optimization` has its own BullMQ consumer with
  the background polling profile.
  - Concurrency is **fixed at one** and is not configurable.
  - It is a separate queue with its own consumer, so it can never take a
    video or mobile-HLS slot. Their consumers, concurrency and
    `MOBILE_ENCODE_SLOTS` are unchanged.
  - With the switch off, the consumer is not registered at all, so it adds no
    Redis polling.
- **Video first.**
  - **Waiting:** before starting, a document job checks the `video-processing`
    and `mobile-video-processing` queues. While either has an active job, it
    waits 5 minutes and checks again. Waiting consumes no attempt and does not
    start any work.
  - **Bound on waiting:** after 12 hours of waiting it runs anyway, so a
    permanent video backlog cannot starve documents.
  - **Low priority:** every optimizer and validator process runs at the lowest
    CPU and I/O priority (`ionice -c 3 nice -n 19`). An encode that starts while
    a document is mid-job still wins the CPU.
- **Isolated processes.** The optimizer runs as child processes, each in its own scratch directory (removed afterwards). Limits:
  - a wall-clock timeout, enforced with SIGKILL;
  - a Python address-space cap (Linux `RLIMIT_AS`, 1 GB);
  - a validator heap cap (512 MB) **and** a whole-process RSS watchdog (768 MB). Over it, the file is left as uploaded;
  - a minimal environment with no secrets.

  A sweep also removes scratch directories left by a killed worker.
- **Crash-safe claim.** Each run claims the row by advancing `attempts`, which
  acts as a fencing token. Every later write by that run, including activation,
  is conditional on still holding the claim. A stalled duplicate run that wakes
  up after BullMQ re-delivered the job therefore cannot overwrite or delete the
  newer run's work. After 6 starts without finishing (for example, repeated
  OOM kills), the row becomes `FAILED`. It is not retried forever.
- **No new paid infrastructure.** It uses the same image, the same laptop
  worker, the same Upstash Redis and Neon Postgres, and R2. The cost is one
  extra BullMQ consumer, polling only while enabled.

## Detection rules (`tools/pdf-optimizer/pdf_optimizer.py`)

For each page, every image drawn with `Do` is examined with the transform in
force (q/Q/cm tracked), so the **effective DPI uses the real placement**.

An image is optimized only if **all** of these hold:

| Rule | Why |
|---|---|
| 1 bit per component, `DeviceGray`, not an image mask | Only bilevel scans. **Colour and grayscale images are never converted.** |
| Effective resolution ≥ 450 dpi | 300 dpi scans and normal documents are left alone. |
| Filter is CCITTFax or Flate (single), keys within an allow-list, `/Decode` identity or absent | Anything unusual (JBIG2, SMask, a custom Decode) is left alone. |
| Drawn exactly once, referenced from exactly one place | A shared or repeated image could not be validated per placement. |
| Indirect object (not inline) | |

The document is then optimized only if the result is ≥ 15% smaller and every
replaced page keeps an ink ratio within 0.7–1.3 of the original. This guard
catches inverted or blanked pages.

**Never touched:** text, fonts, vector drawing, forms, annotations (ink and pen
marks, popups, links), stamps, watermarks, colour and grayscale photos,
metadata/XMP, outlines, page boxes, rotation, page order, and linearization
("fast web view" is preserved).

**Refused (kept as uploaded):** not a PDF, malformed (no silent qpdf repair),
encrypted, more than 1,500 pages, more than 500,000 objects, larger than
200 MB, or any single image over 200 megapixels (decompression bombs).

## Optimization (the verified configuration)

The scan is decoded by pikepdf + Pillow (libtiff). This decode is bit-identical
to pdf.js on the production files. It is then:

- downsampled with **Lanczos** to 300 dpi (an exact ÷2 for 600 dpi);
- thresholded at **128** with no dithering;
- re-encoded as **CCITT Group 4**.

Only the image stream and its `Width`/`Height`/`Filter`/`DecodeParms` change.
The placement matrix is untouched, so the page looks the same size.

This is the configuration used for the 60 production files on 2026-11-30/12-01.
The pipeline reproduces those outputs **pixel for pixel**: 49 of 49 pages checked
on three production originals.

## Validation before activation (all must pass)

1. **Structural** (`pdf_optimizer.py compare`). The original and output object
   graphs are walked in parallel from `/Root` and `/Info`. Every dictionary,
   array, value and stream (raw bytes) must be identical, except the replaced
   images. Replaced images must decode to the intended bitmap. Page count and
   linearization must be unchanged, and the permanent `/ID` must be kept.
2. **Renderer** (`validate.mjs`, pdf.js 4.10.38). Checked per page:
   - geometry;
   - the full drawing-operation sequence;
   - every transform matrix;
   - annotations (subtype, rectangle, contents);
   - text.

   Every untouched image must be byte-identical. Every replaced scan must
   decode bit-for-bit to the intended bitmap.
3. **Storage**: upload under a fresh UUID key with `If-None-Match: *`, then
   read back and compare the SHA-256.

Any failure in 1 or 2 means the output is never uploaded. The row becomes
FAILED, with no retry, and the original keeps being served.

## Failure handling, races, idempotency

| Situation | Result |
|---|---|
| Not eligible (text, vector, colour, already 300 dpi, too small a saving) | `SKIPPED`, original served |
| Malformed, encrypted, over a limit | `SKIPPED` (reason recorded), original served |
| Validation failure | `FAILED`, no retry, original served |
| Network, crash, timeout, low disk | Retried with exponential backoff (60 s base, jitter), 3 attempts in total, then `FAILED` |
| Worker killed mid-job | BullMQ re-delivers the stalled job. The unactivated upload from the dead attempt (its key is recorded **before** upload) is deleted, then the job starts over |
| Enqueue lost (Redis down at upload time) | Row stays `PENDING`. The worker's reconciler re-enqueues it after 15 minutes |
| Duplicate request or job | One row per (target, source key). A live job with the same id makes `add` a no-op, and a finished row is a no-op |
| Teacher replaces or deletes the document meanwhile | Activation is `UPDATE … WHERE objectKey = <original> AND deletedAt IS NULL`. It changes 0 rows, the newer state wins, and the unused output is deleted |

Signed URLs: a ticket issued before activation signs the original key. The
original is never deleted, and the media Worker's liveness check uses the
attachment id, so that URL keeps working until it expires. Tickets issued after
activation sign the new key. Access control, entitlements, academic eligibility
and bucket privacy are unchanged: only `objectKey` and `sizeBytes` change.

## Rollback

```
npx ts-node -r tsconfig-paths/register scripts/pdf-optimization-rollback.ts --target <attachmentOrPartId> [--apply]
node dist/scripts/pdf-optimization-rollback.js --since 2026-12-05T00:00:00Z --apply
```

- **Required selection:** one of `--id`, `--target`, `--since` or `--all`.
- **Dry run by default:** without `--apply` the script only prints what it would do.
- **What it does:** each document goes back to `sourceKey` and `sourceSize`, but only if it still points at the optimized key. The row becomes `ROLLED_BACK`.
- **Nothing is deleted.**

To stop the feature, set `PDF_OPTIMIZATION_ENABLED` to anything but `true` and
restart the API and the worker. Documents already optimized stay optimized
until they are rolled back.

## Retention of originals (no automatic deletion)

The pipeline never deletes an uploaded original. The lifecycle afterwards:

| Later event | Original | Optimized copy |
|---|---|---|
| Nothing (document live) | Kept as the rollback copy | Served |
| Rolled back | Served again | Kept (unreferenced) |
| Attachment deleted (`DELETE /attachments/:id`) | **Kept** (unreferenced) | Deleted by the existing delete flow, which removes the key the row holds at deletion |
| Attachment re-uploaded / library document replaced | Kept (unreferenced) | Kept (unreferenced). The existing replace flows delete nothing |
| Library part deleted | Kept | Kept. `removePart` deletes no objects today |

Every original and every optimized copy is recorded in `document_optimizations`
(`sourceKey`/`sourceSize`, `optimizedKey`/`optimizedSize`), so each one stays
identifiable after the document moves on.

`scripts/pdf-optimization-retention-audit.ts` is read-only (SELECT and HEAD).
It classifies every recorded object as one of the following and sums its bytes:
- `original-rollback-copy`
- `original-live`
- `original-orphan-replaced`
- `original-orphan-deleted`
- `optimized-live`
- `optimized-orphan`

The 60 PDFs optimized by hand on 2026-11-30/12-01 predate this table. They are
recorded in the release folder's `manifest.jsonl`, not here.

**Future cleanup strategy.** None of this is implemented, and each step needs
owner approval:
1. **Candidates** are only `*-orphan-*` objects whose row finished more than a
   retention window ago. Suggested: 90 days, longer than any refund or dispute
   window and any reason to roll back.
2. **Re-verify** each candidate immediately before deleting it: no attachment or
   library part, live or soft-deleted, has that `objectKey`, and no other
   `document_optimizations` row lists it as a live key.
3. **Snapshot** first: export the candidate list (key, size, SHA-256 from the
   row). Optionally copy the objects to a cold "trash" prefix with a lifecycle
   rule rather than deleting them outright.
4. **Delete in small batches** with a dry run first, and record what was removed
   on the row (for example, a new `sourceDeletedAt` column).
5. **Never** delete `original-rollback-copy` objects while the optimized copy is
   live. They are the only way back.

## Resource impact (measured 2026-12-01)

The run used the built image as the `app` user, in a container limited to
**1 CPU and 512 MB RAM**. The input was a real production original: a 17-page
600 dpi A4 scan of 7.8 MB.

| Step | Time |
|---|---|
| Optimize (decode, downsample, encode, save) | 9–11 s |
| Structural compare | 1 s |
| pdf.js validation (heap capped at 256 MB for the test) | 4–6 s |
| Output | 1.65 MB, pixel-identical to the production re-encode |

- **CPU:** one core per job, about 1 s per page. A typical upload (10–40 pages) takes 10–40 s.
- **RAM:**
  - Python peak RSS is 142 MB.
  - The whole pipeline passed inside a 512 MB container.
  - Defaults leave headroom: a 1 GB Python address-space cap, a 512 MB validator heap cap, and a 768 MB validator RSS watchdog.
  - Only one page's image is decoded at a time in each process.
- **Contention with video encoding.** Measured on the production laptop in one container with the worker's limits: 8 CPUs, 4 GB, `TRANSCODE_THREADS=6`. The encode was the production mobile ladder (720p then 480p, libx264 veryfast) of a 2-minute 1080p source, while a 17-page heavy PDF was optimized and validated in a loop beside it.

  | Run | Encode alone | Encode with document jobs at lowest priority | Encode with document jobs at normal priority |
  |---|---|---|---|
  | Pair 1 | 74–92 s | 99 s | 136 s |
  | Pair 2 | 42.3 s | 39.8 s | — |
  | Pair 3 | 35.6 s | 39.0 s | — |

  - **Noise:** the laptop varies ±20% between identical solo runs.
  - **At lowest priority:** the effect on the encode is within that noise (−6% to +10% in the clean pairs).
  - **At normal priority:** the encode slowed by about 50–80%. That is why `ionice`/`nice` are not optional.
  - **Memory:** the container peaked at 653–711 MB with both running.
  - **Scratch disk:** 18 MB per document.
  - **In production the overlap is rarer still:** a document job never *starts* while a video job is active, so overlap happens only when an encode starts during a running document job, which is at most about a minute.
- **Disk:** source plus output plus one 1 MB bitmap per replaced page, in the job's scratch directory. On the laptop worker that directory is on the existing `C:\edu-transcode` bind mount.
- **Redis:**
  - Off: zero.
  - On: one consumer with the background profile (about 1 request/min idle) plus a few commands per job.
  - The reconciler runs one indexed database query every 30 minutes and uses Redis only when something is stale.
- **Image size:** 1.46 → 1.75 GB, about 290 MB more:
  - the pikepdf/Pillow venv, 71 MB;
  - Python itself, 27 MB;
  - `pdfjs-dist`, 37 MB;
  - its optional `@napi-rs/canvas` binary, 61 MB, which the validator does not use;
  - apt dependencies.
- **R2 storage:** an optimized copy is stored next to each original, adding about 25% of the original's size. Originals are retained for rollback.

## Deployment checklist (needs owner approval)

0. The worker image must be built from the same commit as the API. The laptop
   worker previously ran `db04fc8` plus a one-off "isolated retry" patch (labelled
   `87cb683ceb11`). That patch is not in `main`; its only job finished on
   2026-11-26. Building from `main` drops it, which is expected.
1. Deploy the migration `20261201120000_document_optimizations`. It is additive.
2. Build and deploy the image. The API on Render and the laptop worker use the same image.
3. Leave the feature OFF and confirm nothing changed.
4. On the worker: set `PDF_OPTIMIZATION_ENABLED=true`. If `WORKER_QUEUES` is set, add `document-optimization` to it. Then restart.
5. On the API: set `PDF_OPTIMIZATION_ENABLED=true` and redeploy.
6. Upload one known heavy PDF. Watch `document_optimizations` reach `OPTIMIZED` and open the document in the app.
