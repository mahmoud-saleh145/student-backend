import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';

import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import type { AuthenticatedUser } from '../../common/types/request-context';
import { RedisService } from '../../redis/redis.service';
import { PlaybackService } from './playback.service';
import { deriveRedgeTrackKey, type RedgeTrack } from './redge-keys';
import { redgeLicenseSeconds } from './redge-license-policy';
import { RedgeWidevineService } from './redge-widevine.service';

export const REDGE_MAX_BASE64_CHALLENGE = Math.ceil((64 * 1024) / 3) * 4;

@Injectable()
export class RedgeLicenseService {
  constructor(
    private readonly config: ConfigService,
    private readonly playback: PlaybackService,
    private readonly vendor: RedgeWidevineService,
    private readonly redis: RedisService,
  ) {}

  async issue(user: AuthenticatedUser, ticketId: string, videoId: string, payload: string, kind: 'license' | 'certificate') {
    if (this.config.get<string>('REDGE_WIDEVINE_ENABLED') !== 'true' ||
        !this.config.get<string>('REDGE_WIDEVINE_AUTH_CODE')?.trim()) {
      throw new ServiceUnavailableException('Widevine provider unavailable');
    }
    if (!payload || payload.length > REDGE_MAX_BASE64_CHALLENGE) throw new BadRequestException('Invalid challenge');
    const challenge = Buffer.from(payload, 'base64');
    if (!challenge.length || challenge.length > 64 * 1024 || challenge.toString('base64') !== payload ||
        (kind === 'certificate' ? challenge.length >= 50 : challenge.length < 50)) {
      throw new BadRequestException('Invalid challenge');
    }

    const ticket = await this.playback.authorizeRedgeLicenseTicket(user, ticketId, videoId);
    const asset = ticket.redgeAsset;
    if (asset?.videoId !== videoId || asset.status !== 'READY' || !asset.publishedAt) {
      throw new AppException(ErrorCode.PLAYBACK_DENIED);
    }
    if (kind === 'certificate') return this.vendor.certificate(challenge);

    if (!/^[a-z0-9]{1,16}$/.test(asset.rootId) || asset.heights.some((height) => height !== 480 && height !== 720)) {
      throw new ServiceUnavailableException('Widevine asset unavailable');
    }
    const root = this.config.get<string>(`REDGE_KEY_ROOT_${asset.rootId.toUpperCase()}`) ?? '';
    const tracks: RedgeTrack[] = ['audio'];
    for (const height of [480, 720] as const) {
      if (asset.heights.includes(height) && (ticket.maxHeight === null || height <= ticket.maxHeight)) {
        tracks.push(height === 480 ? '480' : '720');
      }
    }
    if (tracks.length < 2) throw new AppException(ErrorCode.PLAYBACK_DENIED);
    let keys;
    try {
      keys = tracks.map((track) => deriveRedgeTrackKey(root, videoId, asset.id, track));
    } catch {
      throw new ServiceUnavailableException('Widevine asset unavailable');
    }

    // The live ticket authorised this request above; only the licence's CDM
    // lifetime may outlast it (see redge-license-policy.ts).
    const duration = redgeLicenseSeconds(this.config, user.id, ticket.expiresAt);
    if (duration < 1) throw new AppException(ErrorCode.PLAYBACK_DENIED);
    const challengeId = createHash('sha256').update(challenge).digest('hex');
    let reserved: string | null;
    try {
      reserved = await this.redis.client.set(this.redis.key('pb', 'redge', challengeId), '1', 'EX', 600, 'NX');
    } catch {
      throw new ServiceUnavailableException('Widevine authorization unavailable');
    }
    if (!reserved) throw new AppException(ErrorCode.PLAYBACK_DENIED);
    return this.vendor.license(challenge, keys, duration);
  }
}
