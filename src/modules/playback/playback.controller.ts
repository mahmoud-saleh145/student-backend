import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsISO8601,
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import type { Request } from 'express';

import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { PlaybackThrottle } from '../../common/decorators/throttle.decorator';
import { EDGE_SECRET_HEADER, EdgeLivenessRoute } from '../../common/security/edge-liveness';
import type { AuthenticatedUser } from '../../common/types/request-context';

import { PlaybackService } from './playback.service';

class ProtectionStateDto {
  @IsOptional() @IsBoolean() secureSurface?: boolean;
  @IsOptional() @IsBoolean() recording?: boolean;
  @IsOptional() @IsBoolean() externalDisplay?: boolean;
}

export class IssueTicketDto {
  /** Server-enforced quality ceiling, mirrored into the signed URL. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(144)
  @Max(2160)
  maxHeight?: number;

  @IsOptional() @IsIn(['ios', 'android', 'web']) platform?: string;

  /**
   * The lecture the viewer is playing FROM.
   *
   * A video asset can be attached to more than one lecture (the same uploaded
   * file reused across courses), so a bare video id no longer identifies a single
   * piece of content. Entitlement is evaluated against THIS lecture - the one the
   * client actually navigated to - not against whichever lecture happened to
   * upload the file.
   *
   * It is optional only for backwards compatibility with older clients. When it
   * is absent the server resolves the lesson itself and refuses to guess if the
   * answer would be ambiguous, so omitting it can never widen access.
   */
  @IsOptional() @IsString() @MaxLength(32) lessonId?: string;

  /**
   * TEMPORARY playback hotfix. Explicit opt-in to Gumlet's embed player,
   * sent only by the student web player. Optional, so every existing client
   * (including the native apps, which never send it) is unaffected. Honoured
   * only when GUMLET_WEB_EMBED_ENABLED is true.
   */
  @IsOptional() @IsIn(['embed', 'redge', 'auto']) delivery?: 'embed' | 'redge' | 'auto';

  /**
   * What this client build can play. An app that does not declare
   * `hls-aes128` is an installed version from before the independent mobile
   * pipeline and is handed Gumlet DRM grants exactly as before, so nobody has
   * to update on the day the pipeline goes live. Declaring a capability grants
   * nothing: entitlement, device binding and the play allowance are the same.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  @IsIn(['hls-aes128'], { each: true })
  capabilities?: string[];
}

class HeartbeatDto {
  @Type(() => Number) @IsInt() @Min(0) @Max(86_400) positionSeconds!: number;
  @Type(() => Number) @IsInt() @Min(0) @Max(3600) watchedDeltaSeconds!: number;
  @IsOptional() @IsObject() protection?: ProtectionStateDto;
}

class SecurityEventDto {
  @IsIn([
    'SCREENSHOT',
    'RECORDING_STARTED',
    'RECORDING_STOPPED',
    'EXTERNAL_DISPLAY',
    'INTEGRITY',
  ])
  threat!: string;

  @IsOptional() @IsString() @MaxLength(32) videoId?: string;
  @IsOptional() @IsString() @MaxLength(32) courseId?: string;
  @IsOptional() @IsString() @MaxLength(32) lessonId?: string;
  @IsOptional() @IsString() @MaxLength(32) ticketId?: string;
  @IsOptional() @IsObject() meta?: Record<string, unknown>;
  @IsOptional() @IsISO8601() occurredAt?: string;
}

/**
 * Protected playback.
 *
 * Paths match the mobile app's `Endpoints.playback` map exactly:
 *   POST   /playback/videos/:videoId/ticket
 *   POST   /playback/tickets/:ticketId/heartbeat
 *   DELETE /playback/tickets/:ticketId
 *   POST   /playback/security-events
 *
 * Nothing on any other route in this API returns a playable media URL.
 */
@ApiTags('playback')
@ApiBearerAuth('access-token')
@Controller('playback')
export class PlaybackController {
  constructor(private readonly playback: PlaybackService) {}

  @Post('videos/:videoId/ticket')
  @PlaybackThrottle()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Request playback authorization',
    description: [
      'Runs the full chain before issuing anything: rate limit → video READY →',
      'course access → lesson access → drip window → device binding →',
      'concurrency slot. Only then is a short-lived, viewer-bound signed',
      'manifest URL minted.',
      '',
      'The returned URL is bound to user + session + device + ticket, so it',
      'fails at the CDN edge if copied elsewhere, and expires after',
      'PLAYBACK_TICKET_TTL seconds.',
    ].join('\n'),
  })
  @ApiResponse({ status: 200, description: 'PlaybackTicket' })
  @ApiResponse({ status: 403, description: 'PLAYBACK_DENIED | DEVICE_NOT_AUTHORIZED | NOT_ENROLLED' })
  @ApiResponse({ status: 409, description: 'VIDEO_NOT_READY' })
  @ApiResponse({ status: 410, description: 'ACCESS_EXPIRED | COURSE_ARCHIVED' })
  @ApiResponse({ status: 429, description: 'CONCURRENT_STREAM_LIMIT | RATE_LIMITED' })
  issue(
    @Param('videoId') videoId: string,
    @Body() dto: IssueTicketDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    return this.playback.issueTicket({
      user,
      videoId,
      maxHeight: dto.maxHeight ?? null,
      // Drives the DRM key system. Undefined means "let the server decide",
      // which keeps older clients working unchanged.
      platform: dto.platform as 'ios' | 'android' | 'web' | undefined,
      // The lecture the viewer is on. Entitlement is resolved against THIS, so a
      // reused asset is authorised in the destination course's context.
      lessonId: dto.lessonId,
      delivery: dto.delivery,
      capabilities: dto.capabilities,
      devicePlatform: req.deviceContext?.platform ?? null,
      appBuild: req.deviceContext?.appBuild ?? null,
      ip: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
      integritySuspect: req.deviceContext?.integritySuspect ?? false,
    });
  }

  @Post('tickets/:ticketId/heartbeat')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Keep the playback session alive and report position',
    description: [
      'Re-checks access on every beat, which is what makes revocation real:',
      'an admin revoking an enrollment stops playback within one interval.',
      '',
      'Returns `terminate` when the server wants playback to stop, and a fresh',
      '`ticket` when the grant was rotated ahead of expiry.',
    ].join('\n'),
  })
  heartbeat(
    @Param('ticketId') ticketId: string,
    @Body() dto: HeartbeatDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    return this.playback.heartbeat({
      user,
      ticketId,
      positionSeconds: dto.positionSeconds,
      watchedDeltaSeconds: dto.watchedDeltaSeconds,
      protection: dto.protection,
      ip: req.ip ?? null,
    });
  }

  @Delete('tickets/:ticketId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Release the playback session',
    description:
      'Frees the concurrency slot immediately, so the student is not locked out of their own next video.',
  })
  release(@Param('ticketId') ticketId: string, @CurrentUser() user: AuthenticatedUser) {
    return this.playback.release(user, ticketId);
  }

  /**
   * Edge liveness probe.
   *
   * Called by the Cloudflare Worker in front of the media bucket (see
   * docs/cloudflare-worker.js), not by the app.
   *
   * It is `@Public` because the caller is a Worker holding no user token, and
   * that is safe here for two reasons: the response is a single boolean about
   * a ticket id the caller must already possess, and the `uid` must match the
   * ticket's owner, so the endpoint cannot be used to enumerate anything. A
   * wrong or unknown ticket returns `{ live: false }` rather than a 404, so it
   * leaks nothing about which ids exist.
   *
   * This exists because a valid signature proves *who minted the URL*, not
   * that the grant is still good. Between minting and the next segment
   * request, the session may have been revoked, the device unbound, or a
   * capture detected. The Worker caches this answer for ten seconds.
   */
  @Get('videos/:videoId/allowance')
  @ApiOperation({
    summary: 'How many plays of this video the student has left',
    description:
      'Display only. The limit is enforced when a ticket is issued, from the same server-side count — the app cannot raise it by lying about this figure, and a student who never calls this is limited exactly the same way.',
  })
  allowance(
    @Param('videoId') videoId: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ used: number; limit: number; remaining: number }> {
    return this.playback.playAllowance(user.id, videoId);
  }

  @Get('tickets/:ticketId/state')
  @Public()
  @EdgeLivenessRoute()
  @ApiOperation({
    summary: 'Is this playback grant still live? (edge use)',
    description:
      'Consumed by the media edge Worker, which authenticates with a shared secret header. Returns { live } only — never ticket contents. `sid`/`did` are the session and device the URL was signed for; Library grants (`lib_`, `libp_`) are checked against them, other grants ignore them.',
  })
  ticketState(
    @Param('ticketId') ticketId: string,
    @Query('uid') uid?: unknown,
    @Query('sid') sid?: unknown,
    @Query('did') did?: unknown,
    @Headers(EDGE_SECRET_HEADER) edgeSecret?: unknown,
  ): Promise<{ live: boolean }> {
    return this.playback.edgeTicketState(ticketId, { uid, sid, did, edgeSecret });
  }

  @Post('security-events')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Report a client-side capture or integrity event',
    description: [
      'Client telemetry, stored server-side where a patched app cannot strip',
      'it. Repeated capture attempts inside one playback session end that',
      'session — a bounded, reversible response. The account is never',
      'automatically restricted on this signal.',
    ].join('\n'),
  })
  securityEvent(
    @Body() dto: SecurityEventDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    return this.playback.recordSecurityEvent({
      user,
      threat: dto.threat,
      videoId: dto.videoId,
      courseId: dto.courseId,
      lessonId: dto.lessonId,
      ticketId: dto.ticketId,
      meta: dto.meta,
      occurredAt: dto.occurredAt,
      ip: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
  }
}
