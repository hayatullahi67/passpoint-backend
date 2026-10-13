import { prisma } from '../src/lib/prisma.js';

/** Empties every table, children before parents, so each test starts clean. */
export async function resetDatabase(): Promise<void> {
  await prisma.platformSetting.deleteMany();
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
