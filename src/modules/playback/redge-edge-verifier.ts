import { HttpException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PrismaService } from '../../database/prisma.service';
import type { RedisService } from '../../redis/redis.service';
import type { PlaybackService } from './playback.service';

export function createRedgeEdgeVerifier(
  secret: string, expectedPath: string, maxPending: number,
  prisma: Pick<PrismaService, 'playbackTicket'>, playback: PlaybackService, redis: RedisService,
) {
  let pending = 0;
  return async (rawPath: string, signature: unknown) => {
    const respond = (status: number, live = false) => ({ status, live });
    if (Buffer.byteLength(secret) < 32) return respond(503);
    if (rawPath.length > 1200 || !rawPath.startsWith(expectedPath + '?')) return respond(403);
    const url = new URL(rawPath, 'http://localhost');
    if (url.pathname !== expectedPath) return respond(404);
    if (typeof signature !== 'string' || !/^[\w-]{43}$/.test(signature)) return respond(403);
    const expected = createHmac('sha256', secret).update(url.pathname + url.search).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, 'base64url'))) return respond(403);
    const fields = ['ticket', 'uid', 'sid', 'did', 'video', 'generation', 'nonce'] as const;
    const args = Object.fromEntries(fields.map((key) => [key, url.searchParams.get(key) ?? ''])) as Record<typeof fields[number], string>;
    const ts = Number(url.searchParams.get('ts'));
    if (Array.from(url.searchParams).length !== 8 || !Number.isSafeInteger(ts) || Math.abs(Date.now() - ts) > 15_000 ||
        fields.some((key) => !/^[\w-]{1,64}$/.test(args[key]))) return respond(403);
    if (pending >= maxPending) return respond(429);
    pending++;
    try {
      if (await redis.incrementWindow('redge-edge-user:' + args.uid, 60) > 300) return respond(429);
      if (await redis.client.set(redis.key('redge-edge-nonce', args.nonce), '1', 'EX', 35, 'NX') !== 'OK') return respond(403);
      const identity = await prisma.playbackTicket.findFirst({
        where: { id: args.ticket, userId: args.uid, sessionId: args.sid, deviceId: args.did, videoId: args.video, redgeAssetId: args.generation },
        select: { playId: true, user: { select: { role: true, status: true } }, device: { select: { deviceKey: true } } },
      });
      if (!identity?.device) return respond(200);
      const ticket = await playback.authorizeRedgeLicenseTicket({
        id: args.uid, sessionId: args.sid, deviceId: args.did, deviceKey: identity.device.deviceKey,
        role: identity.user.role, status: identity.user.status, phone: '', fullName: '',
      }, args.ticket, args.video, 'media');
      // A free preview deliberately has no counted play. The shared media check
      // still validates the current lesson, entitlement, session and device.
      return respond(200, ticket.playId === identity.playId &&
        (ticket.playId !== null || ticket.lesson.isPreview) && ticket.redgeAsset?.id === args.generation &&
        ticket.redgeAsset.status === 'READY' && Boolean(ticket.redgeAsset.publishedAt));
    } catch (error) {
      if (error instanceof HttpException && [401, 403, 404].includes(error.getStatus())) return respond(200);
      return respond(503);
    } finally {
      pending--;
    }
  };
}
