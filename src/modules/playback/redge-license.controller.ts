import { Body, Controller, Get, Header, Headers, HttpCode, HttpException, Param, Post } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Public } from '../../common/decorators/public.decorator';
import { PrismaService } from '../../database/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { PlaybackService } from './playback.service';
import { createRedgeEdgeVerifier } from './redge-edge-verifier';
import { Throttle } from '@nestjs/throttler';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../../common/types/request-context';
import { REDGE_MAX_BASE64_CHALLENGE, RedgeLicenseService } from './redge-license.service';
import { RedgeManifestService } from './redge-manifest.service';
import { RedgeUsageTelemetry } from './redge-usage-telemetry.service';

class RedgeChallengeDto {
  @IsString() @MaxLength(64) videoId!: string;
  @IsIn(['certificate', 'license']) kind!: 'certificate' | 'license';
  @IsString() @MaxLength(REDGE_MAX_BASE64_CHALLENGE) payload!: string;
}

/**
 * What the web player counted during one Redge playback since its last report
 * (sent every few minutes and when the player closes). Counts only: no ticket,
 * no position, nothing about the content. Bounds are generous for 10 minutes.
 */
class RedgeClientStatsDto {
  @IsInt() @Min(0) @Max(900) playingSeconds!: number;
  @IsInt() @Min(0) @Max(20) loads!: number;
  @IsInt() @Min(0) @Max(50) expiryReloads!: number;
  @IsInt() @Min(0) @Max(100) licenceRequests!: number;
  @IsInt() @Min(0) @Max(100) certificateRequests!: number;
  @IsInt() @Min(0) @Max(100) segmentRecoveries!: number;
  @IsOptional() @Matches(/^[A-Z0-9_]{1,48}$/) fatal?: string;
}

@Controller('playback')
export class RedgeLicenseController {
  private readonly verifyEdge: ReturnType<typeof createRedgeEdgeVerifier>;

  constructor(
    private readonly licenses: RedgeLicenseService,
    private readonly manifests: RedgeManifestService,
    private readonly config: ConfigService,
    private readonly usage: RedgeUsageTelemetry,
    prisma: PrismaService,
    playback: PlaybackService,
    redis: RedisService,
  ) {
    this.verifyEdge = createRedgeEdgeVerifier(config.get<string>('EDGE_LIVENESS_SECRET') ?? '',
      '/api/v1/playback/redge/edge-state', 64, prisma, playback, redis);
  }

  @Post('redge/edge-state')
  @HttpCode(200)
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 2000 } })
  @Header('Cache-Control', 'private, no-store')
  async edgeState(@Body('query') query: unknown, @Headers('x-redge-proof') proof: unknown) {
    if (this.config.get<string>('REDGE_WIDEVINE_ENABLED') !== 'true') {
      throw new HttpException('DASH verification unavailable', 503);
    }
    const path = typeof query === 'string' ? '/api/v1/playback/redge/edge-state?' + query : '';
    const result = await this.verifyEdge(path, proof);
    if (result.status !== 200) throw new HttpException('DASH verification denied', result.status);
    return { live: result.live };
  }

  /** Player-side Redge counters (licences, reloads, failures per watched time). Best effort. */
  @Post('redge/client-stats')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 12 } })
  @Header('Cache-Control', 'private, no-store')
  clientStats(@CurrentUser() _user: AuthenticatedUser, @Body() body: RedgeClientStatsDto): { ok: true } {
    this.usage.recordClient({ ...body });
    return { ok: true };
  }

  @Get('tickets/:ticketId/dash/:videoId/manifest.mpd')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async manifest(@CurrentUser() user: AuthenticatedUser, @Param('ticketId') ticketId: string, @Param('videoId') videoId: string) {
    return { manifest: await this.manifests.render(user, ticketId, videoId) };
  }

  @Post('tickets/:ticketId/widevine')
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async issue(
    @CurrentUser() user: AuthenticatedUser,
    @Param('ticketId') ticketId: string,
    @Body() body: RedgeChallengeDto,
  ): Promise<{ payload: string }> {
    const response = await this.licenses.issue(user, ticketId, body.videoId, body.payload, body.kind);
    return { payload: response.toString('base64') };
  }
}
