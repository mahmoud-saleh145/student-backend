const representation = /<Representation\b[^>]*>[\s\S]*?<\/Representation>/g;
const baseUrl = /<BaseURL>([^<]+)<\/BaseURL>/g;

/** Rewrites a private Shaka Packager static SegmentBase template. */
export async function rewriteRedgeManifest(
  template: string,
  heights: readonly number[],
  maxHeight: number | null,
  sign: (name: string) => Promise<string>,
): Promise<string> {
  if (template.length > 256 * 1024 || !/<MPD\b[^>]*\btype="static"/.test(template) ||
      /<!DOCTYPE|<!ENTITY|<\?(?!xml\s)|<\s*(?:Location|PatchLocation|SegmentTemplate|SegmentList|UTCTiming)\b|\b(?:href|sourceURL|xml:base)\s*=/i.test(template) ||
      !heights.length || new Set(heights).size !== heights.length || heights.some((height) => height !== 480 && height !== 720)) {
    throw new Error('Invalid Redge manifest template');
  }
  const media = new Map<string, number>([['audio.mp4', 0], ...heights.map((height): [string, number] => [`video-${height}.mp4`, height])]);
  const reps = Array.from(template.matchAll(representation));
  const seen = new Set<string>();
  const selected = reps.map(([xml]) => {
    const refs = Array.from(xml.matchAll(baseUrl));
    const name = refs[0]?.[1];
    if (refs.length !== 1 || !media.has(name) || seen.has(name) || !/<SegmentBase\b/.test(xml)) {
      throw new Error('Unexpected Redge media reference');
    }
    seen.add(name);
    return { xml, name, keep: maxHeight === null || media.get(name)! <= maxHeight };
  });
  if (seen.size !== media.size || (template.match(/<BaseURL\b/gi)?.length ?? 0) !== media.size ||
      !selected.some(({ name, keep }) => keep && name !== 'audio.mp4')) {
    throw new Error('Unexpected Redge manifest ladder');
  }
  const parts = await Promise.all(selected.map(async ({ xml, name, keep }) => {
    if (!keep) return '';
    const url = await sign(name);
    const escaped = url.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]!);
    return xml.replace(baseUrl, () => `<BaseURL>${escaped}</BaseURL>`);
  }));
  let index = 0;
  return template.replace(representation, () => parts[index++])
    .replace(/<AdaptationSet\b[^>]*>(?:(?!<Representation\b|<\/AdaptationSet>)[\s\S])*<\/AdaptationSet>/g, '');
}
