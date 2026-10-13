import { env, isProduction } from '../src/config/env.js';
import { prisma } from '../src/lib/prisma.js';
import { createRegistration } from '../src/modules/auth/auth.service.js';
import { hashPassword } from '../src/modules/auth/password.js';

/**
 * Development only: one tester who holds every role in every organisation
 * type, all approved, so sign-in returns the full "choose account" list.
 * Safe to run again; it rebuilds the tester from scratch each time.
 */
const TESTER = {
  fullName: 'Demo Tester',
  email: 'tester@passpoint.com',
  phone: '+2348000000001',
  password: 'PassPoint-Tester-2026',
};

async function main() {
  if (isProduction) throw new Error('The demo tester must not be created in production.');
  // Its password is written in this file, so it must never exist on a database others can reach.
  if (!['localhost', '127.0.0.1'].includes(new URL(env.DATABASE_URL).hostname)) {
    throw new Error('The demo tester can only be created on the local database (npm run db:local), never on Neon.');
  }

  // Start clean: remove the previous tester and everything they registered.
  const previous = await prisma.user.findUnique({ where: { email: TESTER.email } });
  if (previous) {
    const theirs = { organization: { createdById: previous.id } };
    await prisma.eventGateLog.deleteMany({ where: theirs });
    await prisma.invitation.deleteMany({ where: theirs });
    await prisma.schoolGateLog.deleteMany({ where: theirs });
    await prisma.pickupPass.deleteMany({ where: theirs });
    await prisma.attendance.deleteMany({ where: theirs });
    await prisma.student.deleteMany({ where: theirs });
    await prisma.gateLog.deleteMany({ where: theirs });
    await prisma.visitorPass.deleteMany({ where: theirs });
    await prisma.notice.deleteMany({ where: theirs });
    await prisma.membership.deleteMany({ where: theirs });
    await prisma.event.deleteMany({ where: theirs });
    await prisma.organization.deleteMany({ where: { createdById: previous.id } });
    await prisma.user.delete({ where: { id: previous.id } });
  }

  const user = await prisma.user.create({
    data: {
      fullName: TESTER.fullName,
      email: TESTER.email,
      phone: TESTER.phone,
      passwordHash: await hashPassword(TESTER.password),
      emailVerifiedAt: new Date(),
    },
  });

  await prisma.$transaction(async (tx) => {
    // --- Estate: admin, resident, security ---
    const estateAdmin = await createRegistration(tx, user.id, {
      organizationType: 'estate',
      role: 'estate_admin',
      estateName: 'Emerald Court Estate',
      address: '1 Admiralty Way, Lekki Phase 1',
      city: 'Lagos',
      totalHouses: 120,
    });
    const estateId = estateAdmin.organizationId;
    await tx.organization.update({ where: { id: estateId }, data: { status: 'active' } });

    const blockA = await tx.street.create({ data: { organizationId: estateId, name: 'Block A' } });
    const blockB = await tx.street.create({ data: { organizationId: estateId, name: 'Block B' } });
    await tx.house.createMany({
      data: [
        { organizationId: estateId, streetId: blockA.id, number: 'House 01' },
        { organizationId: estateId, streetId: blockA.id, number: 'House 02' },
        { organizationId: estateId, streetId: blockB.id, number: 'House 11' },
        { organizationId: estateId, streetId: blockB.id, number: 'House 24' },
      ],
    });
    const house = await tx.house.findFirstOrThrow({ where: { streetId: blockB.id, number: 'House 24' } });

    const resident = await createRegistration(tx, user.id, {
      organizationType: 'estate',
      role: 'resident',
      estateId,
      streetId: blockB.id,
      houseId: house.id,
    });

    // Two visitor codes that are valid right now, and a notice, so the estate screens have data.
    const hour = 60 * 60 * 1000;
    await tx.visitorPass.createMany({
      data: [
        { code: 'DEMO22', visitorName: 'Alice Smith', purpose: 'personal' as const },
        { code: 'DEMO33', visitorName: 'Bob Jones', purpose: 'delivery' as const },
      ].map((pass) => ({
        ...pass,
        organizationId: estateId,
        houseId: house.id,
        hostMembershipId: resident.id,
        createdById: user.id,
        createdByRole: 'resident' as const,
        validFrom: new Date(Date.now() - hour),
        validTo: new Date(Date.now() + 12 * hour),
      })),
    });
    await tx.notice.create({
      data: {
        organizationId: estateId,
        createdById: user.id,
        title: 'Welcome to PassPoint',
        message: 'Visitor codes now work only within the time window you set.',
      },
    });
    await createRegistration(tx, user.id, { organizationType: 'estate', role: 'estate_security', estateId });

    // --- School: admin, teacher, parent, security ---
    const schoolAdmin = await createRegistration(tx, user.id, {
      organizationType: 'school',
      role: 'school_admin',
      schoolName: 'Excellent Glory School',
      schoolType: 'primary',
      location: '12 Unity Road, Ikeja, Lagos',
    });
    const schoolId = schoolAdmin.organizationId;
    await tx.organization.update({ where: { id: schoolId }, data: { status: 'active' } });

    await tx.schoolClass.createMany({
      data: ['Primary 1', 'Primary 2', 'Primary 3'].map((name) => ({ organizationId: schoolId, name })),
    });
    const primary3 = await tx.schoolClass.findFirstOrThrow({ where: { organizationId: schoolId, name: 'Primary 3' } });

    await createRegistration(tx, user.id, {
      organizationType: 'school',
      role: 'teacher',
      schoolId,
      classId: primary3.id,
    });
    const parent = await createRegistration(tx, user.id, { organizationType: 'school', role: 'parent', schoolId });

    // Two approved children and a pickup pass that is valid right now, so the school screens have data.
    const david = await tx.student.create({
      data: {
        organizationId: schoolId,
        code: 'STUDEMO1',
        fullName: 'David Oladimeji',
        classId: primary3.id,
        parentMembershipId: parent.id,
        releaseMode: 'authorized_pickup',
        status: 'active',
      },
    });
    await tx.student.create({
      data: {
        organizationId: schoolId,
        code: 'STUDEMO2',
        fullName: 'Sarah Oladimeji',
        classId: primary3.id,
        parentMembershipId: parent.id,
        releaseMode: 'self_release',
        status: 'active',
      },
    });
    await tx.pickupPass.create({
      data: {
        organizationId: schoolId,
        code: 'PICK22',
        studentId: david.id,
        parentMembershipId: parent.id,
        createdById: user.id,
        collectorName: 'Uncle John Doe',
        collectorPhone: '+2348039991111',
        relationship: 'uncle',
        validFrom: new Date(Date.now() - 60 * 60 * 1000),
        validTo: new Date(Date.now() + 12 * 60 * 60 * 1000),
      },
    });
    await createRegistration(tx, user.id, { organizationType: 'school', role: 'school_security', schoolId });

    // --- Event: organizer, security ---
    const organizer = await createRegistration(tx, user.id, {
      organizationType: 'event',
      role: 'event_organizer',
      organizerName: 'Lagos Tech Summit 2026',
      description: 'Annual technology conference at Eko Hotels, Victoria Island.',
    });
    const organizerId = organizer.organizationId;
    await tx.organization.update({ where: { id: organizerId }, data: { status: 'active' } });

    // The organiser's event, starting in two hours, with a few guests already invited.
    const event = await tx.event.create({
      data: {
        organizationId: organizerId,
        title: 'Ola & Chioma Wedding Gala',
        type: 'wedding',
        startsAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
        venue: 'Eko Hotels Grand Ballroom',
        capacity: 350,
        createdById: user.id,
      },
    });
    const eventId = event.id;
    await tx.invitation.createMany({
      data: [
        { code: 'GUEST2', guestName: 'Dr. Adeleke Balogun', guestsAllowed: 1, category: 'vip' as const, tableAssignment: 'VIP Table 4' },
        { code: 'GUEST3', guestName: 'Sarah Jenkins', guestsAllowed: 0, category: 'regular' as const, tableAssignment: 'General Seating' },
        { code: 'GUEST4', guestName: 'Chief Emeka Ofor', guestsAllowed: 3, category: 'vvip' as const, tableAssignment: 'VVIP Table 1' },
      ].map((guest) => ({ ...guest, organizationId: organizerId, eventId, createdById: user.id })),
    });

    await createRegistration(tx, user.id, { organizationType: 'event', role: 'event_security', eventId });

    // Approve every registration so each account can be entered.
    await tx.membership.updateMany({ where: { userId: user.id }, data: { status: 'active', reviewedAt: new Date() } });
  });

  const count = await prisma.membership.count({ where: { userId: user.id } });
  console.log(`Demo tester ready with ${count} accounts.`);
  console.log(`  identifier: ${TESTER.email}  (or phone ${TESTER.phone})`);
  console.log(`  password:   ${TESTER.password}`);
  console.log(`  POST http://localhost:${env.PORT}/api/auth/login`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
