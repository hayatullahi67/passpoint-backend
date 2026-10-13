import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Request, RequestHandler, Response } from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { env } from '../config/env.js';
import { AppError, badRequest, notFound } from './errors.js';
import { logger } from './logger.js';

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_SIDE = 800;
const ACCEPTED = ['image/jpeg', 'image/png', 'image/webp'];
// The only shape a stored file name can have. Anything else is never read from disk.
const STORED_NAME = /^[0-9a-f-]{36}\.webp$/;

const root = path.resolve(env.UPLOAD_DIR);

const receiver = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1, fields: 0 },
  fileFilter: (_req, file, done) => {
    if (ACCEPTED.includes(file.mimetype)) done(null, true);
    else done(new AppError(400, 'UNSUPPORTED_IMAGE_TYPE', 'Upload a JPG, PNG or WebP picture.'));
  },
});

/** Accepts one picture in the multipart field "photo". */
export const receivePhoto: RequestHandler = (req, res, next) => {
  receiver.single('photo')(req, res, (error: unknown) => {
    if (!error) return next();
    if (error instanceof multer.MulterError) {
      return next(
        error.code === 'LIMIT_FILE_SIZE'
          ? new AppError(413, 'IMAGE_TOO_LARGE', 'The picture must be 5 MB or smaller.')
          : badRequest('INVALID_UPLOAD', 'Send one picture in a field named "photo".'),
      );
    }
    next(error);
  });
};

/**
 * Turns the uploaded picture into a safe one and saves it. The image is
 * decoded and re-encoded, so a file that only pretends to be a picture is
 * refused, hidden data such as GPS location is dropped, and it is shrunk to
 * a sensible size. Returns the stored file name.
 */
export async function savePhoto(req: Request): Promise<string> {
  const file = req.file;
  if (!file) throw badRequest('PHOTO_REQUIRED', 'Send one picture in a field named "photo".');

  let image: Buffer;
  try {
    image = await sharp(file.buffer, { failOn: 'error', limitInputPixels: 40_000_000 })
      .rotate() // apply the camera's orientation, then forget it with the rest of the metadata
      .resize(MAX_SIDE, MAX_SIDE, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer();
  } catch {
    throw badRequest('INVALID_IMAGE', 'That file is not a valid picture.');
  }

  const name = `${randomUUID()}.webp`;
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, name), image);
  return name;
}

/** Removes a stored picture. Missing files are ignored. */
export async function deletePhoto(name: string | null | undefined): Promise<void> {
  if (!name || !STORED_NAME.test(name)) return;
  try {
    await unlink(path.join(root, name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger.warn({ err: error, name }, 'Could not delete photo');
  }
}

/** Sends a stored picture to someone already allowed to see it. */
export async function sendPhoto(res: Response, name: string | null | undefined): Promise<void> {
  if (!name || !STORED_NAME.test(name)) throw notFound('PHOTO_NOT_FOUND', 'There is no photo.');
  let image: Buffer;
  try {
    image = await readFile(path.join(root, name));
  } catch {
    throw notFound('PHOTO_NOT_FOUND', 'There is no photo.');
  }
  res
    .set('Content-Type', 'image/webp')
    // The viewer's own device may keep it briefly; nothing shared in between may.
    .set('Cache-Control', 'private, max-age=300')
    .set('X-Content-Type-Options', 'nosniff')
    .send(image);
}
