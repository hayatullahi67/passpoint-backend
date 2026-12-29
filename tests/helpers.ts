import { prisma } from '../src/lib/prisma.js';

/** Empties every table, children before parents, so each test starts clean. */
export async function resetDatabase(): Promise<void> {
  await prisma.faceGateAuthorization.deleteMany();
  await prisma.biometricConsent.deleteMany();
  await prisma.biometricTemplate.deleteMany();
  await prisma.schoolGateSettings.deleteMany();
  await prisma.platformSetting.deleteMany();
  await prisma.rateLimit.deleteMany();
  await prisma.storedPhoto.deleteMany();
  await prisma.notification.deleteMany();
  await prisma.deviceToken.deleteMany();
  await prisma.auditLog.deleteMany();
  await prisma.loginThrottle.deleteMany();
  await prisma.refreshToken.deleteMany();
  await prisma.eventGateLog.deleteMany();
  await prisma.invitation.deleteMany();
  await prisma.schoolGateLog.deleteMany();
  await prisma.pickupPass.deleteMany();
  await prisma.attendance.deleteMany();
  await prisma.student.deleteMany();
  await prisma.gateLog.deleteMany();
  await prisma.visitorPass.deleteMany();
  await prisma.notice.deleteMany();
  await prisma.membership.deleteMany();
  await prisma.event.deleteMany();
  await prisma.house.deleteMany();
  await prisma.street.deleteMany();
  await prisma.schoolClass.deleteMany();
  await prisma.organization.deleteMany();
  await prisma.user.deleteMany();
}

/**
 * The newest audit entry for an action. Audit entries are written after the
 * reply has gone out, so this waits a moment for the entry to appear.
 * `mentions` narrows it to an entry whose details contain that text.
 */
export async function auditTrail(action: string, mentions?: string) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const entry = await prisma.auditLog.findFirst({
      where: { action, ...(mentions ? { metadata: { contains: mentions } } : {}) },
      orderBy: { id: 'desc' },
    });
    if (entry) return entry;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`No audit entry was written for "${action}".`);
}
