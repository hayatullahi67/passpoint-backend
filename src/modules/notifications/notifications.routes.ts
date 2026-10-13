import { Router } from 'express';
import { z } from 'zod';
import { notFound } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import { authenticate, authOf } from '../../middleware/authenticate.js';
import { idParam, parse } from '../../middleware/validate.js';

/**
 * A user's own notifications, and the phones they should be pushed to.
 * Everything here is about the signed-in person only.
 */
export const notificationsRouter = Router();

notificationsRouter.use(authenticate);

const PAGE_SIZE = 20;
/** Phones one person may have registered; the oldest is dropped beyond this. */
const MAX_DEVICES_PER_USER = 10;

// ---------------------------------------------------------------------------
// Phones
// ---------------------------------------------------------------------------

const deviceSchema = z.strictObject({
  /** The address Firebase gave this installation of the app. */
  token: z.string('Device token is required.').trim().min(20, 'Device token is required.').max(400),
  platform: z.enum(['android', 'ios'], 'Platform must be android or ios.'),
});

/**
 * POST /api/notifications/devices : the app calls this after sign-in, and
 * whenever Firebase gives it a new address. A phone belongs to whoever is
 * signed in on it now, so a previous user stops getting pushes there.
 */
notificationsRouter.post('/devices', async (req, res) => {
  const { userId } = authOf(req);
  const { token, platform } = parse(deviceSchema, req.body);

  await prisma.deviceToken.upsert({
    where: { token },
    create: { token, platform, userId },
    update: { userId, platform, lastSeenAt: new Date() },
  });

  const devices = await prisma.deviceToken.findMany({ where: { userId }, orderBy: { lastSeenAt: 'desc' }, select: { id: true } });
  if (devices.length > MAX_DEVICES_PER_USER) {
    await prisma.deviceToken.deleteMany({ where: { id: { in: devices.slice(MAX_DEVICES_PER_USER).map((device) => device.id) } } });
  }
  res.status(204).end();
});

const removeDeviceSchema = z.strictObject({ token: deviceSchema.shape.token });

/** DELETE /api/notifications/devices : the app calls this at sign-out, so this phone stops receiving pushes. */
notificationsRouter.delete('/devices', async (req, res) => {
  const { userId } = authOf(req);
  const { token } = parse(removeDeviceSchema, req.body);
  // Only the owner's own phone can be removed.
  await prisma.deviceToken.deleteMany({ where: { token, userId } });
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// The in-app list
// ---------------------------------------------------------------------------

function parseData(data: string | null): Record<string, string | number> {
  if (!data) return {};
  try {
    return JSON.parse(data) as Record<string, string | number>;
  } catch {
    return {};
  }
}

const listSchema = z.strictObject({
  unread: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});

/** GET /api/notifications?unread=true&page= : newest first, with the unread count. */
notificationsRouter.get('/', async (req, res) => {
  const { userId } = authOf(req);
  const query = parse(listSchema, req.query);
  const where = { userId, ...(query.unread === 'true' ? { readAt: null } : {}) };

  const [total, unreadCount, notifications] = await Promise.all([
    prisma.notification.count({ where }),
    prisma.notification.count({ where: { userId, readAt: null } }),
    prisma.notification.findMany({
      where,
      orderBy: { id: 'desc' },
      skip: (query.page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: { organization: { select: { id: true, name: true, type: true } } },
    }),
  ]);

  res.json({
    notifications: notifications.map((notification) => ({
      id: notification.id,
      type: notification.type,
      title: notification.title,
      body: notification.body,
      data: parseData(notification.data),
      organization: notification.organization,
      read: notification.readAt !== null,
      createdAt: notification.createdAt,
    })),
    unreadCount,
    page: query.page,
    pageSize: PAGE_SIZE,
    total,
  });
});

/** GET /api/notifications/unread-count : for the badge on the bell. */
notificationsRouter.get('/unread-count', async (req, res) => {
  const unreadCount = await prisma.notification.count({ where: { userId: authOf(req).userId, readAt: null } });
  res.json({ unreadCount });
});

/** POST /api/notifications/read-all */
notificationsRouter.post('/read-all', async (req, res) => {
  const { count } = await prisma.notification.updateMany({
    where: { userId: authOf(req).userId, readAt: null },
    data: { readAt: new Date() },
  });
  res.json({ marked: count, unreadCount: 0 });
});

/** POST /api/notifications/:notificationId/read */
notificationsRouter.post('/:notificationId/read', async (req, res) => {
  const { userId } = authOf(req);
  const notificationId = idParam(req.params['notificationId'], 'notification');

  // Someone else's notification looks exactly like one that does not exist.
  const existing = await prisma.notification.findFirst({ where: { id: notificationId, userId }, select: { id: true } });
  if (!existing) throw notFound('NOTIFICATION_NOT_FOUND', 'That notification was not found.');

  await prisma.notification.updateMany({ where: { id: notificationId, readAt: null }, data: { readAt: new Date() } });
  const unreadCount = await prisma.notification.count({ where: { userId, readAt: null } });
  res.json({ id: notificationId, read: true, unreadCount });
});
