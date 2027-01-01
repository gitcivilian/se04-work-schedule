const { randomBytes, scryptSync } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();
const date = '2026-01-15';
const time = (hhmm) => new Date(`${date}T${hhmm}:00Z`);
const replace = process.argv.includes('--replace-local-demo');
const varied = replace || process.argv.includes('--varied');

function workday(offset) {
  const day = new Date();
  const direction = Math.sign(offset);
  for (let remaining = Math.abs(offset); remaining;) {
    day.setUTCDate(day.getUTCDate() + direction);
    if (day.getUTCDay() !== 0) remaining--;
  }
  return day.toISOString().slice(0, 10);
}

async function seedVariety(tx) {
  const past = workday(-1), earlier = workday(-2), next = workday(1), later = workday(2);
  const fixtures = [
    // Key, summary, skills, priority, estimate, status, date, slot, assignment reports.
    ['panel', 'Replace workshop panel', ['electrical'], 3, 60, 'COMPLETED', earlier, '09:00', '10:00', [
      ['tech-1', '09:02', '09:47', 45, 'Replaced the breaker and tested both circuits.']]],
    ['pump', 'Repair pump and control circuit', ['electrical', 'plumbing'], 4, 90, 'COMPLETED', past, '13:00', '14:30', [
      ['tech-1', '13:01', '14:08', 67, 'Rewired the control relay and tested the interlock.'],
      ['tech-2', '13:00', '14:15', 75, 'Replaced the pump seal; no leaks on test.']]],
    ['filter', 'Replace air intake filter', ['hvac'], 2, 45, 'ASSIGNED', past, '10:00', '10:45', [['tech-3']]],
    ['switch', 'Trace warehouse switch outage', ['networking'], 5, 60, 'IN_PROGRESS', past, '14:00', '15:00', [['tech-4', '14:04']]],
    ['valve', 'Inspect loading bay shutoff valve', ['plumbing'], 3, 60, 'IN_PROGRESS', earlier, '11:00', '12:00', [
      ['tech-2', '11:05', '11:24', 19, null, 'Replacement valve did not match the fitting.']]],
    ['sensor', 'Fit cold room temperature sensor', ['hvac'], 4, 60, 'ASSIGNED', next, '09:30', '10:30', [['tech-3']]],
    ['wifi', 'Survey office Wi-Fi coverage', ['networking'], 2, 90, 'ASSIGNED', later, '14:00', '15:30', [['tech-4']]],
    ['meter', 'Inspect electrical meter cabinet', ['electrical'], 2, 60, 'CANCELLED', next, '15:00', '16:00', [['tech-1']]],
    ['drain', 'Check kitchen drain', ['plumbing'], 1, 30, 'PLANNED', past],
    ['rebuild', 'Full plant rewiring', ['electrical'], 5, 510, 'PLANNED', earlier],
  ];
  for (const [key, summary, skills, priority, expectedMinutes, status, day, start, end, reports = []] of fixtures) {
    const at = (clock) => new Date(`${day}T${clock}:00Z`);
    const events = [];
    const assignments = reports.map(([technicianId, began, finished, actualMinutes, notes, incompleteReason]) => {
      if (began) events.push({ action: 'START', createdAt: at(began), newValue: { technicianId } });
      if (finished) events.push({ action: incompleteReason ? 'INCOMPLETE' : 'COMPLETE', createdAt: at(finished), newValue: {
        technicianId, actualMinutes, ...(incompleteReason ? { reason: incompleteReason } : { completionMinutes: actualMinutes }),
      } });
      return { technicianId, plannedStart: at(start), plannedEnd: at(end), actualStart: began ? at(began) : null,
        actualEnd: finished ? at(finished) : null, actualMinutes, notes, incompleteReason };
    });
    const createdAt = at('07:00');
    if (assignments.length) events.unshift({ action: 'ASSIGN', createdAt: at('07:10'), newValue: {
      technicianIds: reports.map(([id]) => id), plannedStart: at(start).toISOString(), plannedEnd: at(end).toISOString(),
    } });
    if (status === 'CANCELLED') events.push({ action: 'CANCEL', createdAt: at('07:30'), newValue: { status } });
    const id = `demo-${key}`;
    await tx.workOrder.upsert({ where: { id }, update: {}, create: {
      id, customerRef: `DEMO-${key.toUpperCase()}`, summary, address: `${priority * 10} Example Avenue`, priority,
      expectedMinutes, status, version: 1 + events.length,
      createdAt: day > past ? new Date(`${past}T07:00:00Z`) : createdAt,
      requiredSkills: { connect: skills.map((id) => ({ id })) }, assignments: { create: assignments }, events: { create: events },
    } });
  }
  return { earlier, past, next, later };
}

async function seed() {
  if (replace) {
    const url = new URL(process.env.DATABASE_URL);
    if (url.hostname !== '127.0.0.1' || url.port !== '5432' || url.pathname !== '/scheduler' || url.searchParams.get('schema') !== 'public') {
      throw new Error('Replacement is restricted to the local scheduler/public demo database.');
    }
  }
  const dates = await prisma.$transaction(async (tx) => {
    if (replace) {
      await tx.scheduleEvent.deleteMany();
      await tx.scheduleAssignment.deleteMany();
      await tx.workOrder.deleteMany();
      await tx.user.deleteMany();
      await tx.shift.deleteMany();
      await tx.technician.deleteMany();
      await tx.skill.deleteMany();
    }
    for (const [id, name, skill] of [
      ['tech-1', 'Alex', 'Electrical'],
      ['tech-2', 'Blair', 'Plumbing'],
      ['tech-3', 'Casey', 'HVAC'],
      ['tech-4', 'Drew', 'Networking'],
    ]) {
      await tx.technician.upsert({
        where: { id },
        update: {},
        create: {
          id,
          name,
          skills: { create: { id: skill.toLowerCase(), name: skill } },
          shifts: { create: { date: time('00:00'), start: time('09:00'), end: time('17:00') } },
        },
      });
    }

    for (const [username, role, technicianId] of [
      ['dispatcher', 'DISPATCHER', null],
      ['technician', 'TECHNICIAN', 'tech-1'],
      ['blair', 'TECHNICIAN', 'tech-2'],
      ['casey', 'TECHNICIAN', 'tech-3'],
      ['drew', 'TECHNICIAN', 'tech-4'],
      ['manager', 'MANAGER', null],
    ]) {
      if (technicianId && await tx.user.findUnique({ where: { technicianId } })) continue;
      const salt = randomBytes(16).toString('hex');
      const passwordHash = `${salt}:${scryptSync('demo1234', salt, 64).toString('hex')}`;
      await tx.user.upsert({
        where: { username },
        update: {},
        create: { username, role, technicianId, passwordHash },
      });
    }

    for (const [id, summary] of [
      ['booked', 'Existing electrical job'],
      ['conflict', '10:30 conflict request'],
      ['boundary', '11:00 boundary request'],
      ['after-shift', '17:30 after-shift request'],
    ]) {
      const booked = id === 'booked';
      await tx.workOrder.upsert({
        where: { id },
        update: {},
        create: {
          id,
          customerRef: id.toUpperCase(),
          summary,
          requiredSkills: { connect: { id: 'electrical' } },
          priority: 1,
          address: '10 Main Street',
          expectedMinutes: 60,
          status: booked ? 'ASSIGNED' : 'PLANNED',
          ...(booked && {
            assignments: {
              create: { technicianId: 'tech-1', plannedStart: time('10:00'), plannedEnd: time('11:00') },
            },
            events: {
              create: {
                action: 'ASSIGN',
                newValue: {
                  technicianId: 'tech-1',
                  plannedStart: time('10:00').toISOString(),
                  plannedEnd: time('11:00').toISOString(),
                },
              },
            },
          }),
        },
      });
    }
    return varied ? seedVariety(tx) : null;
  });
  if (dates) console.log(`Demo schedule dates (UTC): ${Object.values(dates).join(', ')}. SE-04 baseline: ${date}.`);
}

seed().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
