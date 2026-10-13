import type { Request } from 'express';
import { inBackground } from './background.js';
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

async function write(
  action: string,
  context: RequestContext,
  options: { userId?: number | null; metadata?: Record<string, unknown> },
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

/**
 * Records a security event. Never throws: a failed audit write must not
 * break the request it describes. Callers do not wait for it, so it is
 * registered as background work to make sure it is still written.
 */
export function audit(
  action: string,
  context: RequestContext,
  options: { userId?: number | null; metadata?: Record<string, unknown> } = {},
): Promise<void> {
  const work = write(action, context, options);
  inBackground(work);
  return work;
}
