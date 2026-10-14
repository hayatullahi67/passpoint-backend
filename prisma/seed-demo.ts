import { randomBytes } from 'node:crypto';
import { env, isProduction } from '../src/config/env.js';
import { prisma } from '../src/lib/prisma.js';
import { createRegistration } from '../src/modules/auth/auth.service.js';
import { hashPassword } from '../src/modules/auth/password.js';

/**
 * Two test logins:
 * - the multi-account tester, who holds every role in every organisation
 *   type, all approved, so sign-in returns the full "choose account" list;
 * - the single-account tester, a resident of the demo estate only, so
 *   sign-in goes straight to one dashboard.
 * Safe to run again; it rebuilds both from scratch each time.
 *
 * The passwords are never written in this file: each run makes new random
 * ones and prints them once (or uses DEMO_TESTER_PASSWORD if it is set).
 */
const password = process.env['DEMO_TESTER_PASSWORD'] || `Pp-${randomBytes(6).toString('hex')}-${randomBytes(3).toString('hex')}`;

const TESTER = {
  fullName: 'Demo Tester',
  email: 'tester@passpoint.test',
  phone: '+2348000000001',
  password,
};

const SINGLE = {
  fullName: 'Ada Resident',
  email: 'resident@passpoint.test',
  phone: '+2348000000002',
  password,
};

// Earlier versions used these addresses; they are cleared away too.
const OLD_EMAILS = ['tester@passpoint.com'];

async function main() {
  if (isProduction) throw new Error('Run the demo testers from your computer, not from the host.');

  // Start clean: remove the previous testers and everything they registered.
  await prisma.user.deleteMany({ where: { email: SINGLE.email } });
  for (const email of [TESTER.email, ...OLD_EMAILS]) await removeTester(email);

  const user = await prisma.user.create({
    data: {
      fullName: TESTER.fullName,
      email: TESTER.email,
      phone: TESTER.phone,
      passwordHash: await hashPassword(TESTER.password),
      emailVerifiedAt: new Date(),
    },
  });

  // Generous limits: from Nigeria every step to Neon takes a quarter of a second.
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
  }, { maxWait: 30_000, timeout: 180_000 });

  // The single-account tester: a resident of the demo estate, House 11 on Block B.
  const estate = await prisma.organization.findFirstOrThrow({ where: { createdById: user.id, type: 'estate' } });
  const house = await prisma.house.findFirstOrThrow({ where: { organizationId: estate.id, number: 'House 11' } });
  const single = await prisma.user.create({
    data: {
      fullName: SINGLE.fullName,
      email: SINGLE.email,
      phone: SINGLE.phone,
      passwordHash: await hashPassword(SINGLE.password),
      emailVerifiedAt: new Date(),
    },
  });
  await prisma.membership.create({
    data: {
      userId: single.id,
      organizationId: estate.id,
      role: 'resident',
      status: 'active',
      houseId: house.id,
      reviewedById: user.id,
      reviewedAt: new Date(),
    },
  });

  const count = await prisma.membership.count({ where: { userId: user.id } });
  console.log('Test logins ready (the password is shown only now; run again for a new one):');
  console.log(`  One dashboard:   ${SINGLE.email}  (or ${SINGLE.phone})  Estate Resident, Emerald Court Estate`);
  console.log(`  Many dashboards: ${TESTER.email}  (or ${TESTER.phone})  ${count} accounts`);
  console.log(`  Password for both: ${password}`);
}

/** Removes a tester and every organisation (with its contents) they registered. */
async function removeTester(email: string): Promise<void> {
  const previous = await prisma.user.findUnique({ where: { email } });
  if (!previous) return;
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

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
