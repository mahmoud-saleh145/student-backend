import { AppException } from '../common/errors/app.exception';
import { ErrorCode } from '../common/errors/error-codes';

/**
 * Redge is the only provider for NEW web processing. Gumlet stays readable
 * (playback, status, DRM checks of existing assets) but nothing may be sent to
 * it unless GUMLET_PROCESSING_ENABLED=true, which exists for rollback only.
 * Read per call from the environment, so the guard cannot be wired out.
 */
export function gumletProcessingEnabled(): boolean {
  return process.env.GUMLET_PROCESSING_ENABLED === 'true';
}

export const GUMLET_PROCESSING_OFF =
  'New Gumlet processing is switched off. Use "Process with Redge" for this video.';

export function assertGumletProcessingEnabled(): void {
  if (!gumletProcessingEnabled()) throw new AppException(ErrorCode.INVALID_STATE, { message: GUMLET_PROCESSING_OFF });
}
