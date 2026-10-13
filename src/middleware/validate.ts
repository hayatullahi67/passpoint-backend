import type { z } from 'zod';
import { AppError } from '../lib/errors.js';

/** Builds the 400 response for failed validation: one message per field. */
export function validationError(issues: readonly z.core.$ZodIssue[]): AppError {
  const fields: Record<string, string> = {};
  for (const issue of issues) {
    const path = issue.path.join('.') || '_';
    fields[path] ??= issue.message;
  }
  return new AppError(400, 'VALIDATION_ERROR', 'Some of the information sent is not valid.', { fields });
}

/**
 * Parses untrusted input against a schema. Unknown fields are rejected by the
 * strict schemas, so a client cannot smuggle in values like `isSuperAdmin`.
 */
export function parse<Schema extends z.ZodType>(schema: Schema, input: unknown): z.infer<Schema> {
  const result = schema.safeParse(input ?? {});
  if (result.success) return result.data;
  throw validationError(result.error.issues);
}

/** Reads a positive whole-number id from the URL, e.g. /estates/:estateId. */
export function idParam(value: unknown, label: string): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0 || id > 2_147_483_647) {
    throw new AppError(400, 'INVALID_ID', `Invalid ${label} id.`);
  }
  return id;
}
