"""Detect and optimize heavy bilevel page scans in an uploaded PDF.

    python -I pdf_optimizer.py analyze  <in.pdf>                       -> JSON on stdout
    python -I pdf_optimizer.py optimize <in.pdf> <out.pdf> <workdir>   -> JSON on stdout
    python -I pdf_optimizer.py compare  <in.pdf> <out.pdf> <workdir>   -> JSON on stdout

Exit codes: 0 = ok (see "decision"), 3 = input refused (malformed, encrypted,
over a limit), 1 = internal error. Nothing here touches storage or the
database; the caller owns activation.

What is optimized (the configuration verified on the production library):
  a 1-bit DeviceGray image, drawn exactly once on exactly one page, at an
  effective resolution of 450 dpi or more, is re-encoded at 300 dpi as
  CCITT Group 4 (Lanczos downsample, threshold 128, no dithering).
Everything else in the file (text, vector drawing, annotations, forms,
colour and grayscale images, metadata, outlines, page boxes, rotation,
linearization) is carried over unchanged and `compare` proves it.
Colour and grayscale images are never converted to bilevel.
"""
import io
import json
import math
import os
import sys

LIMITS = {
    'max_bytes': int(os.environ.get('PDF_OPT_MAX_BYTES', 300 * 1024 * 1024)),
    'max_pages': int(os.environ.get('PDF_OPT_MAX_PAGES', 1500)),
    'max_image_pixels': int(os.environ.get('PDF_OPT_MAX_IMAGE_PIXELS', 200_000_000)),  # one image (1-bit) ~ 25 MB packed
    'max_objects': int(os.environ.get('PDF_OPT_MAX_OBJECTS', 500_000)),
    'max_address_space': int(os.environ.get('PDF_OPT_MAX_RSS_BYTES', 1536 * 1024 * 1024)),
}
HEAVY_DPI = 450            # below this a bilevel scan is left alone
TARGET_DPI = 300
HEAVY_PAGE_BYTES = 64 * 1024 * 1024   # RGBA bytes a viewer allocates for the page's images
MIN_SAVING = 0.15          # skip when the file would shrink by less than this
ALLOWED_IMAGE_KEYS = {'/Type', '/Subtype', '/Width', '/Height', '/ColorSpace', '/BitsPerComponent',
                      '/Filter', '/DecodeParms', '/Length', '/Name', '/Interpolate', '/Decode'}
SUPPORTED_FILTERS = {'/CCITTFaxDecode', '/FlateDecode'}


class Refused(Exception):
    pass


def _limit_memory():
    try:
        import resource  # POSIX only
        cap = LIMITS['max_address_space']
        resource.setrlimit(resource.RLIMIT_AS, (cap, cap))
    except Exception:
        pass


def _open(path):
    import pikepdf
    size = os.path.getsize(path)
    if size > LIMITS['max_bytes']:
        raise Refused(f'file is {size} bytes, over the {LIMITS["max_bytes"]} limit')
    with open(path, 'rb') as fh:
        if fh.read(1024).find(b'%PDF-') < 0:
            raise Refused('not a PDF (no %PDF- header)')
    try:
        # No silent repair: a file qpdf has to reconstruct is not rewritten.
        pdf = pikepdf.open(path, attempt_recovery=False)
    except pikepdf.PasswordError:
        raise Refused('encrypted')
    except Exception as exc:  # pikepdf.PdfError and friends
        raise Refused(f'malformed: {str(exc)[:200]}')
    if pdf.is_encrypted:
        raise Refused('encrypted')
    if len(pdf.pages) > LIMITS['max_pages']:
        raise Refused(f'{len(pdf.pages)} pages, over the {LIMITS["max_pages"]} limit')
    if len(pdf.objects) > LIMITS['max_objects']:
        raise Refused(f'{len(pdf.objects)} objects, over the limit')
    return pdf


def _name(v):
    return str(v) if v is not None else None


def _colorspace(cs):
    import pikepdf
    if cs is None:
        return None
    if isinstance(cs, pikepdf.Name):
        return str(cs)
    if isinstance(cs, pikepdf.Array) and len(cs) and isinstance(cs[0], pikepdf.Name):
        return str(cs[0])  # /ICCBased, /Indexed, /Separation ... never treated as DeviceGray
    return 'complex'


def _filters(x):
    import pikepdf
    f = x.get('/Filter')
    if f is None:
        return []
    return [str(i) for i in f] if isinstance(f, pikepdf.Array) else [str(f)]


def _mul(m, n):
    a, b, c, d, e, f = m
    a2, b2, c2, d2, e2, f2 = n
    return (a * a2 + b * c2, a * b2 + b * d2, c * a2 + d * c2, c * b2 + d * d2, e * a2 + f * c2 + e2, e * b2 + f * d2 + f2)


def _draws(page):
    """Every `Do` on the page with the CTM in force: [(name, ctm)]. Forms are reported, not entered."""
    import pikepdf
    out, stack, ctm = [], [], (1, 0, 0, 1, 0, 0)
    for operands, op in pikepdf.parse_content_stream(page):
        o = str(op)
        if o == 'q':
            stack.append(ctm)
        elif o == 'Q':
            ctm = stack.pop() if stack else ctm
        elif o == 'cm' and len(operands) == 6:
            ctm = _mul(tuple(float(v) for v in operands), ctm)
        elif o == 'Do' and operands:
            out.append((str(operands[0]), ctm))
    return out


def _image_info(x, ctm):
    w, h = int(x.get('/Width', 0)), int(x.get('/Height', 0))
    a, b, c, d = ctm[:4]
    placed_w, placed_h = math.hypot(a, b), math.hypot(c, d)  # points
    dpi_x = w * 72 / placed_w if placed_w > 0 else 0
    dpi_y = h * 72 / placed_h if placed_h > 0 else 0
    return {
        'w': w, 'h': h, 'bpc': int(x.get('/BitsPerComponent', 0) or 0),
        'colorspace': _colorspace(x.get('/ColorSpace')),
        'imageMask': bool(x.get('/ImageMask', False)), 'filters': _filters(x),
        'dpi': round(min(dpi_x, dpi_y), 1), 'decodedRgbaBytes': w * h * 4,
    }


def _ineligible_reason(x, info, uses):
    import pikepdf
    if info['imageMask']:
        return 'image mask'
    if info['bpc'] != 1:
        return f'{info["bpc"]}-bit (colour/grayscale is never made bilevel)'
    if info['colorspace'] != '/DeviceGray':
        return f'colour space {info["colorspace"]}'
    if info['dpi'] < HEAVY_DPI:
        return f'{info["dpi"]} dpi is already light'
    if info['w'] * info['h'] > LIMITS['max_image_pixels']:
        raise Refused(f'image {info["w"]}x{info["h"]} over the pixel limit')
    unknown = set(x.keys()) - ALLOWED_IMAGE_KEYS
    if unknown:
        return f'unsupported image keys {sorted(unknown)}'
    if len(info['filters']) > 1 or (info['filters'] and info['filters'][0] not in SUPPORTED_FILTERS):
        return f'filter {info["filters"]}'
    dec = x.get('/Decode')
    if dec is not None and [float(v) for v in dec] != [0.0, 1.0]:
        return 'non-default /Decode'
    if uses != 1:
        return f'image drawn {uses} times'
    if not x.is_indirect:
        return 'inline image'
    return None


def analyze(pdf):
    """Per-page facts plus the list of images that may be optimized."""
    import pikepdf
    refs = {}  # objgen -> number of places an image object is referenced from

    def count(obj, depth=0):
        if depth > 64:
            raise Refused('object nesting too deep')
        vals = list(obj.values()) if isinstance(obj, (pikepdf.Dictionary, pikepdf.Stream)) else list(obj) if isinstance(obj, pikepdf.Array) else []
        for v in vals:
            if isinstance(v, pikepdf.Object) and v.is_indirect:
                if isinstance(v, pikepdf.Stream) and v.get('/Subtype') == pikepdf.Name.Image:
                    refs[v.objgen] = refs.get(v.objgen, 0) + 1
            elif isinstance(v, (pikepdf.Dictionary, pikepdf.Array)):
                count(v, depth + 1)

    for obj in pdf.objects:
        if isinstance(obj, (pikepdf.Dictionary, pikepdf.Stream, pikepdf.Array)):
            count(obj)
    count(pdf.trailer)

    # Pass 1: every draw on every page, so an image drawn on several pages
    # (e.g. pages sharing one /Resources dictionary) is counted across the
    # whole document, not per page.
    page_draws, drawn = [], {}
    for n, page in enumerate(pdf.pages, start=1):
        res = page.obj.get('/Resources') or pikepdf.Dictionary()
        xo = res.get('/XObject') or pikepdf.Dictionary()
        try:
            draws = _draws(page)
        except Exception as exc:
            raise Refused(f'page {n}: content stream unreadable ({str(exc)[:120]})')
        page_draws.append((n, xo, draws))
        for name, _ in draws:
            x = xo.get(name)
            if isinstance(x, pikepdf.Stream) and x.is_indirect:
                drawn[x.objgen] = drawn.get(x.objgen, 0) + 1

    pages, candidates = [], []
    for n, xo, draws in page_draws:
        per = {'page': n, 'images': [], 'forms': 0, 'heavyBytes': 0}
        for name, ctm in draws:
            x = xo.get(name)
            if x is None:
                continue
            if x.get('/Subtype') == pikepdf.Name.Form:
                per['forms'] += 1
                continue
            if x.get('/Subtype') != pikepdf.Name.Image:
                continue
            info = _image_info(x, ctm)
            per['heavyBytes'] += info['decodedRgbaBytes']
            uses = drawn.get(x.objgen, 0) if x.is_indirect and refs.get(x.objgen, 0) == 1 else 99
            reason = _ineligible_reason(x, info, uses)
            info['name'] = name
            info['eligible'] = reason is None
            if reason:
                info['reason'] = reason
            else:
                candidates.append({'page': n, 'name': name, 'objgen': list(x.objgen), **info})
            per['images'].append(info)
        pages.append(per)
    heavy_pages = [p['page'] for p in pages if p['heavyBytes'] > HEAVY_PAGE_BYTES]
    # The same object may not be selected twice (drawn on two pages).
    seen, unique = set(), []
    for c in candidates:
        if tuple(c['objgen']) in seen:
            continue
        seen.add(tuple(c['objgen']))
        unique.append(c)
    return {
        'pages': len(pdf.pages), 'linearized': bool(pdf.is_linearized), 'version': pdf.pdf_version,
        'heavyPages': heavy_pages, 'maxPageDecodedBytes': max((p['heavyBytes'] for p in pages), default=0),
        'candidates': unique, 'pageFacts': pages,
    }


def _target_size(c):
    ratio = c['dpi'] / TARGET_DPI
    k = round(ratio)
    if k >= 2 and abs(ratio - k) <= 0.1 * k:   # 600 -> 300 etc: exact integer factor (verified path)
        return math.ceil(c['w'] / k), math.ceil(c['h'] / k)
    return max(1, round(c['w'] / ratio)), max(1, round(c['h'] / ratio))


def _encode_g4(bw):
    """CCITT G4 bytes for a mode-1 image, via Pillow's encoder (BlackIs1 true)."""
    import pikepdf
    from PIL import Image
    buf = io.BytesIO()
    bw.save(buf, format='PDF', resolution=TARGET_DPI)
    tmp = pikepdf.open(io.BytesIO(buf.getvalue()))
    (_, img), = tmp.pages[0].obj.Resources.XObject.items()
    f = img.Filter[0] if isinstance(img.Filter, pikepdf.Array) else img.Filter
    p = img.DecodeParms[0] if isinstance(img.DecodeParms, pikepdf.Array) else img.DecodeParms
    if f != pikepdf.Name.CCITTFaxDecode or int(p.K) != -1 or not bool(p.get('/BlackIs1', False)) \
            or int(p.Columns) != bw.size[0] or int(p.Rows) != bw.size[1]:
        raise RuntimeError('encoder did not produce CCITT G4 BlackIs1')
    return img.read_raw_bytes()


def _ink(img):
    """Number of black pixels in a mode-1 image."""
    return img.histogram()[0]


def optimize(src, out, workdir):
    import pikepdf
    from PIL import Image
    Image.MAX_IMAGE_PIXELS = LIMITS['max_image_pixels']
    pdf = _open(src)
    facts = analyze(pdf)
    base = {k: facts[k] for k in ('pages', 'linearized', 'version', 'heavyPages', 'maxPageDecodedBytes')}
    if not facts['candidates']:
        why = sorted({i.get('reason') for p in facts['pageFacts'] for i in p['images'] if i.get('reason')})
        return {'decision': 'skip', 'reason': 'no heavy bilevel scans', 'imageReasons': why[:10], **base}
    os.makedirs(workdir, exist_ok=True)
    replaced = []
    by_og = {tuple(o.objgen): o for o in pdf.objects if isinstance(o, pikepdf.Stream)}
    for c in facts['candidates']:
        x = by_og[tuple(c['objgen'])]
        src_img = pikepdf.PdfImage(x).as_pil_image()
        if src_img.mode != '1' or src_img.size != (c['w'], c['h']):
            return {'decision': 'skip', 'reason': f'page {c["page"]}: decoded as {src_img.mode} {src_img.size}', **base}
        nw, nh = _target_size(c)
        bw = src_img.convert('L').resize((nw, nh), Image.LANCZOS).point(lambda v: 255 if v >= 128 else 0).convert('1', dither=Image.NONE)
        tag = f'{c["objgen"][0]}_{c["objgen"][1]}'
        bw.save(os.path.join(workdir, f'exp_{tag}.pbm'))
        ink_ratio = (_ink(bw) * (c['w'] * c['h']) / (nw * nh)) / max(_ink(src_img), 1)
        data = _encode_g4(bw)
        name, interp = x.get('/Name'), x.get('/Interpolate')
        x.write(data, filter=pikepdf.Name.CCITTFaxDecode,
                decode_parms=pikepdf.Dictionary(K=-1, Columns=nw, Rows=nh, BlackIs1=True))
        for k in list(x.keys()):
            if k not in ('/Type', '/Subtype', '/Width', '/Height', '/ColorSpace', '/BitsPerComponent', '/Filter', '/DecodeParms', '/Length', '/Name', '/Interpolate'):
                del x[k]  # only an identity /Decode can be here (checked in analyze)
        x.Width, x.Height = nw, nh
        x.Type, x.Subtype = pikepdf.Name.XObject, pikepdf.Name.Image
        x.ColorSpace, x.BitsPerComponent = pikepdf.Name.DeviceGray, 1
        if name is not None:
            x.Name = name
        if interp is not None:
            x.Interpolate = interp
        replaced.append({'page': c['page'], 'name': c['name'], 'objgen': c['objgen'], 'from': [c['w'], c['h']], 'to': [nw, nh],
                         'dpi': c['dpi'], 'inkRatio': round(ink_ratio, 4), 'exp': f'exp_{tag}.pbm'})
        src_img.close()
    pdf.save(out, linearize=bool(pdf.is_linearized), object_stream_mode=pikepdf.ObjectStreamMode.preserve,
             compress_streams=False, stream_decode_level=pikepdf.StreamDecodeLevel.none, recompress_flate=False,
             min_version=pdf.pdf_version, fix_metadata_version=False)
    in_size, out_size = os.path.getsize(src), os.path.getsize(out)
    report = {**base, 'replaced': replaced, 'inBytes': in_size, 'outBytes': out_size}
    with open(os.path.join(workdir, 'replaced.json'), 'w') as fh:
        json.dump(replaced, fh)
    if out_size > in_size * (1 - MIN_SAVING):
        return {'decision': 'skip', 'reason': f'saving {1 - out_size / in_size:.0%} below {MIN_SAVING:.0%}', **report}
    bad = [r for r in replaced if not 0.7 <= r['inkRatio'] <= 1.3]
    if bad:
        return {'decision': 'skip', 'reason': f'ink ratio out of range on page {bad[0]["page"]}', **report}
    return {'decision': 'optimized', **report}


def compare(src, out, workdir):
    sys.setrecursionlimit(20000)
    """Everything but the replaced images must be identical (object graph walk)."""
    import pikepdf
    from PIL import Image, ImageChops
    Image.MAX_IMAGE_PIXELS = LIMITS['max_image_pixels']
    replaced = {tuple(r['objgen']): r for r in json.load(open(os.path.join(workdir, 'replaced.json')))}
    a, b = _open(src), pikepdf.open(out, attempt_recovery=False)
    problems, seen = [], {}
    stats = {'objects': 0, 'streams': 0, 'replaced': 0, 'annotations': 0}
    image_keys = {'/Width', '/Height', '/DecodeParms', '/Filter', '/Length', '/Decode'}

    def cmp(x, y, path, depth=0):
        if len(problems) > 20:
            return
        if depth > 2000:  # e.g. an extremely long outline chain: fail closed, never pass unverified
            problems.append(f'{path[:80]}: structure too deep to verify')
            return
        if isinstance(x, pikepdf.Object) and x.is_indirect:
            if not (isinstance(y, pikepdf.Object) and y.is_indirect):
                problems.append(f'{path}: indirect vs direct')
                return
            if x.objgen in seen:
                if seen[x.objgen] != y.objgen:
                    problems.append(f'{path}: object graph differs')
                return
            seen[x.objgen] = y.objgen
            stats['objects'] += 1
        if type(x) is not type(y):
            problems.append(f'{path}: type {type(x).__name__} vs {type(y).__name__}')
            return
        if isinstance(x, pikepdf.Stream):
            stats['streams'] += 1
            r = replaced.get(x.objgen) if x.is_indirect else None
            if r is not None:
                stats['replaced'] += 1
                if [int(y.Width), int(y.Height)] != r['to']:
                    problems.append(f'{path}: replaced image is not {r["to"]}')
                if set(x.keys()) - image_keys != set(y.keys()) - image_keys:
                    problems.append(f'{path}: image keys changed')
                for k in set(x.keys()) - image_keys:
                    cmp(x[k], y[k], f'{path}{k}', depth + 1)
                got = pikepdf.PdfImage(y).as_pil_image().convert('1')
                exp = Image.open(os.path.join(workdir, r['exp'])).convert('1')
                if got.size != exp.size or ImageChops.difference(got, exp).getbbox() is not None:
                    problems.append(f'{path}: decoded pixels differ from the intended bitmap')
                return
            if set(x.keys()) - {'/Length'} != set(y.keys()) - {'/Length'}:
                problems.append(f'{path}: stream keys changed')
                return
            for k in x.keys():
                if k != '/Length':
                    cmp(x[k], y[k], f'{path}{k}', depth + 1)
            if x.read_raw_bytes() != y.read_raw_bytes():
                problems.append(f'{path}: stream bytes differ')
            return
        if isinstance(x, pikepdf.Dictionary):
            if x.get('/Type') == pikepdf.Name.Annot or ('/Subtype' in x and '/Rect' in x):
                stats['annotations'] += 1
            if set(x.keys()) != set(y.keys()):
                problems.append(f'{path}: keys changed')
                return
            for k in x.keys():
                cmp(x[k], y[k], f'{path}{k}', depth + 1)
            return
        if isinstance(x, pikepdf.Array):
            if len(x) != len(y):
                problems.append(f'{path}: array length')
                return
            for i in range(len(x)):
                cmp(x[i], y[i], f'{path}[{i}]', depth + 1)
            return
        if repr(x) != repr(y):
            problems.append(f'{path}: value changed')

    cmp(a.Root, b.Root, 'Root')
    if '/Info' in a.trailer or '/Info' in b.trailer:
        cmp(a.trailer.get('/Info'), b.trailer.get('/Info'), 'Info')
    ida, idb = a.trailer.get('/ID'), b.trailer.get('/ID')
    # qpdf always writes an /ID; an original without one gains one (harmless).
    # An existing permanent identifier (first element) must be kept.
    if ida is not None and (idb is None or bytes(ida[0]) != bytes(idb[0])):
        problems.append('trailer /ID[0] changed')
    if bool(a.is_linearized) != bool(b.is_linearized):
        problems.append('linearization changed')
    if len(a.pages) != len(b.pages):
        problems.append('page count changed')
    if stats['replaced'] != len(replaced):
        problems.append(f'{stats["replaced"]} of {len(replaced)} replaced images reached from the page tree')
    return {'ok': not problems, 'problems': problems, **stats}


def main(argv):
    _limit_memory()
    cmd = argv[1] if len(argv) > 1 else ''
    try:
        if cmd == 'analyze' and len(argv) == 3:
            pdf = _open(argv[2])
            res = analyze(pdf)
            res['decision'] = 'candidate' if res['candidates'] else 'skip'
        elif cmd == 'optimize' and len(argv) == 5:
            res = optimize(argv[2], argv[3], argv[4])
        elif cmd == 'compare' and len(argv) == 5:
            res = compare(argv[2], argv[3], argv[4])
        else:
            print(__doc__, file=sys.stderr)
            return 64
    except Refused as exc:
        print(json.dumps({'decision': 'refused', 'reason': str(exc)}))
        return 3
    except MemoryError:
        print(json.dumps({'decision': 'refused', 'reason': 'memory limit exceeded'}))
        return 3
    res.pop('pageFacts', None) if cmd != 'analyze' else None
    print(json.dumps(res))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
