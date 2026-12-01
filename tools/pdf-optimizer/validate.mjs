// Independent check of an optimized PDF with pdf.js — the renderer students' readers use.
//
//   node validate.mjs <orig.pdf> <new.pdf> <workdir>     (workdir holds replaced.json + exp_*.pbm)
//
// Prints one JSON line; exit 0 only when every check passes. pdf.js is a
// different decoder from the one that wrote the file (Pillow/libtiff), so a
// scan that decodes to the intended bitmap here decodes correctly in the app.
//
// Checks per page: geometry (view box, rotation, user unit), the full drawing
// operation sequence and every transform matrix, annotations (count, subtype,
// rectangle), text; replaced scans decode bit-for-bit to the intended 300 dpi
// bitmap; every other image is byte-identical. Plus document info, outline,
// page count, and "smaller than the original".
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

// Memory guard. The V8 heap cap (--max-old-space-size) does not cover the file
// buffers or pdf.js's decoded images, so total RSS is watched as well: over
// the limit the validator stops with exit 3 and the document is left as
// uploaded (never published unvalidated).
const MAX_RSS = Number(process.env.PDF_OPT_VALIDATOR_MAX_RSS_MB || 768) * 1024 * 1024;
setInterval(() => {
  if (process.memoryUsage().rss > MAX_RSS) {
    console.log(JSON.stringify({ ok: false, problems: [`validator memory over ${MAX_RSS / 1048576} MB`], memoryLimit: true }));
    process.exit(3);
  }
}, 100).unref();

const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
const [origPath, newPath, workdir] = process.argv.slice(2);
const replaced = JSON.parse(fs.readFileSync(path.join(workdir, 'replaced.json'), 'utf8'));
const problems = [];
const open = (p) => pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(p)), verbosity: 0, isEvalSupported: false, disableFontFace: true, useSystemFonts: false }).promise;
const [A, B] = await Promise.all([open(origPath), open(newPath)]);
if (A.numPages !== B.numPages) problems.push(`pages ${A.numPages} -> ${B.numPages}`);
const [ma, mb] = await Promise.all([A.getMetadata(), B.getMetadata()]);
if (JSON.stringify(ma.info) !== JSON.stringify(mb.info)) problems.push('document info changed');
if (JSON.stringify(await A.getOutline()) !== JSON.stringify(await B.getOutline())) problems.push('outline changed');

const pbmBits = (p) => { const b = fs.readFileSync(p); let nl = 0, i = 0; while (nl < 2) { if (b[i] === 35) { while (b[i] !== 10) i++; } if (b[i] === 10) nl++; i++; } return b.subarray(i); };
const hash = (x) => createHash('sha256').update(Buffer.from(x.buffer ?? x, x.byteOffset ?? 0, x.byteLength ?? x.length)).digest('hex');
const getObj = (page, id) => new Promise((resolve) => page.objs.get(id, resolve));
const isImage = (f) => f === pdfjs.OPS.paintImageXObject || f === pdfjs.OPS.paintImageXObjectRepeat;
let checkedScans = 0;

for (let n = 1; n <= Math.min(A.numPages, B.numPages) && problems.length === 0; n++) {
  const [pa, pb] = await Promise.all([A.getPage(n), B.getPage(n)]);
  if (JSON.stringify(pa.view) !== JSON.stringify(pb.view) || pa.rotate !== pb.rotate || pa.userUnit !== pb.userUnit) problems.push(`page ${n} geometry`);
  const [oa, ob] = await Promise.all([pa.getOperatorList(), pb.getOperatorList()]);
  if (oa.fnArray.join() !== ob.fnArray.join()) problems.push(`page ${n} drawing operations differ`);
  const mats = (o) => o.fnArray.map((f, i) => (f === pdfjs.OPS.transform ? o.argsArray[i].join(',') : null)).filter(Boolean).join('|');
  if (mats(oa) !== mats(ob)) problems.push(`page ${n} transforms differ`);
  const [aa, ab] = await Promise.all([pa.getAnnotations(), pb.getAnnotations()]);
  const ann = (l) => JSON.stringify(l.map((x) => [x.subtype, x.rect, x.contentsObj?.str ?? null]));
  if (ann(aa) !== ann(ab)) problems.push(`page ${n} annotations differ`);
  const [ta, tb] = await Promise.all([pa.getTextContent(), pb.getTextContent()]);
  if (ta.items.map((x) => x.str).join('\u0001') !== tb.items.map((x) => x.str).join('\u0001')) problems.push(`page ${n} text differs`);
  const expected = replaced.filter((r) => r.page === n);
  let k = 0;
  for (let i = 0; i < oa.fnArray.length && problems.length === 0; i++) {
    if (!isImage(oa.fnArray[i])) continue;
    const [ia, ib] = await Promise.all([getObj(pa, oa.argsArray[i][0]), getObj(pb, ob.argsArray[i][0])]);
    if (ia.width === ib.width && ia.height === ib.height) {
      if (ia.kind !== ib.kind || hash(ia.data) !== hash(ib.data)) problems.push(`page ${n} an image that should be untouched changed`);
      continue;
    }
    const r = expected[k++];
    if (!r || r.from[0] !== ia.width || r.from[1] !== ia.height || r.to[0] !== ib.width || r.to[1] !== ib.height || ib.kind !== 1) {
      problems.push(`page ${n} unexpected image change ${ia.width}x${ia.height} -> ${ib.width}x${ib.height}`);
      break;
    }
    const exp = pbmBits(path.join(workdir, r.exp));
    const got = Buffer.from(ib.data.buffer, ib.data.byteOffset, ib.data.byteLength);
    const gotBlack = Buffer.alloc(got.length);
    for (let j = 0; j < got.length; j++) gotBlack[j] = ~got[j] & 0xff; // pdf.js 1 = white, PBM 1 = black
    if (!gotBlack.equals(exp)) problems.push(`page ${n} scan does not decode to the intended bitmap`);
    checkedScans++;
  }
  if (problems.length === 0 && k !== expected.length) problems.push(`page ${n}: ${expected.length - k} replaced scans not drawn`);
  pa.cleanup(); pb.cleanup();
}
await A.destroy(); await B.destroy();
const origSize = fs.statSync(origPath).size, newSize = fs.statSync(newPath).size;
if (newSize >= origSize) problems.push('not smaller');
if (problems.length === 0 && checkedScans !== replaced.length) problems.push(`${checkedScans} of ${replaced.length} replaced scans checked`);
console.log(JSON.stringify({ ok: problems.length === 0, problems, pages: A.numPages, checkedScans, origSize, newSize }));
process.exit(problems.length ? 1 : 0);
