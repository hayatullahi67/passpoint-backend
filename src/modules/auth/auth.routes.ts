import { Router, type NextFunction, type Request, type Response } from 'express';
import { requestContext } from '../../lib/audit.js';
import { authenticate, authOf } from '../../middleware/authenticate.js';
import { refreshLimiter } from '../../middleware/rateLimiters.js';
import { idParam, parse } from '../../middleware/validate.js';
import { deletePhoto, savePhoto, sendPhoto } from '../../lib/uploads.js';
import {
  changeEmailSchema,
  changePasswordSchema,
  emailCodeSchema,
  forgotPasswordSchema,
  loginSchema,
  parseProfileUpdate,
  parseRegisterBody,
  refreshSchema,
  resetPasswordSchema,
  selectMembershipSchema,
} from './auth.schemas.js';
import * as authService from './auth.service.js';

/** Tokens and account details must never be cached by anything in between. */
export function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.set('Cache-Control', 'no-store');
  next();
}

/** Sign up: create an account, or add a registration to an existing one. */
export async function registerHandler(req: Request, res: Response): Promise<void> {
  const { personal, registration } = parseRegisterBody(req.body);
  res.status(201).json(await authService.register(personal, registration, requestContext(req)));
}

/** Sign in with email or phone. Returns the user's accounts to choose from. */
export async function loginHandler(req: Request, res: Response): Promise<void> {
  const input = parse(loginSchema, req.body);
  res.json(await authService.login(input, requestContext(req)));
}

/** The signed-in user's profile: who they are, the account in use, and all their accounts. */
export async function profileHandler(req: Request, res: Response): Promise<void> {
  res.json(await authService.getProfile(authOf(req)));
}

/** Edit profile: name and phone, plus the details of the role the user is signed in as. */
export async function updateProfileHandler(req: Request, res: Response): Promise<void> {
  const auth = authOf(req);
  const input = parseProfileUpdate(auth.scope?.role ?? null, req.body);
  res.json(await authService.updateProfile(auth, input, requestContext(req)));
}

/** Change password. Needs the current password. */
export async function changePasswordHandler(req: Request, res: Response): Promise<void> {
  const input = parse(changePasswordSchema, req.body);
  res.json(await authService.changePassword(authOf(req), input, requestContext(req)));
}

/** Change the email used to sign in. Needs the current password. */
export async function changeEmailHandler(req: Request, res: Response): Promise<void> {
  const input = parse(changeEmailSchema, req.body);
  res.json(await authService.changeEmail(authOf(req), input, requestContext(req)));
}

/** Finish changing the sign-in email with the code sent to the new address. */
export async function confirmEmailChangeHandler(req: Request, res: Response): Promise<void> {
  const { code } = parse(emailCodeSchema, req.body);
  res.json(await authService.confirmEmailChange(authOf(req), code, requestContext(req)));
}

/** Forgot password, step one: email a reset code. */
export async function forgotPasswordHandler(req: Request, res: Response): Promise<void> {
  const { email } = parse(forgotPasswordSchema, req.body);
  res.json(await authService.forgotPassword(email, requestContext(req)));
}

/** Forgot password, step two: set a new password with the code. */
export async function resetPasswordHandler(req: Request, res: Response): Promise<void> {
  const input = parse(resetPasswordSchema, req.body);
  res.json(await authService.resetPassword(input, requestContext(req)));
}

/** Confirm the email address with the code sent at sign-up. */
export async function verifyEmailHandler(req: Request, res: Response): Promise<void> {
  const { code } = parse(emailCodeSchema, req.body);
  res.json(await authService.verifyEmail(authOf(req), code, requestContext(req)));
}

/** Send the sign-up code again. */
export async function resendVerificationHandler(req: Request, res: Response): Promise<void> {
  res.json(await authService.resendVerification(authOf(req)));
}

/** Upload the signed-in user's profile picture (multipart field "photo"). */
export async function uploadProfilePhotoHandler(req: Request, res: Response): Promise<void> {
  const fileName = await savePhoto(req);
  try {
    const { previous, ...profile } = await authService.setProfilePhoto(authOf(req), fileName, requestContext(req));
    await deletePhoto(previous);
    res.status(201).json(profile);
  } catch (error) {
    await deletePhoto(fileName);
    throw error;
  }
}

/** Remove the signed-in user's profile picture. */
export async function deleteProfilePhotoHandler(req: Request, res: Response): Promise<void> {
  const { previous, ...profile } = await authService.setProfilePhoto(authOf(req), null, requestContext(req));
  await deletePhoto(previous);
  res.json(profile);
}

/** The picture of a user the caller is allowed to see. */
export async function userPhotoHandler(req: Request, res: Response): Promise<void> {
  const userId = idParam(req.params['userId'], 'user');
  await sendPhoto(res, await authService.profilePhotoFile(authOf(req), userId));
}

// The remaining /api/auth routes. Register and login are wired in app.ts.
export const authRouter = Router();

authRouter.use(noStore);

/** Choose (or switch) which organisation and role this session acts as. */
authRouter.post('/select-membership', authenticate, async (req, res) => {
  const { membershipId } = parse(selectMembershipSchema, req.body);
  res.json(await authService.selectMembership(authOf(req), membershipId, requestContext(req)));
});

/** Swap a refresh token for a fresh access token and refresh token. */
authRouter.post('/refresh', refreshLimiter, async (req, res) => {
  const { refreshToken } = parse(refreshSchema, req.body);
  res.json(await authService.refreshSession(refreshToken, requestContext(req)));
});

/** Sign out of this device. */
authRouter.post('/logout', refreshLimiter, async (req, res) => {
  const { refreshToken } = parse(refreshSchema, req.body);
  await authService.logout(refreshToken, requestContext(req));
  res.status(204).end();
});

/** Sign out of every device. */
authRouter.post('/logout-all', authenticate, async (req, res) => {
  await authService.logoutAll(authOf(req), requestContext(req));
  res.status(204).end();
});

/** Same as GET /api/profile. */
authRouter.get('/me', authenticate, profileHandler);
