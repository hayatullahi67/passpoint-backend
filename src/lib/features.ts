import { env } from '../config/env.js';

/**
 * Switches read while the server runs. They start from the environment; the
 * automated tests flip them to exercise both behaviours.
 */
export const features = {
  /** People must confirm their email with a code before they can be approved or enter an account. */
  requireEmailVerification: env.REQUIRE_EMAIL_VERIFICATION,
};
