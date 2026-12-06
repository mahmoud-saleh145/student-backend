import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';
import type { AuthenticatedUser } from '../../common/types/request-context';
import { StorageService } from '../storage/storage.service';
import { PlaybackService } from './playback.service';
import { rewriteRedgeManifest } from './redge-manifest';

@Injectable()
export class RedgeManifestService {
  constructor(
    private readonly config: ConfigService,
    private readonly playback: PlaybackService,
    private readonly storage: StorageService,
  ) {}

  async render(user: AuthenticatedUser, ticketId: string, videoId: string): Promise<string> {
    if (this.config.get<string>('REDGE_WIDEVINE_ENABLED') !== 'true') {
      throw new ServiceUnavailableException('Widevine delivery unavailable');
    }
    const ticket = await this.playback.authorizeRedgeLicenseTicket(user, ticketId, videoId);
    const asset = ticket.redgeAsset;
    if (asset?.videoId !== videoId || asset.status !== 'READY' || !asset.publishedAt ||
        asset.objectPrefix !== `dash/${videoId}/${asset.id}`) {
      throw new AppException(ErrorCode.PLAYBACK_DENIED);
    }
    try {
      const template = await this.storage.getObjectBuffer('media', `${asset.objectPrefix}/manifest.mpd`);
      const expiresInSeconds = Math.floor((ticket.expiresAt.getTime() - Date.now()) / 1000);
      if (expiresInSeconds < 1) throw new AppException(ErrorCode.PLAYBACK_DENIED);
      return await rewriteRedgeManifest(template.toString('utf8'), asset.heights, ticket.maxHeight,
        (name) => this.storage.signMediaUrl({
          objectKey: `${asset.objectPrefix}/${name}`,
          expiresInSeconds,
          userId: user.id,
          sessionId: user.sessionId,
          deviceId: user.deviceId,
          ticketId,
          maxHeight: ticket.maxHeight,
        }));
    } catch (error) {
      if (error instanceof AppException && error.code === ErrorCode.PLAYBACK_DENIED) throw error;
      throw new ServiceUnavailableException('Widevine media unavailable');
    }
  }
}
