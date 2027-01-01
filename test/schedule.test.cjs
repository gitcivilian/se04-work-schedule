const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { dirname, join } = require('node:path');
const { after, before, test } = require('node:test');
const { NestFactory } = require('@nestjs/core');
const { Prisma, PrismaClient } = require('@prisma/client');
const { AppModule } = require('../dist/main');

const date = '2026-01-15';
const time = (hhmm) => `${date}T${hhmm}:00Z`;
const schemaName = `schedule_test_${randomUUID().replaceAll('-', '')}`;
const schema = Prisma.raw(`"${schemaName}"`);
let app, admin, db, base, schemaCreated;
const tokens = {};

async function post(path, body, username = 'dispatcher') {
  return request('POST', path, body, username);
}

function request(method, path, body, username = 'dispatcher') {
  return fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...(tokens[username] && { Authorization: `Bearer ${tokens[username]}` }),
    },
    body: JSON.stringify(body),
  });
}

async function expectStatus(response, status) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

function assign(id, start, end, technicianId = 'tech-1', username = 'dispatcher') {
  return post(`/work-orders/${id}/assign`, {
    technicianId, plannedStart: time(start), plannedEnd: time(end),
  }, username);
}

async function create(summary) {
  const workOrder = await expectStatus(await post('/work-orders', {
    summary, customerRef: summary, requiredSkillId: 'electrical', priority: 1,
    address: '10 Main Street', expectedMinutes: 60,
  }), 201);
  return workOrder.id;
}

before(async () => {
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL in .env before running the tests');
  const url = new URL(process.env.DATABASE_URL);
  admin = new PrismaClient();
  try {
    await admin.$connect();
  } catch (cause) {
    throw new Error('Cannot connect to PostgreSQL. Start the database with docker compose up -d db.', { cause });
  }
  await admin.$executeRaw`CREATE SCHEMA ${schema}`;
  schemaCreated = true;
  url.searchParams.set('schema', schemaName);
  process.env.DATABASE_URL = url.href;
  process.env.JWT_SECRET = 'local-integration-tests';

  const cli = join(dirname(require.resolve('prisma/package.json')), require('prisma/package.json').bin.prisma);
  execFileSync(process.execPath, [cli, 'migrate', 'deploy'], { stdio: 'inherit' });
  execFileSync(process.execPath, ['prisma/seed.cjs'], { stdio: 'inherit' });

  app = await NestFactory.create(AppModule, { logger: ['error'], abortOnError: false });
  db = app.get(PrismaClient);
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
  for (const username of ['dispatcher', 'technician', 'manager']) {
    const response = await post('/auth/login', { username, password: 'demo1234' }, username);
    tokens[username] = (await expectStatus(response, 200)).accessToken;
  }
});

after(async () => {
  try {
    await app?.close();
    await db?.$disconnect();
    if (schemaCreated) await admin.$executeRaw`DROP SCHEMA ${schema} CASCADE`;
  } finally {
    await admin?.$disconnect();
  }
});

test('11:00 boundary passes', async () => {
  const before = await orderSnapshot('boundary');
  assert.equal(before.status, 'PLANNED');
  assert.equal(before.assignments.length, 0);
  const order = await expectStatus(await assign('boundary', '11:00', '12:00'), 201);
  assert.equal(order.status, 'ASSIGNED');
  const after = await orderSnapshot('boundary');
  assert.equal(after.status, 'ASSIGNED');
  assert.equal(after.assignments[0].plannedStart.toISOString(), new Date(time('11:00')).toISOString());
  assert.deepEqual(after.events.map(({ action }) => action), ['ASSIGN']);
});

test('10:30 overlap fails', async () => {
  const before = await orderSnapshot('conflict');
  await expectStatus(await assign('conflict', '10:30', '11:30'), 409);
  assert.deepEqual(await orderSnapshot('conflict'), before);
});

test('after-shift slot fails', async () => {
  const before = await orderSnapshot('after-shift');
  const error = await expectStatus(await assign('after-shift', '17:30', '18:30'), 400);
  assert.match(error.message, /outside the shift/);
  assert.deepEqual(await orderSnapshot('after-shift'), before);
});

test('wrong skill fails in an otherwise free slot', async () => {
  const id = await create('Wrong skill');
  const before = await orderSnapshot(id);
  const query = new URLSearchParams({ skill: 'electrical', start: time('13:00'), end: time('14:00') });
  const eligible = await expectStatus(await request('GET', `/technicians?${query}`), 200);
  assert.deepEqual(eligible.map((row) => row.id), ['tech-1']);
  const error = await expectStatus(await assign(id, '13:00', '14:00', 'tech-2'), 400);
  assert.match(error.message, /required skill/);
  assert.deepEqual(await orderSnapshot(id), before);
});

test('exactly one of two parallel assignments wins', async () => {
  const ids = [await create('Race A'), await create('Race B')];
  const before = new Map(await Promise.all(ids.map(async (id) => [id, await orderSnapshot(id)])));
  const responses = await Promise.all(ids.map((id) => assign(id, '13:00', '14:00')));
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);
  await Promise.all(responses.map((response) => response.json()));
  const orders = await db.workOrder.findMany({ where: { id: { in: ids } }, include: { assignments: true, events: true } });
  const winner = orders.find((order) => order.id === ids[responses.findIndex((response) => response.status === 201)]);
  const loser = orders.find((order) => order.id !== winner.id);
  assert.equal(winner.assignments.length, 1);
  assert.equal(winner.status, 'ASSIGNED');
  assert.deepEqual(winner.events.map((event) => event.action), ['ASSIGN']);
  assert.equal(loser.assignments.length, 0);
  assert.deepEqual(loser.events, []);
  assert.deepEqual(loser, before.get(loser.id));
});

test('completion requires notes and positive whole minutes, and only the assigned technician can report it', async () => {
  await expectStatus(await post('/work-orders/booked/start', {}, 'technician'), 201);
  const before = await orderSnapshot('booked');
  const error = await expectStatus(await post('/work-orders/booked/complete', { actualMinutes: 25 }, 'technician'), 400);
  assert.match(error.message, /notes/);
  for (const actualMinutes of [undefined, 0, -1, 1.5, '25']) {
    const result = await expectStatus(await post('/work-orders/booked/complete', { notes: 'Test', actualMinutes }, 'technician'), 400);
    assert.match(result.message, /actualMinutes/);
  }
  tokens.blair = (await expectStatus(await post('/auth/login', { username: 'blair', password: 'demo1234' }), 200)).accessToken;
  await expectStatus(await post('/work-orders/booked/complete', { notes: 'Test', actualMinutes: 25 }, 'blair'), 403);
  await expectStatus(await request('GET', `/workload?date=${date}`, undefined, 'anonymous'), 401);
  assert.deepEqual(await orderSnapshot('booked'), before);
});

async function orderSnapshot(id) {
  return db.workOrder.findUniqueOrThrow({ where: { id }, include: { assignments: true, events: { orderBy: { id: 'asc' } } } });
}

test('short slots and duration increases that no longer fit are rejected without a write', async () => {
  const id = await create('Duration check');
  const initial = await orderSnapshot(id);
  const rejected = await expectStatus(await assign(id, '09:00', '09:15'), 400);
  assert.match(rejected.message, /at least 60 minutes/);
  const query = new URLSearchParams({ workOrderId: id, start: time('09:00'), end: time('09:15') });
  assert.deepEqual(await expectStatus(await request('GET', `/technicians?${query}`), 200), []);
  assert.deepEqual(await orderSnapshot(id), initial);

  await expectStatus(await assign(id, '09:00', '10:00'), 201);
  const booked = await orderSnapshot(id);
  await expectStatus(await post(`/work-orders/${id}/reschedule`, { technicianId: 'tech-1', plannedStart: time('09:00'), plannedEnd: time('09:15') }), 400);
  const fields = { ...initial, requiredSkillIds: ['electrical'], expectedMinutes: 90 };
  await expectStatus(await request('PATCH', `/work-orders/${id}`, fields), 409);
  assert.deepEqual(await orderSnapshot(id), booked);
  await expectStatus(await request('PATCH', `/work-orders/${id}`, { ...fields, releaseTeam: true }), 200);
  const released = await orderSnapshot(id);
  assert.equal(released.expectedMinutes, 90);
  assert.equal(released.status, 'PLANNED');
  assert.equal(released.assignments.length, 0);
});

test('in-progress work cannot be cancelled or rescheduled and retains its actual start and audit history', async () => {
  const before = await orderSnapshot('booked');
  assert.equal(before.status, 'IN_PROGRESS');
  assert.ok(before.assignments[0].actualStart);
  await expectStatus(await post('/work-orders/booked/cancel', {}), 409);
  await expectStatus(await post('/work-orders/booked/reschedule', { technicianId: 'tech-1', plannedStart: time('10:00'), plannedEnd: time('11:00') }), 409);
  assert.deepEqual(await orderSnapshot('booked'), before);
});

test('cancelling frees the booked slot', async () => {
  const original = await create('Original');
  const replacement = await create('Replacement');
  await expectStatus(await assign(original, '15:00', '16:00'), 201);
  const freeMinutes = async () => (await expectStatus(await request('GET', `/workload?date=${date}`), 200)).technicians.find(({ id }) => id === 'tech-1').freeMinutes;
  const beforeCancel = await orderSnapshot(original);
  const beforeFree = await freeMinutes();
  const beforeReplacement = await orderSnapshot(replacement);
  await expectStatus(await assign(replacement, '15:00', '16:00'), 409);
  assert.deepEqual(await orderSnapshot(replacement), beforeReplacement);
  await expectStatus(await post(`/work-orders/${original}/cancel`, {}), 201);
  const cancelled = await orderSnapshot(original);
  assert.equal(cancelled.status, 'CANCELLED');
  assert.deepEqual(cancelled.assignments, beforeCancel.assignments);
  assert.deepEqual(cancelled.events.map(({ action }) => action), ['ASSIGN', 'CANCEL']);
  assert.equal(await freeMinutes(), beforeFree + 60);
  await expectStatus(await assign(replacement, '15:00', '16:00'), 201);
  assert.equal(await freeMinutes(), beforeFree);
});

test('manager gets 403 when trying to assign', async () => {
  const id = await create('Role check');
  await expectStatus(await assign(id, '16:00', '17:00', 'tech-1', 'manager'), 403);
});

test('recurring hours allow bookings beyond the seeded date, including Saturday', async () => {
  const id = await create('Recurring shift');
  const slot = (day, start, end) => ({ technicianId: 'tech-1', plannedStart: `${day}T${start}:00Z`, plannedEnd: `${day}T${end}:00Z` });
  await expectStatus(await post(`/work-orders/${id}/assign`, slot('2026-12-24', '10:20', '11:20')), 201);
  await expectStatus(await post(`/work-orders/${id}/reschedule`, slot('2026-12-26', '16:00', '17:00')), 201);
  const headers = { Authorization: `Bearer ${tokens.dispatcher}` };
  const board = await expectStatus(await fetch(`${base}/workload?date=2026-12-26`, { headers }), 200);
  assert.equal(board.technicians.length, 4);
  assert.ok(board.technicians.every((row) => row.shiftMinutes === 480));
  assert.equal(board.technicians.find((row) => row.id === 'tech-1').freeMinutes, 420);
  const available = await expectStatus(await fetch(`${base}/technicians?skill=electrical&start=2026-12-26T09:00:00Z&end=2026-12-26T10:00:00Z`, { headers }), 200);
  assert.deepEqual(available.map((row) => row.id), ['tech-1']);
});

test('Sunday and slots starting before working hours are unavailable', async () => {
  const id = await create('Outside recurring hours');
  const headers = { Authorization: `Bearer ${tokens.dispatcher}` };
  for (const [day, start, end] of [['2026-12-27', '10:00', '11:00'], ['2026-12-28', '08:59', '10:00']]) {
    const plannedStart = `${day}T${start}:00Z`;
    const plannedEnd = `${day}T${end}:00Z`;
    await expectStatus(await post(`/work-orders/${id}/assign`, { technicianId: 'tech-1', plannedStart, plannedEnd }), 400);
    const available = await expectStatus(await fetch(`${base}/technicians?start=${plannedStart}&end=${plannedEnd}`, { headers }), 200);
    assert.deepEqual(available, []);
  }
  const board = await expectStatus(await fetch(`${base}/workload?date=2026-12-27`, { headers }), 200);
  assert.equal(board.technicians.length, 4);
  assert.ok(board.technicians.every((row) => row.shiftMinutes === 0 && row.freeSlots.length === 0));
});

test('manager can set, inspect, close and restore a daily shift without stranding open work', async () => {
  const sunday = '2027-01-03';
  const path = `/technicians/tech-1/shifts/${sunday}`;
  const shift = { start: '10:00', end: '12:00' };
  const options = (method, body) => request(method, path, body, 'manager');
  const persisted = () => db.shift.findUnique({ where: { technicianId_date: { technicianId: 'tech-1', date: new Date(sunday) } } });
  assert.deepEqual(await expectStatus(await options('GET'), 200), { shift: null, overridden: false });
  await expectStatus(await request('PATCH', path, shift), 403);
  await expectStatus(await options('PATCH', { start: '12:00', end: '11:00' }), 400);
  assert.equal(await persisted(), null);

  const custom = await expectStatus(await options('PATCH', shift), 200);
  const saved = await persisted();
  assert.equal(custom.overridden, true);
  assert.equal(saved.start.toISOString(), `${sunday}T10:00:00.000Z`);
  const id = await create('Sunday exception');
  const slot = { technicianId: 'tech-1', plannedStart: `${sunday}T10:00:00Z`, plannedEnd: `${sunday}T11:00:00Z` };
  const query = new URLSearchParams({ workOrderId: id, start: slot.plannedStart, end: slot.plannedEnd });
  const candidates = () => request('GET', `/technicians?${query}`);
  assert.deepEqual((await expectStatus(await candidates(), 200)).map(({ id }) => id), ['tech-1']);
  await expectStatus(await post(`/work-orders/${id}/assign`, slot), 201);
  await expectStatus(await options('PATCH', { dayOff: true }), 409);
  await expectStatus(await options('DELETE'), 409);
  assert.deepEqual(await persisted(), saved);

  const { technicians } = await expectStatus(await request('GET', `/workload?date=${sunday}`), 200);
  const alex = technicians.find(({ id }) => id === 'tech-1');
  assert.equal(alex.shiftMinutes, 120);
  assert.equal(alex.freeMinutes, 60);
  assert.deepEqual(alex.jobs.map(({ workOrderId }) => workOrderId), [id]);
  assert.ok(technicians.filter(({ id }) => id !== 'tech-1').every(({ shiftMinutes }) => shiftMinutes === 0));
  assert.deepEqual((await expectStatus(await candidates(), 200)).map(({ id }) => id), ['tech-1']);
  await expectStatus(await post(`/work-orders/${id}/cancel`, {}), 201);
  await expectStatus(await options('PATCH', { dayOff: true }), 200);
  assert.equal((await persisted()).dayOff, true);
  assert.deepEqual(await expectStatus(await candidates(), 200), []);
  assert.deepEqual(await expectStatus(await options('DELETE'), 200), { shift: null, overridden: false });
  assert.equal(await persisted(), null);
});

test('manager generates distinct credentials for matching names and deactivation blocks access', async () => {
  const profile = { name: 'Riley', skillIds: ['plumbing', 'electrical'] };
  await expectStatus(await post('/technicians', profile), 403);
  const [tech, duplicate] = await Promise.all([0, 1].map(async () => expectStatus(await post('/technicians', profile, 'manager'), 201)));
  const year = new Date().getUTCFullYear();
  assert.match(tech.publicId, new RegExp(`^RI-${year}-\\d{3,}$`));
  assert.match(duplicate.publicId, new RegExp(`^RI-${year}-\\d{3,}$`));
  assert.match(tech.initialPassword, /^[A-Za-z0-9_-]{24}$/);
  assert.notEqual(duplicate.id, tech.id);
  assert.notEqual(duplicate.publicId, tech.publicId);
  assert.notEqual(duplicate.initialPassword, tech.initialPassword);
  assert.deepEqual(tech.user, { username: tech.publicId });
  assert.deepEqual(tech.skills.map(({ id }) => id).sort(), profile.skillIds.toSorted());
  const login = { username: tech.publicId, password: tech.initialPassword };
  await expectStatus(await post('/auth/login', { ...login, password: duplicate.initialPassword }), 401);
  await expectStatus(await post('/auth/login', { username: 'tech-1', password: 'demo1234' }), 200);
  const alex = await db.technician.findUniqueOrThrow({ where: { id: 'tech-1' } });
  await expectStatus(await post('/auth/login', { username: alex.publicId.toLowerCase(), password: 'demo1234' }), 200);
  tokens.riley = (await expectStatus(await post('/auth/login', login), 200)).accessToken;
  await expectStatus(await request('DELETE', '/technicians/tech-1', undefined, 'manager'), 409);
  await expectStatus(await request('DELETE', `/technicians/${tech.id}`), 403);
  await expectStatus(await request('DELETE', `/technicians/${tech.id}`, undefined, 'manager'), 200);
  await expectStatus(await post('/auth/login', login), 401);
  await expectStatus(await request('GET', `/workload?date=${date}`, undefined, 'riley'), 401);
  const list = await expectStatus(await request('GET', '/technicians', undefined, 'manager'), 200);
  assert.ok(!list.some(({ id }) => id === tech.id));
  assert.ok(list.some(({ id }) => id === duplicate.id));
  assert.ok(list.every((item) => !('initialPassword' in item) && !('passwordHash' in item.user)));
  await expectStatus(await request('DELETE', `/technicians/${duplicate.id}`, undefined, 'manager'), 200);
});

test('manager can maintain a technician without losing history, changing credentials or reviving old tokens', async () => {
  const tech = await expectStatus(await post('/technicians', { name: 'Roster test', skillIds: ['electrical'] }, 'manager'), 201);
  const path = `/technicians/${tech.id}`;
  const edit = (body, role = 'manager') => request('PATCH', path, body, role);
  const persisted = () => db.technician.findUniqueOrThrow({ where: { id: tech.id }, include: { skills: { orderBy: { id: 'asc' } }, user: true } });
  const initial = await persisted();
  await expectStatus(await request('GET', '/technicians/roster'), 403);
  await expectStatus(await edit({ name: 'Not allowed' }, 'dispatcher'), 403);
  await expectStatus(await edit({ skillIds: [] }), 400);
  await expectStatus(await edit({ skillIds: ['unknown'] }), 400);
  await expectStatus(await edit({ active: 'false' }), 400);
  assert.deepEqual(await persisted(), initial);

  const credentials = { username: tech.publicId, password: tech.initialPassword };
  tokens.rosterOld = (await expectStatus(await post('/auth/login', credentials), 200)).accessToken;
  const id = await create('Roster maintenance booking');
  await expectStatus(await assign(id, '09:00', '10:00', tech.id), 201);
  const booking = await orderSnapshot(id);
  const updated = await expectStatus(await edit({ name: '  Updated roster name  ', skillIds: ['electrical', 'hvac'] }), 200);
  assert.equal(updated.name, 'Updated roster name');
  assert.equal(updated.publicId, tech.publicId);
  assert.ok(!('initialPassword' in updated));
  const saved = await persisted();
  assert.equal(saved.name, updated.name);
  assert.deepEqual(saved.skills.map(({ id }) => id), ['electrical', 'hvac']);
  assert.deepEqual(saved.user, initial.user);
  await expectStatus(await edit({ name: 'Do not save', skillIds: ['hvac'] }), 409);
  await expectStatus(await edit({ active: false }), 409);
  assert.deepEqual(await persisted(), saved);
  assert.deepEqual(await orderSnapshot(id), booking);

  await expectStatus(await post(`/work-orders/${id}/cancel`, {}), 201);
  const cancelled = await orderSnapshot(id);
  await expectStatus(await edit({ active: false, skillIds: ['hvac'] }), 200);
  const roster = await expectStatus(await request('GET', '/technicians/roster', undefined, 'manager'), 200);
  assert.equal(roster.find(({ id }) => id === tech.id).active, false);
  assert.equal(roster.find(({ id }) => id === tech.id).user, undefined);
  const candidates = await expectStatus(await request('GET', '/technicians'), 200);
  assert.ok(!candidates.some(({ id }) => id === tech.id));
  await expectStatus(await post('/auth/login', credentials), 401);
  await expectStatus(await request('GET', `/workload?date=${date}`, undefined, 'rosterOld'), 401);
  await expectStatus(await edit({ active: true }), 200);
  await expectStatus(await request('GET', `/workload?date=${date}`, undefined, 'rosterOld'), 401);
  tokens.rosterNew = (await expectStatus(await post('/auth/login', credentials), 200)).accessToken;
  await expectStatus(await request('GET', `/workload?date=${date}`, undefined, 'rosterNew'), 200);
  const restored = await persisted();
  assert.equal(restored.active, true);
  assert.equal(restored.publicId, initial.publicId);
  assert.deepEqual(restored.skills.map(({ id }) => id), ['hvac']);
  assert.deepEqual(restored.user, initial.user);
  assert.deepEqual(await orderSnapshot(id), cancelled);
  await expectStatus(await edit({ active: false }), 200);
});

test('concurrent roster and work-order edits cannot invalidate the booked team', async () => {
  const tech = await expectStatus(await post('/technicians', { name: 'Roster race', skillIds: ['electrical', 'plumbing'] }, 'manager'), 201);
  const id = await create('Roster race');
  await expectStatus(await assign(id, '09:00', '10:00', tech.id), 201);
  const before = await orderSnapshot(id);
  const [roster, order] = await Promise.all([
    request('PATCH', `/technicians/${tech.id}`, { skillIds: ['electrical'] }, 'manager'),
    request('PATCH', `/work-orders/${id}`, { ...before, requiredSkillIds: ['electrical', 'plumbing'], skillCounts: { electrical: 1, plumbing: 1 } }),
  ]);
  const responses = await Promise.all([roster.json(), order.json()]);
  assert.deepEqual([roster.status, order.status].sort(), [200, 409], JSON.stringify(responses));
  const current = await db.workOrder.findUniqueOrThrow({ where: { id }, include: { requiredSkills: true } });
  const saved = await db.technician.findUniqueOrThrow({ where: { id: tech.id }, include: { skills: true } });
  assert.equal(saved.skills.some(({ id }) => id === 'plumbing'), order.ok);
  assert.equal(current.requiredSkills.some(({ id }) => id === 'plumbing'), order.ok);
  const after = await orderSnapshot(id);
  assert.deepEqual(after.assignments, before.assignments);
  if (!order.ok) assert.deepEqual(after, before);
  await expectStatus(await post(`/work-orders/${id}/cancel`, {}), 201);
  await expectStatus(await request('DELETE', `/technicians/${tech.id}`, undefined, 'manager'), 200);
});

test('team stores reported actual minutes and incomplete reasons; only the last completion closes the order', async () => {
  const plumber = await expectStatus(await post('/technicians', { name: 'Morgan', skillIds: ['plumbing'] }, 'manager'), 201);
  const credentials = { username: plumber.id, password: plumber.initialPassword };
  tokens[credentials.username] = (await expectStatus(await post('/auth/login', credentials), 200)).accessToken;
  const fields = { customerRef: 'TEAM-001', summary: 'Two-skill job', requiredSkillIds: ['electrical'], priority: 1,
    address: '10 Main Street', expectedMinutes: 60 };
  const { id } = await expectStatus(await post('/work-orders', fields), 201);
  const update = { ...fields, summary: 'Edited team job', requiredSkillIds: ['electrical', 'plumbing'] };
  await expectStatus(await request('PATCH', `/work-orders/${id}`, update, 'manager'), 403);
  const edited = await expectStatus(await request('PATCH', `/work-orders/${id}`, update), 200);
  assert.equal(edited.summary, update.summary);
  assert.equal(edited.requiredSkills.length, 2);

  const eligible = await expectStatus(await request('GET', `/technicians?workOrderId=${id}`), 200);
  assert.deepEqual(eligible.map((member) => member.id), ['tech-1', 'tech-2', plumber.id]);
  const plannedStart = '2026-12-29T11:00:00Z';
  const plannedEnd = '2026-12-29T12:00:00Z';
  const assignTeam = (ids) => post(`/work-orders/${id}/assign`, { technicianIds: ids, plannedStart, plannedEnd });
  await expectStatus(await assignTeam(['tech-1']), 400);
  await expectStatus(await assignTeam(['tech-1', plumber.id, 'tech-3']), 400);
  const assigned = await expectStatus(await assignTeam(['tech-1', plumber.id]), 201);
  assert.equal(assigned.assignments.length, 2);
  await expectStatus(await request('DELETE', `/technicians/${plumber.id}`, undefined, 'manager'), 409);
  await expectStatus(await request('PATCH', `/work-orders/${id}`, { ...update, requiredSkillIds: ['hvac'] }), 409);
  const replacement = await create('Blocked by team');
  await expectStatus(await post(`/work-orders/${replacement}/assign`, { technicianIds: ['tech-1'], plannedStart, plannedEnd }), 409);

  const act = (action, body = {}, user = 'technician') => post(`/work-orders/${id}/${action}`, body, user);
  const backdate = (technicianId, minutes) => db.scheduleAssignment.update({
    where: { workOrderId_technicianId: { workOrderId: id, technicianId } },
    data: { actualStart: new Date(Date.now() - (minutes - 0.5) * 60_000) },
  });
  await expectStatus(await act('incomplete', { reason: 'Not started yet' }), 409);
  await expectStatus(await act('start'), 201);
  await backdate('tech-1', 12);
  const running = await orderSnapshot(id);
  await expectStatus(await act('incomplete', { reason: '   ' }), 400);
  await expectStatus(await act('incomplete', { reason: 'Not allowed' }, 'dispatcher'), 403);
  assert.deepEqual(await orderSnapshot(id), running);
  const incomplete = await expectStatus(await act('incomplete', { reason: 'Missing replacement part' }), 201);
  assert.equal(incomplete.workOrder.status, 'IN_PROGRESS');
  assert.equal(incomplete.incompleteReason, 'Missing replacement part');
  assert.equal(incomplete.actualMinutes, 12);
  const board = await expectStatus(await request('GET', '/workload?date=2026-12-29'), 200);
  assert.equal(board.technicians.find((row) => row.id === 'tech-1').jobs.find((job) => job.workOrderId === id).incompleteReason, incomplete.incompleteReason);
  await expectStatus(await act('complete', { notes: 'Must retry first', actualMinutes: 20 }), 409);

  await expectStatus(await act('start', {}, credentials.username), 201);
  await backdate(plumber.id, 5);
  const first = await expectStatus(await act('complete', { notes: 'Plumbing tested', actualMinutes: 50 }, credentials.username), 201);
  assert.equal(first.actualMinutes, 50);
  assert.equal(first.workOrder.status, 'IN_PROGRESS');

  const retry = await expectStatus(await act('start'), 201);
  assert.equal(retry.incompleteReason, null);
  assert.equal(retry.actualMinutes, 12);
  await backdate('tech-1', 20);
  const last = await expectStatus(await act('complete', { notes: 'Electrical tested', actualMinutes: 33 }), 201);
  assert.equal(last.workOrder.status, 'COMPLETED');
  assert.equal(last.actualMinutes, 45);
  await expectStatus(await act('complete', { notes: 'Already done', actualMinutes: 33 }), 409);
  await expectStatus(await request('DELETE', `/technicians/${plumber.id}`, undefined, 'manager'), 200);
  const history = await orderSnapshot(id);
  assert.deepEqual(history.assignments.map(({ actualMinutes }) => actualMinutes).sort(), [45, 50]);
  assert.ok(history.assignments.every((member) => member.plannedStart.toISOString() === '2026-12-29T11:00:00.000Z'));
  assert.ok(history.assignments.every((member) => member.actualStart && member.actualEnd > member.actualStart && member.notes));
  assert.deepEqual(history.events.filter(({ action }) => action === 'COMPLETE').map(({ newValue }) => newValue.completionMinutes).sort(), [33, 50]);
  assert.equal(history.events.find(({ action }) => action === 'INCOMPLETE').newValue.reason, 'Missing replacement part');
});

test('dispatcher can release a scheduled team while changing required skills', async () => {
  const { id } = await expectStatus(await post('/work-orders', {
    customerRef: 'REPLAN', summary: 'Change skill', requiredSkillIds: ['electrical'], priority: 1, address: '10 Main Street', expectedMinutes: 60,
  }), 201);
  await expectStatus(await post(`/work-orders/${id}/assign`, { technicianIds: ['tech-1'], plannedStart: '2026-12-30T11:00:00Z', plannedEnd: '2026-12-30T12:00:00Z' }), 201);
  const edited = await expectStatus(await request('PATCH', `/work-orders/${id}`, {
    customerRef: 'REPLAN', summary: 'Change skill', requiredSkillIds: ['plumbing'], priority: 1, address: '10 Main Street', expectedMinutes: 60, releaseTeam: true,
  }), 200);
  assert.equal(edited.status, 'PLANNED');
  assert.equal(await db.scheduleAssignment.count({ where: { workOrderId: id } }), 0);
  const edit = await db.scheduleEvent.findFirst({ where: { workOrderId: id, action: 'EDIT' } });
  assert.equal(edit.oldValue.team[0].technicianId, 'tech-1');
});

test('dispatcher lists all orders by added date and checks full or no daily availability', async () => {
  const fields = { customerRef: 'QUEUE', summary: 'Older low priority', requiredSkillIds: ['electrical'], priority: 1,
    address: 'Main Street', expectedMinutes: 60 };
  const createOrder = (data) => post('/work-orders', { ...fields, ...data }).then((response) => expectStatus(response, 201));
  const older = await createOrder({});
  const newer = await createOrder({ summary: 'Newer high priority', priority: 9, requiredSkillIds: ['electrical', 'plumbing'] });
  const unavailable = await createOrder({ summary: 'Long order', expectedMinutes: 481 });
  assert.ok(older.createdAt && newer.createdAt);
  const day = '2027-01-04';
  const workload = await expectStatus(await request('GET', `/workload?date=${day}`), 200);
  assert.ok(workload.unassigned.findIndex(({ id }) => id === older.id) < workload.unassigned.findIndex(({ id }) => id === newer.id));
  const availability = (id) => workload.unassigned.find((job) => job.id === id).availability;
  assert.equal(availability(older.id), 'full');
  assert.equal(availability(newer.id), 'full');
  assert.equal(availability(unavailable.id), 'none');
  assert.match(workload.unassigned.find(({ id }) => id === unavailable.id).reason, /long enough shared free slot/);
  assert.equal(workload.unassigned.find(({ id }) => id === unavailable.id).nextAvailableDate, null);
  await expectStatus(await request('GET', '/work-orders', undefined, 'technician'), 403);
  const orders = await expectStatus(await request('GET', '/work-orders'), 200);
  assert.ok(orders.some(({ status }) => status === 'COMPLETED'));
  assert.ok(orders.some(({ id, assignments }) => id === 'booked' && assignments[0].technician.name === 'Alex'));
  assert.ok(orders.findIndex(({ id }) => id === older.id) < orders.findIndex(({ id }) => id === newer.id));
});

test('staffing counts require distinct workers per skill and find the first shared day', async () => {
  const primary = await db.technician.findUniqueOrThrow({ where: { id: 'tech-1' } });
  const second = await expectStatus(await post('/technicians', { name: 'Robin', skillIds: ['electrical', 'plumbing'] }, 'manager'), 201);
  const monday = '2027-02-01';
  const tuesday = '2027-02-02';
  const sunday = '2027-01-31';
  for (const [id, start, end] of [[primary.id, '09:00', '12:00'], [second.id, '12:00', '17:00']]) {
    await expectStatus(await request('PATCH', `/technicians/${id}/shifts/${monday}`, { start, end }, 'manager'), 200);
  }
  const fields = { customerRef: 'STAFF', summary: 'Two electricians and plumbing', requiredSkillIds: ['electrical', 'plumbing'],
    skillCounts: { electrical: 2, plumbing: 1 }, priority: 1, address: 'Main Street', expectedMinutes: 60 };
  await expectStatus(await post('/work-orders', { ...fields, skillCounts: { electrical: 0, plumbing: 1 } }), 400);
  await expectStatus(await post('/work-orders', { ...fields, skillCounts: { electrical: 2 } }), 400);
  const order = await expectStatus(await post('/work-orders', fields), 201);
  assert.deepEqual(order.skillCounts, fields.skillCounts);
  const opening = async (date) => {
    const data = await expectStatus(await request('GET', `/workload?date=${date}`), 200);
    const job = data.unassigned.find(({ id }) => id === order.id);
    return [job.availability, job.nextAvailableDate];
  };
  assert.deepEqual(await opening(sunday), ['none', tuesday]);
  assert.deepEqual(await opening(monday), ['partial', tuesday]);
  assert.deepEqual(await opening(tuesday), ['full', tuesday]);
  const booking = (action, technicianIds) => post(`/work-orders/${order.id}/${action}`, { technicianIds,
    plannedStart: `${tuesday}T09:00:00Z`, plannedEnd: `${tuesday}T10:00:00Z` });
  const planned = await orderSnapshot(order.id);
  await expectStatus(await booking('assign', [second.id, second.publicId]), 400);
  assert.deepEqual(await orderSnapshot(order.id), planned);
  await expectStatus(await booking('assign', [primary.publicId, second.publicId]), 201);
  const assigned = await orderSnapshot(order.id);
  await expectStatus(await booking('reschedule', [second.publicId]), 400);
  await expectStatus(await request('PATCH', `/work-orders/${order.id}`, { ...fields, skillCounts: { electrical: 3, plumbing: 1 } }), 409);
  assert.deepEqual(await orderSnapshot(order.id), assigned);
  await expectStatus(await booking('reschedule', [primary.publicId, second.publicId]), 201);
});

test('removal retains the order and audit but releases the entire unstarted team and its slot', async () => {
  const team = ['tech-1', 'tech-2'];
  const { id } = await expectStatus(await post('/work-orders', { customerRef: 'REMOVE', summary: 'Release the team',
    requiredSkillIds: ['electrical', 'plumbing'], priority: 1, address: 'Main Street', expectedMinutes: 60 }), 201);
  const day = '2027-01-05';
  const slot = { technicianIds: team, plannedStart: `${day}T10:00:00Z`, plannedEnd: `${day}T11:00:00Z` };
  await expectStatus(await post(`/work-orders/${id}/assign`, slot), 201);
  const before = await orderSnapshot(id);
  await expectStatus(await request('DELETE', `/work-orders/${id}`, undefined, 'manager'), 403);
  assert.deepEqual(await orderSnapshot(id), before);

  await expectStatus(await request('DELETE', `/work-orders/${id}`), 200);
  const after = await orderSnapshot(id);
  assert.equal(after.status, 'REMOVED');
  assert.equal(after.assignments.length, 0);
  const audit = after.events.find(({ action }) => action === 'REMOVE');
  assert.deepEqual(audit.oldValue.team.map(({ technicianId }) => technicianId).sort(), team);
  assert.equal(audit.oldValue.team[0].plannedStart, new Date(slot.plannedStart).toISOString());
  const orders = await expectStatus(await request('GET', '/work-orders'), 200);
  assert.ok(orders.some((order) => order.id === id && order.status === 'REMOVED'));
  for (const role of ['dispatcher', 'technician']) {
    const board = await expectStatus(await request('GET', `/workload?date=${day}`, undefined, role), 200);
    assert.ok(board.technicians.every((member) => member.jobs.every(({ workOrderId }) => workOrderId !== id)));
    assert.equal(board.technicians.find(({ id }) => id === 'tech-1').freeMinutes, 480);
  }
  const replacement = await create('Rebook released slot');
  await expectStatus(await post(`/work-orders/${replacement}/assign`, { ...slot, technicianIds: ['tech-1'] }), 201);
  const started = await orderSnapshot('booked');
  await expectStatus(await request('DELETE', '/work-orders/booked'), 409);
  assert.deepEqual(await orderSnapshot('booked'), started);
  const unassigned = await create('Remove before assignment');
  await expectStatus(await request('DELETE', `/work-orders/${unassigned}`), 200);
  assert.equal((await orderSnapshot(unassigned)).status, 'REMOVED');
});

test('manager work history spans dates and keeps former bookings without including unrelated work', async () => {
  const path = '/technicians/tech-1/work-history';
  await expectStatus(await request('GET', path, undefined, 'technician'), 403);
  await expectStatus(await request('GET', path), 403);
  await expectStatus(await request('GET', '/technicians/unknown/work-history', undefined, 'manager'), 404);
  const teammate = await expectStatus(await post('/technicians', { name: 'Morgan', skillIds: ['electrical'] }, 'manager'), 201);
  const moved = await create('Moved to another technician');
  const cancelled = await create('Cancelled future work');
  const removed = await create('Removed future work');
  const unrelated = await create('Booked only for Morgan');
  const slot = (date, technicianId = 'tech-1') => ({ technicianId,
    plannedStart: `${date}T09:00:00Z`, plannedEnd: `${date}T10:00:00Z` });
  await expectStatus(await post(`/work-orders/${moved}/assign`, slot('2027-02-08')), 201);
  await expectStatus(await post(`/work-orders/${moved}/reschedule`, slot('2027-02-09', teammate.id)), 201);
  await expectStatus(await post(`/work-orders/${cancelled}/assign`, slot('2027-02-10')), 201);
  await expectStatus(await post(`/work-orders/${cancelled}/cancel`, {}), 201);
  await expectStatus(await post(`/work-orders/${removed}/assign`, slot('2027-02-11')), 201);
  await expectStatus(await request('DELETE', `/work-orders/${removed}`), 200);
  await expectStatus(await post(`/work-orders/${unrelated}/assign`, slot('2027-02-11', teammate.id)), 201);
  const history = await expectStatus(await request('GET', path, undefined, 'manager'), 200);
  assert.deepEqual(history.slice(0, 3).map(({ workOrder, former, plannedStart }) => [workOrder.id, workOrder.status, former, plannedStart.slice(0, 10)]), [
    [removed, 'REMOVED', true, '2027-02-11'], [cancelled, 'CANCELLED', false, '2027-02-10'], [moved, 'ASSIGNED', true, '2027-02-08'],
  ]);
  assert.ok(history.some(({ workOrder }) => workOrder.id === 'booked'));
  assert.ok(!history.some(({ workOrder }) => workOrder.id === unrelated));
});
