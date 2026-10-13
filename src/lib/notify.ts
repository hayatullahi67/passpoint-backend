import type { RoleKey } from '../config/organizationTypes.js';
import { inBackground } from './background.js';
import { logger } from './logger.js';
import { prisma } from './prisma.js';
import { sendPush } from './push.js';

export interface Notice {
  /** What happened, e.g. "visitor.arrived". The app uses it to choose an icon and where to go. */
  type: string;
  title: string;
  body: string;
  /** The estate, school or organiser this is about, so the app can open the right account. */
  organizationId?: number | null;
  /** Ids the app needs to open the right screen, e.g. { passId: 12 }. */
  data?: Record<string, string | number>;
}

/**
 * Tells people something happened: it is saved to each person's in-app
 * notification list, and pushed to their phones. Saving is awaited so the
 * list is correct straight away; the push goes out in the background.
 * Never throws: a notification problem must not undo the action behind it.
 */
export async function notifyUsers(userIds: (number | null | undefined)[], notice: Notice): Promise<void> {
  const recipients = [...new Set(userIds.filter((id): id is number => typeof id === 'number'))];
  if (recipients.length === 0) return;

  try {
    const data = { ...(notice.data ?? {}), ...(notice.organizationId ? { organizationId: notice.organizationId } : {}) };
    await prisma.notification.createMany({
      data: recipients.map((userId) => ({
        userId,
        organizationId: notice.organizationId ?? null,
        type: notice.type,
        title: notice.title.slice(0, 150),
        body: notice.body.slice(0, 500),
        data: Object.keys(data).length > 0 ? JSON.stringify(data) : null,
      })),
    });

    inBackground(deliver(recipients, notice, data));
  } catch (error) {
    logger.error({ err: error, type: notice.type }, 'Failed to save notifications');
  }
}

async function deliver(recipients: number[], notice: Notice, data: Record<string, string | number>): Promise<void> {
  try {
    const devices = await prisma.deviceToken.findMany({ where: { userId: { in: recipients } }, select: { token: true } });
    const dead = await sendPush(
      devices.map((device) => device.token),
      {
        title: notice.title,
        body: notice.body,
        // Firebase only carries text values.
        data: Object.fromEntries(Object.entries({ type: notice.type, ...data }).map(([key, value]) => [key, String(value)])),
      },
    );
    if (dead.length > 0) await prisma.deviceToken.deleteMany({ where: { token: { in: dead } } });
  } catch (error) {
    logger.error({ err: error, type: notice.type }, 'Failed to push notifications');
  }
}

/** Everyone active in an organisation with one of the given roles (all roles when none are given). */
export async function notifyMembers(
  organizationId: number,
  roles: RoleKey[],
  notice: Notice,
  options: { exceptUserId?: number } = {},
): Promise<void> {
  try {
    const members = await prisma.membership.findMany({
      where: {
        organizationId,
        status: 'active',
        ...(roles.length > 0 ? { role: { in: roles } } : {}),
        user: { status: 'active' },
      },
      select: { userId: true },
    });
    await notifyUsers(
      members.map((member) => member.userId).filter((userId) => userId !== options.exceptUserId),
      { ...notice, organizationId },
    );
  } catch (error) {
    logger.error({ err: error, type: notice.type }, 'Failed to notify members');
  }
}

export async function notifySuperAdmins(notice: Notice): Promise<void> {
  try {
    const admins = await prisma.user.findMany({ where: { isSuperAdmin: true, status: 'active' }, select: { id: true } });
    await notifyUsers(admins.map((admin) => admin.id), notice);
  } catch (error) {
    logger.error({ err: error, type: notice.type }, 'Failed to notify super admins');
  }
}
