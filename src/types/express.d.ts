import type { AuthContext } from '../modules/auth/tokens.js';

declare global {
  namespace Express {
    interface Request {
      /** Set by the authenticate middleware once the access token is verified. */
      auth?: AuthContext;
    }
  }
}

export {};
