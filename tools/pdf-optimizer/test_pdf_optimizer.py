"""Tests for pdf_optimizer.py over generated, representative PDFs.

    python -I -m unittest test_pdf_optimizer      (from this directory)

Each sample is built with pikepdf + Pillow so the suite needs no fixtures:
600 dpi bilevel scans (CCITT and Flate), 300 dpi scans, text, vector,
colour and grayscale photos, a hand-drawn Ink annotation, mixed pages,
a long document, linearized output, malformed/encrypted/bomb inputs.
"""
import io
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import unittest

import pikepdf
from pikepdf import Array, Dictionary, Name
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(HERE, 'pdf_optimizer.py')
A4 = (595.32, 841.92)


def scan_bitmap(w, h, seed=1):
    """A page of 'handwriting': strokes, text-like blocks, an equation bar."""
    rnd = random.Random(seed)
    img = Image.new('1', (w, h), 1)
    d = ImageDraw.Draw(img)
    s = w / 2484
    for row in range(int(40 * 1)):
        y = int((120 + row * 80) * s)
        x = int(150 * s)
        while x < w - 200 * s:
            ww = int(rnd.randint(20, 120) * s)
            d.rectangle([x, y, x + ww, y + int(30 * s)], fill=0)
            x += ww + int(rnd.randint(15, 40) * s)
    for _ in range(60):
        pts = [(rnd.randint(0, w), rnd.randint(0, h)) for _ in range(4)]
        d.line(pts, fill=0, width=max(1, int(5 * s)))
    return img


def g4_stream(pdf, bw):
    buf = io.BytesIO()
    bw.save(buf, format='PDF', resolution=300)
    tmp = pikepdf.open(io.BytesIO(buf.getvalue()))
    (_, img), = tmp.pages[0].obj.Resources.XObject.items()
    return img.read_raw_bytes()


def image_xobject(pdf, img, encoding='ccitt'):
    w, h = img.size
    if img.mode == '1':
        if encoding == 'ccitt':
            s = pikepdf.Stream(pdf, g4_stream(pdf, img))
            s.Filter = Name.CCITTFaxDecode
            s.DecodeParms = Dictionary(K=-1, Columns=w, Rows=h, BlackIs1=True)
        else:  # Flate, 1 bit, 1 = white
            import zlib
            raw = img.tobytes()
            s = pikepdf.Stream(pdf, zlib.compress(raw))
            s.Filter = Name.FlateDecode
        s.BitsPerComponent = 1
        s.ColorSpace = Name.DeviceGray
    elif img.mode == 'L':
        import zlib
        s = pikepdf.Stream(pdf, zlib.compress(img.tobytes()))
        s.Filter, s.BitsPerComponent, s.ColorSpace = Name.FlateDecode, 8, Name.DeviceGray
    else:
        buf = io.BytesIO()
        img.convert('RGB').save(buf, format='JPEG', quality=80)
        s = pikepdf.Stream(pdf, buf.getvalue())
        s.Filter, s.BitsPerComponent, s.ColorSpace = Name.DCTDecode, 8, Name.DeviceRGB
    s.Type, s.Subtype, s.Width, s.Height = Name.XObject, Name.Image, w, h
    return pdf.make_indirect(s)


def add_page(pdf, xobjects=None, content=b'', annots=None, font=False):
    res = Dictionary()
    if xobjects:
        res.XObject = Dictionary({k: v for k, v in xobjects.items()})
    if font:
        res.Font = Dictionary(F1=Dictionary(Type=Name.Font, Subtype=Name.Type1, BaseFont=Name.Helvetica))
    page = pikepdf.Page(Dictionary(Type=Name.Page, MediaBox=Array([0, 0, *A4]), Resources=res,
                                   Contents=pdf.make_stream(content)))
    pdf.pages.append(page)
    p = pdf.pages[-1]
    if annots:
        p.obj.Annots = pdf.make_indirect(Array(annots(pdf, p)))
    return p


def full_page(name):
    return f'q {A4[0]} 0 0 {A4[1]} 0 0 cm /{name} Do Q\n'.encode()


TEXT = b'BT /F1 18 Tf 72 760 Td (Lecture 4: integrals and limits) Tj ET\n'
VECTOR = b'0 0 1 RG 3 w 72 72 m 500 700 l S 0.2 g 100 100 200 150 re f\n'


def ink_annot(pdf, page):
    ap = pdf.make_stream(b'1 0 0 RG 2 w 100 600 m 150 650 l 200 600 l S')
    ap.Type, ap.Subtype, ap.BBox = Name.XObject, Name.Form, Array([90, 590, 210, 660])
    popup = pdf.make_indirect(Dictionary(Type=Name.Annot, Subtype=Name.Popup, Rect=Array([300, 600, 450, 700]), Open=False))
    ink = pdf.make_indirect(Dictionary(Type=Name.Annot, Subtype=Name.Ink, Rect=Array([90, 590, 210, 660]),
                                       InkList=Array([Array([100, 600, 150, 650, 200, 600])]),
                                       C=Array([1, 0, 0]), AP=Dictionary(N=ap), Popup=popup,
                                       Contents=pikepdf.String('teacher note'), P=page.obj))
    popup.Parent = ink
    return [ink, popup]


class Samples:
    def __init__(self, root):
        self.root = root

    def path(self, name):
        return os.path.join(self.root, name)

    def build(self, name, pages, linearize=False, encrypt=False, objstm=False, meta=True):
        pdf = pikepdf.new()
        for spec in pages:
            spec(pdf)
        if meta:
            pdf.docinfo['/Title'] = name
            with pdf.open_metadata(set_pikepdf_as_editor=False) as m:
                m['dc:title'] = name
        kw = {}
        if encrypt:
            kw['encryption'] = pikepdf.Encryption(owner='o', user='u')
        if objstm:
            kw['object_stream_mode'] = pikepdf.ObjectStreamMode.generate
        pdf.save(self.path(name), linearize=linearize, **kw)
        return self.path(name)


def scan_page(w=4968, h=7016, seed=1, encoding='ccitt', extra=b'', font=False, more=None, annots=None):
    def build(pdf):
        x = image_xobject(pdf, scan_bitmap(w, h, seed), encoding)
        xo = {'/Scan': x, **(more(pdf) if more else {})}
        add_page(pdf, xo, full_page('Scan') + extra, annots=annots, font=font)
    return build


def run(*args):
    p = subprocess.run([sys.executable, '-I', TOOL, *args], capture_output=True, text=True, timeout=900)
    try:
        return p.returncode, json.loads(p.stdout.strip().splitlines()[-1])
    except Exception:
        raise AssertionError(f'exit {p.returncode}: {p.stdout[-500:]} {p.stderr[-1500:]}')


class OptimizerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp(prefix='pdfopt-test-')
        cls.s = Samples(cls.dir)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir, ignore_errors=True)

    def optimize(self, src):
        out, work = src + '.out.pdf', src + '.work'
        code, res = run('optimize', src, out, work)
        cmp = None
        if res.get('decision') == 'optimized':
            _, cmp = run('compare', src, out, work)
        return code, res, cmp, out

    def assertOptimized(self, src, pages):
        code, res, cmp, out = self.optimize(src)
        self.assertEqual(code, 0, res)
        self.assertEqual(res['decision'], 'optimized', res)
        self.assertTrue(cmp['ok'], cmp)
        with pikepdf.open(out) as doc:
            self.assertEqual(len(doc.pages), pages)
        self.assertLess(res['outBytes'], res['inBytes'])
        return res, cmp, out

    def assertSkipped(self, src, why):
        code, res, _, _ = self.optimize(src)
        self.assertEqual(code, 0, res)
        self.assertEqual(res['decision'], 'skip', res)
        self.assertIn(why, res['reason'])
        return res

    def assertRefused(self, src, why):
        code, res, _, _ = self.optimize(src)
        self.assertEqual(code, 3, res)
        self.assertEqual(res['decision'], 'refused')
        self.assertIn(why, res['reason'])

    # --- eligible -------------------------------------------------------------
    def test_heavy_600dpi_ccitt_scan(self):
        src = self.s.build('scan600.pdf', [scan_page(seed=i) for i in range(3)])
        res, cmp, out = self.assertOptimized(src, 3)
        self.assertEqual(cmp['replaced'], 3)
        self.assertEqual([r['to'] for r in res['replaced']], [[2484, 3508]] * 3)
        for r in res['replaced']:
            self.assertTrue(0.7 <= r['inkRatio'] <= 1.3)

    def test_heavy_600dpi_flate_bilevel_scan(self):
        src = self.s.build('scan600flate.pdf', [scan_page(encoding='flate')])
        res, cmp, _ = self.assertOptimized(src, 1)
        self.assertEqual(res['replaced'][0]['to'], [2484, 3508])

    def test_handwritten_ink_annotation_preserved(self):
        src = self.s.build('ink.pdf', [scan_page(annots=ink_annot), scan_page(seed=2)])
        _, cmp, out = self.assertOptimized(src, 2)
        self.assertGreaterEqual(cmp['annotations'], 2)
        doc = pikepdf.open(out)
        a = doc.pages[0].obj.Annots
        self.assertEqual([str(x.Subtype) for x in a], ['/Ink', '/Popup'])
        self.assertEqual(a[0].AP.N.read_bytes(), b'1 0 0 RG 2 w 100 600 m 150 650 l 200 600 l S')

    def test_mixed_page_text_vector_and_colour_photo_kept(self):
        photo = lambda pdf: {'/Photo': image_xobject(pdf, Image.new('RGB', (800, 600), (200, 40, 40)))}
        extra = TEXT + VECTOR + b'q 200 0 0 150 300 300 cm /Photo Do Q\n'
        src = self.s.build('mixed.pdf', [scan_page(extra=extra, font=True, more=photo)])
        res, cmp, out = self.assertOptimized(src, 1)
        self.assertEqual(cmp['replaced'], 1)  # only the scan; the photo is untouched (compared byte for byte)

    def test_linearized_object_streams_kept_linearized(self):
        src = self.s.build('linear.pdf', [scan_page(seed=i) for i in range(2)], linearize=True, objstm=True)
        res, cmp, out = self.assertOptimized(src, 2)
        with pikepdf.open(out) as doc:
            self.assertTrue(doc.is_linearized)

    def test_large_multipage(self):
        src = self.s.build('long.pdf', [scan_page(seed=i % 3) for i in range(40)])
        res, cmp, _ = self.assertOptimized(src, 40)
        self.assertEqual(cmp['replaced'], 40)

    # --- skipped --------------------------------------------------------------
    def test_already_300dpi(self):
        src = self.s.build('scan300.pdf', [scan_page(2484, 3508)])
        self.assertSkipped(src, 'no heavy bilevel scans')

    def test_text_pdf(self):
        src = self.s.build('text.pdf', [lambda pdf: add_page(pdf, None, TEXT, font=True)])
        self.assertSkipped(src, 'no heavy bilevel scans')

    def test_vector_pdf(self):
        src = self.s.build('vector.pdf', [lambda pdf: add_page(pdf, None, VECTOR)])
        self.assertSkipped(src, 'no heavy bilevel scans')

    def test_colour_scan_never_made_bilevel(self):
        page = lambda pdf: add_page(pdf, {'/Scan': image_xobject(pdf, Image.new('RGB', (4968, 7016), (250, 250, 240)))}, full_page('Scan'))
        res = self.assertSkipped(self.s.build('colour.pdf', [page]), 'no heavy bilevel scans')
        self.assertEqual(res['heavyPages'], [1])  # reported heavy, deliberately not touched

    def test_grayscale_scan_never_made_bilevel(self):
        page = lambda pdf: add_page(pdf, {'/Scan': image_xobject(pdf, Image.new('L', (4968, 7016), 230))}, full_page('Scan'))
        self.assertSkipped(self.s.build('gray.pdf', [page]), 'no heavy bilevel scans')

    def test_image_drawn_twice_not_touched(self):
        def page(pdf):
            x = image_xobject(pdf, scan_bitmap(4968, 7016))
            add_page(pdf, {'/Scan': x}, full_page('Scan') + full_page('Scan'))
        self.assertSkipped(self.s.build('twice.pdf', [page]), 'no heavy bilevel scans')

    def test_image_shared_between_pages_not_touched(self):
        def pages(pdf):
            x = image_xobject(pdf, scan_bitmap(4968, 7016))
            add_page(pdf, {'/Scan': x}, full_page('Scan'))
            add_page(pdf, {'/Scan': x}, full_page('Scan'))
        self.assertSkipped(self.s.build('shared.pdf', [pages]), 'no heavy bilevel scans')

    def test_pages_sharing_one_resources_dictionary_not_touched(self):
        # One indirect /Resources dict referenced by two pages: the image object
        # has a single reference but is drawn on both pages.
        def pages(pdf):
            x = image_xobject(pdf, scan_bitmap(4968, 7016))
            res = pdf.make_indirect(Dictionary(XObject=Dictionary({'/Scan': x})))
            for _ in range(2):
                pdf.pages.append(pikepdf.Page(Dictionary(Type=Name.Page, MediaBox=Array([0, 0, *A4]), Resources=res,
                                                         Contents=pdf.make_stream(full_page('Scan')))))
        res = self.assertSkipped(self.s.build('shared-res.pdf', [pages]), 'no heavy bilevel scans')
        self.assertTrue(any('drawn 2 times' in r for r in res['imageReasons']), res)

    def test_unsupported_image_keys_not_touched(self):
        def page(pdf):
            x = image_xobject(pdf, scan_bitmap(4968, 7016))
            x.Decode = Array([1, 0])
            add_page(pdf, {'/Scan': x}, full_page('Scan'))
        self.assertSkipped(self.s.build('decode.pdf', [page]), 'no heavy bilevel scans')

    # --- refused --------------------------------------------------------------
    def test_malformed(self):
        good = self.s.build('trunc-src.pdf', [scan_page()])
        with open(good, 'rb') as fh:
            data = fh.read()
        bad = self.s.path('truncated.pdf')
        with open(bad, 'wb') as fh:
            fh.write(data[: len(data) // 3])
        self.assertRefused(bad, 'malformed')

    def test_not_a_pdf(self):
        p = self.s.path('junk.pdf')
        open(p, 'wb').write(b'PK\x03\x04 this is a zip' * 100)
        self.assertRefused(p, 'not a PDF')

    def test_encrypted(self):
        self.assertRefused(self.s.build('enc.pdf', [scan_page(2484, 3508)], encrypt=True), 'encrypted')

    def test_decompression_bomb_image(self):
        import zlib
        def page(pdf):
            w = h = 40000  # 1.6 Gpx, a few hundred KB compressed
            s = pikepdf.Stream(pdf, zlib.compress(b'\xff' * (w // 8) * 2000))
            s.Type, s.Subtype, s.Width, s.Height = Name.XObject, Name.Image, w, h
            s.BitsPerComponent, s.ColorSpace, s.Filter = 1, Name.DeviceGray, Name.FlateDecode
            add_page(pdf, {'/Scan': pdf.make_indirect(s)}, full_page('Scan'))
        self.assertRefused(self.s.build('bomb.pdf', [page]), 'pixel limit')

    def test_page_limit(self):
        env = dict(os.environ, PDF_OPT_MAX_PAGES='5')
        src = self.s.build('many.pdf', [lambda pdf: add_page(pdf, None, TEXT, font=True)] * 6)
        p = subprocess.run([sys.executable, TOOL, 'analyze', src], capture_output=True, text=True, env=env)
        self.assertEqual(p.returncode, 3)
        self.assertIn('pages', json.loads(p.stdout)['reason'])

    def test_compare_detects_tampering(self):
        src = self.s.build('tamper.pdf', [scan_page(annots=ink_annot)])
        out, work = src + '.out.pdf', src + '.work'
        code, res = run('optimize', src, out, work)
        self.assertEqual(res['decision'], 'optimized')
        t = pikepdf.open(out)
        t.pages[0].obj.Annots[0].Contents = pikepdf.String('changed')
        t.save(out + '.t.pdf')
        code, cmp = run('compare', src, out + '.t.pdf', work)
        self.assertFalse(cmp['ok'])


def write_samples(root):
    """Fixtures for the backend's runner test: `python test_pdf_optimizer.py samples <dir>`."""
    os.makedirs(root, exist_ok=True)
    s = Samples(root)
    s.build('scan600-ink.pdf', [scan_page(annots=ink_annot), scan_page(seed=2)])
    s.build('text.pdf', [lambda pdf: add_page(pdf, None, TEXT + VECTOR, font=True)])
    s.build('colour.pdf', [lambda pdf: add_page(pdf, {'/Scan': image_xobject(pdf, Image.new('RGB', (4968, 7016), (250, 250, 240)))}, full_page('Scan'))])
    good = s.build('trunc-src.pdf', [scan_page()])
    with open(good, 'rb') as fh:
        data = fh.read()
    with open(s.path('truncated.pdf'), 'wb') as fh:
        fh.write(data[: len(data) // 3])
    os.remove(good)


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == 'samples':
        write_samples(sys.argv[2])
    else:
        unittest.main()
