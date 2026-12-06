import { Body, Controller, Get, Header, Headers, HttpCode, HttpException, Param, Post } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Public } from '../../common/decorators/public.decorator';
import { PrismaService } from '../../database/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { PlaybackService } from './playback.service';
import { createRedgeEdgeVerifier } from './redge-edge-verifier';
import { Throttle } from '@nestjs/throttler';
import { IsIn, IsString, MaxLength } from 'class-validator';

import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../../common/types/request-context';
import { REDGE_MAX_BASE64_CHALLENGE, RedgeLicenseService } from './redge-license.service';
import { RedgeManifestService } from './redge-manifest.service';

class RedgeChallengeDto {
  @IsString() @MaxLength(64) videoId!: string;
  @IsIn(['certificate', 'license']) kind!: 'certificate' | 'license';
  @IsString() @MaxLength(REDGE_MAX_BASE64_CHALLENGE) payload!: string;
}

@Controller('playback')
export class RedgeLicenseController {
  private readonly verifyEdge: ReturnType<typeof createRedgeEdgeVerifier>;

  constructor(
    private readonly licenses: RedgeLicenseService,
    private readonly manifests: RedgeManifestService,
    private readonly config: ConfigService,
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
