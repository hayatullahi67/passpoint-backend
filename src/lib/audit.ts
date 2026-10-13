import type { Request } from 'express';
import { logger } from './logger.js';
import { prisma } from './prisma.js';

export interface RequestContext {
  ip: string | null;
  userAgent: string | null;
}

export function requestContext(req: Request): RequestContext {
  return {
    ip: req.ip ?? null,
    userAgent: req.get('user-agent')?.slice(0, 255) ?? null,
  };
}

/**
 * Records a security event. Never throws: a failed audit write must not
 * break the request it describes.
 */
export async function audit(
  action: string,
  context: RequestContext,
  options: { userId?: number | null; metadata?: Record<string, unknown> } = {},
): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        action,
        userId: options.userId ?? null,
        ip: context.ip,
        userAgent: context.userAgent,
        metadata: options.metadata ? JSON.stringify(options.metadata) : null,
      },
    });
  } catch (error) {
    logger.error({ err: error, action }, 'Failed to write audit log');
  }
}
