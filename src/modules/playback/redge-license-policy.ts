import type { ConfigService } from '@nestjs/config';

/** Bounds for REDGE_LICENSE_DURATION_SECONDS (the Widevine transport refuses more than 7200). */
export const REDGE_LICENSE_DURATION_MIN = 300;
export const REDGE_LICENSE_DURATION_MAX = 7200;

/** The licence lifetime the ticket alone allows: what every licence got before this setting existed. */
export const REDGE_TICKET_BOUND_MAX = 600;

/**
 * Parses REDGE_LICENSE_DURATION_SECONDS. Unset, empty or invalid returns null,
 * which means "keep the ticket-bound lifetime" (the behaviour before this
 * setting existed). Boot validation rejects an invalid value; this parse is the
 * runtime backstop and never widens anything on bad input.
 */
export function parseRedgeLicenseDuration(raw: string | undefined | null): number | null {
  const text = raw?.trim();
  if (!text || !/^\d{1,5}$/.test(text)) return null;
  const value = Number(text);
  return value >= REDGE_LICENSE_DURATION_MIN && value <= REDGE_LICENSE_DURATION_MAX ? value : null;
}

/**
 * Seconds of Widevine licence to grant for one request.
 *
 * The ticket still gates the licence: a caller must have authorised a live
 * ticket first, and a ticket with no time left gets 0 (denied by the caller).
 * Only the CDM lifetime of the licence is decoupled from the 300 s ticket.
 * Media access is unaffected: every segment is still verified against the
 * CURRENT ticket at the edge, so a longer licence decrypts nothing that the
 * gate did not already hand out.
 *
 * REDGE_LICENSE_DURATION_USER_IDS (optional, comma separated) limits the
 * longer lifetime to those accounts, for a controlled rollout.
 */
export function redgeLicenseSeconds(config: ConfigService, userId: string, ticketExpiresAt: Date, now = Date.now()): number {
  const ticketBound = Math.min(REDGE_TICKET_BOUND_MAX, Math.floor((ticketExpiresAt.getTime() - now) / 1000));
  if (ticketBound < 1) return ticketBound;
  const configured = parseRedgeLicenseDuration(config.get<string>('REDGE_LICENSE_DURATION_SECONDS'));
  if (configured === null) return ticketBound;
  const allowlist = (config.get<string>('REDGE_LICENSE_DURATION_USER_IDS') ?? '')
    .split(',').map((id) => id.trim()).filter(Boolean);
  if (allowlist.length > 0 && !allowlist.includes(userId)) return ticketBound;
  return configured;
}
