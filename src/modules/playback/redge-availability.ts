import type { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';

export function redgePlaybackRollout(config: ConfigService, videoId: string, userAgent?: string | null) {
  const compatible = /Windows NT 10\.0/.test(userAgent ?? '') && /(?:Chrome|Edg)\/\d+/.test(userAgent ?? '');
  if (!compatible || config.get<string>('REDGE_WIDEVINE_ENABLED') !== 'true') {
    return { eligible: false, selected: false };
  }

  const rollout = config.get<string>('REDGE_ROLLOUT_VIDEO_IDS')?.split(',').map((id) => id.trim()) ?? [];
  const selected = rollout.every((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id)) && rollout.includes(videoId);
  const excluded = config.get<string>('REDGE_ROLLOUT_EXCLUDED_VIDEO_IDS')?.split(',').some((id) => id.trim() === videoId);
  return { selected, eligible: !excluded && (selected || config.get<string>('REDGE_ROLLOUT_READY') === 'true') };
}

export function publishedRedgeAssetWhere(videoId: string, sourceKey?: string | null, pinnedId?: string): Prisma.RedgeDashAssetWhereInput {
  return {
    videoId,
    ...(pinnedId ? { id: pinnedId } : {}),
    ...(sourceKey !== undefined ? { sourceKey } : {}),
    status: 'READY',
    publishedAt: { not: null },
  };
}

export function redgeAssetCanPlay(
  asset: { id: string; objectPrefix: string; rootId: string; heights: number[] },
  videoId: string,
  maxHeight: number | null,
) {
  return asset.heights.some((height) => (height === 480 || height === 720) && (maxHeight === null || height <= maxHeight)) &&
    asset.objectPrefix === `dash/${videoId}/${asset.id}` && /^[a-z0-9]{1,16}$/.test(asset.rootId);
}

export function isConfiguredRedgeRoot(config: ConfigService, rootId: string) {
  const root = config.get<string>(`REDGE_KEY_ROOT_${rootId.toUpperCase()}`) ?? '';
  return /^[A-Za-z0-9_-]{43}$/.test(root) && Buffer.from(root, 'base64url').toString('base64url') === root;
}
