import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException,
  Delete, Get, Header, NotFoundException, Param, Patch, Post, Query, Req, UseGuards,
} from '@nestjs/common';
import { Prisma, PrismaClient, ScheduleAssignment, Status } from '@prisma/client';
import { AuthGuard, AuthUser, hashPassword, Roles } from './auth';
import { randomBytes } from 'node:crypto';

function text(value: unknown, field: string) {
  if (typeof value !== 'string' || !value.trim()) throw new BadRequestException(`${field} is required`);
  return value.trim();
}

function integer(value: unknown, field: string, min = -2147483648) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > 2147483647) {
    throw new BadRequestException(`${field} must be ${min === 1 ? 'a positive' : 'an'} integer`);
  }
  return value;
}

function ids(value: unknown, field: string) {
  if (!Array.isArray(value) || !value.length) throw new BadRequestException(`Select at least one ${field}`);
  return [...new Set(value.map((id) => text(id, field)))];
}

function day(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new BadRequestException('Use a date in YYYY-MM-DD format');
  }
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== value) {
    throw new BadRequestException('Invalid date');
  }
  return date;
}

function slot(start: unknown, end: unknown) {
  function parse(value: unknown) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
      throw new BadRequestException('Use ISO timestamps with a time zone for start and end');
    }
    day(value.slice(0, 10));
    const parsed = new Date(value);
    if (!Number.isFinite(+parsed)) throw new BadRequestException('Invalid timestamp');
    return parsed;
  }
  const plannedStart = parse(start);
  const plannedEnd = parse(end);
  if (plannedStart >= plannedEnd) throw new BadRequestException('Start must be before end');
  return { plannedStart, plannedEnd };
}

function overlap(start: Date, end: Date) {
  return { plannedStart: { lt: end }, plannedEnd: { gt: start } };
}

const hourMs = 3_600_000;
const dayMs = 24 * hourMs;
const minuteMs = 60_000;

function midnightUtc(date: Date) {
  return new Date(new Date(date).setUTCHours(0, 0, 0, 0));
}

type ShiftWindow = { start: Date; end: Date };

function workingShift(date: Date, override?: ShiftWindow & { dayOff: boolean }) {
  if (override) return override.dayOff ? null : { start: override.start, end: override.end };
  if (date.getUTCDay() === 0) return null;
  const midnight = +midnightUtc(date);
  return { start: new Date(midnight + 9 * hourMs), end: new Date(midnight + 17 * hourMs) };
}

function containsSlot(shift: ShiftWindow | null, start: Date, end: Date) {
  return shift !== null && shift.start <= start && end <= shift.end;
}

function shiftTime(date: Date, value: unknown) {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new BadRequestException('Use HH:MM UTC for shift times');
  }
  return new Date(`${date.toISOString().slice(0, 10)}T${value}:00Z`);
}

function assignmentValue(assignment: Pick<ScheduleAssignment, 'technicianId' | 'plannedStart' | 'plannedEnd'>) {
  const { technicianId, plannedStart, plannedEnd } = assignment;
  return { technicianId, plannedStart: plannedStart.toISOString(), plannedEnd: plannedEnd.toISOString() };
}

type TeamMember = { skills: { id: string }[] };
type Requirements = { requiredSkills: { id: string }[]; skillCounts: Prisma.JsonValue };

function requirements(order: Requirements) {
  const counts = order.skillCounts as Record<string, number>;
  return order.requiredSkills.map(({ id }) => ({ id, count: Object.hasOwn(counts, id) ? counts[id] : 1 }));
}

function coversSkills(order: Requirements, team: TeamMember[]) {
  return requirements(order).every(({ id, count }) =>
    team.filter((tech) => tech.skills.some((skill) => skill.id === id)).length >= count);
}

function contributes(order: Requirements, tech: TeamMember) {
  return tech.skills.some(({ id }) => order.requiredSkills.some((skill) => skill.id === id));
}

function skillCounts(value: unknown, ids: string[]) {
  if (value === undefined) return Object.fromEntries(ids.map((id) => [id, 1]));
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestException('skillCounts must map each required skill to its technician count');
  }
  const counts = value as Record<string, unknown>;
  if (Object.keys(counts).length !== ids.length || ids.some((id) => !Object.hasOwn(counts, id))) {
    throw new BadRequestException('Enter a technician count for each required skill');
  }
  return Object.fromEntries(ids.map((id) => [id, integer(counts[id], `Technicians needed for ${id}`, 1)]));
}

const searchDays = 30;

function freeTime(date: Date, shift: ShiftWindow | null, jobs: { plannedStart: Date; plannedEnd: Date }[]) {
  const freeSlots: ShiftWindow[] = [];
  if (!shift) return freeSlots;
  const end = Math.min(+date + dayMs, +shift.end);
  let cursor = Math.max(+date, +shift.start);
  for (const job of jobs) {
    if (+job.plannedEnd <= cursor) continue;
    if (+job.plannedStart >= end) break;
    if (+job.plannedStart > cursor) freeSlots.push({ start: new Date(cursor), end: job.plannedStart });
    cursor = Math.min(end, +job.plannedEnd);
  }
  if (cursor < end) freeSlots.push({ start: new Date(cursor), end: new Date(end) });
  return freeSlots;
}

function dailyAvailability(order: Requirements & { expectedMinutes: number }, roster: (TeamMember & { freeSlots: ShiftWindow[] })[]) {
  const duration = order.expectedMinutes * minuteMs;
  const candidates = roster.filter((tech) => contributes(order, tech)).map((tech) => ({
    ...tech, freeSlots: tech.freeSlots.filter(({ start, end }) => +end - +start >= duration),
  })).filter((tech) => tech.freeSlots.length > 0);
  if (!candidates.length) return 'none';
  // If a whole team fits, its first possible start is a free-interval start for one member.
  for (const tech of candidates) for (const { start } of tech.freeSlots) {
    const available = candidates.filter((member) => member.freeSlots.some((slot) => slot.start <= start && +slot.end >= +start + duration));
    if (coversSkills(order, available)) return 'full';
  }
  return 'partial';
}

async function lockedOrder(tx: Prisma.TransactionClient, id: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "WorkOrder" WHERE "id" = ${id} FOR UPDATE`;
  if (!rows.length) throw new NotFoundException('Work order not found');
  return tx.workOrder.findUniqueOrThrow({ where: { id }, include: { assignments: true, requiredSkills: true } });
}

async function lockTechnicians(tx: Prisma.TransactionClient, ids: string[]) {
  if (!ids.length) return;
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Technician"
    WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`;
  if (rows.length !== ids.length) throw new NotFoundException('Technician not found');
}

@Controller()
@UseGuards(AuthGuard)
export class ScheduleController {
  constructor(private readonly db: PrismaClient) {}

  @Get('skills')
  @Roles('DISPATCHER', 'MANAGER')
  skills() {
    return this.db.skill.findMany({ orderBy: { name: 'asc' } });
  }

  private async requiredSkills(db: Prisma.TransactionClient, value: unknown) {
    const skillIds = ids(value, 'skill');
    const skills = await db.skill.findMany({ where: { id: { in: skillIds } } });
    if (skills.length !== skillIds.length) throw new BadRequestException('Unknown skill');
    return skills;
  }

  @Get('technicians')
  @Roles('DISPATCHER', 'MANAGER')
  async technicians(@Query('skill') skill?: string, @Query('start') start?: string, @Query('end') end?: string,
    @Query('workOrderId') workOrderId?: string) {
    if (skill !== undefined && typeof skill !== 'string') throw new BadRequestException('Use a single skill');
    if (workOrderId !== undefined && typeof workOrderId !== 'string') throw new BadRequestException('Use a single work order');
    const window = start !== undefined || end !== undefined ? slot(start, end) : undefined;
    const order = workOrderId ? await this.db.workOrder.findUnique({ where: { id: workOrderId }, include: { requiredSkills: true } }) : null;
    if (workOrderId && !order) throw new NotFoundException('Work order not found');
    if (window && order && +window.plannedEnd - +window.plannedStart < order.expectedMinutes * minuteMs) return [];
    const date = window ? midnightUtc(window.plannedStart) : undefined;
    const candidates = await this.db.technician.findMany({
      where: {
        active: true,
        AND: [
          ...(skill ? [{ skills: { some: { OR: [{ id: skill }, { name: { equals: skill, mode: 'insensitive' as const } }] } } }] : []),
          ...(order ? [{ skills: { some: { id: { in: order.requiredSkills.map(({ id }) => id) } } } }] : []),
        ],
        ...(window && {
          assignments: { none: {
            ...overlap(window.plannedStart, window.plannedEnd), workOrder: { status: { not: 'CANCELLED' } },
            ...(workOrderId && { workOrderId: { not: workOrderId } }),
          } },
        }),
      },
      include: { skills: true, user: { select: { username: true } }, shifts: date ? { where: { date } } : false },
      orderBy: { name: 'asc' },
    });
    return candidates.filter(({ shifts }) => !window || containsSlot(workingShift(date!, shifts[0]), window.plannedStart, window.plannedEnd))
      .map(({ shifts, ...tech }) => tech);
  }

  @Get('technicians/roster')
  @Roles('MANAGER')
  roster() {
    return this.db.technician.findMany({ include: { skills: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
  }

  @Post('technicians')
  @Roles('MANAGER')
  @Header('Cache-Control', 'no-store')
  async addTechnician(@Body() body: Record<string, unknown> = {}) {
    const name = text(body.name, 'name');
    const skills = await this.requiredSkills(this.db, body.skillIds);
    const password = randomBytes(18).toString('base64url');
    const passwordHash = hashPassword(password);
    return this.db.$transaction(async (tx) => {
      const technician = await tx.technician.create({ data: { name, skills: { connect: skills.map(({ id }) => ({ id })) } },
        include: { skills: true } });
      const user = await tx.user.create({ data: { username: technician.publicId, technicianId: technician.id, role: 'TECHNICIAN', passwordHash },
        select: { username: true } });
      return { ...technician, user, initialPassword: password };
    });
  }

  @Delete('technicians/:id')
  @Roles('MANAGER')
  deactivateTechnician(@Param('id') id: string) {
    return this.changeTechnician(id, { active: false });
  }

  @Patch('technicians/:id')
  @Roles('MANAGER')
  editTechnician(@Param('id') id: string, @Body() body: Record<string, unknown> = {}) {
    const { name, active, skillIds } = body;
    if (active !== undefined && typeof active !== 'boolean') throw new BadRequestException('active must be a boolean');
    if (name === undefined && active === undefined && skillIds === undefined) {
      throw new BadRequestException('Provide a name, skill list or active status');
    }
    return this.changeTechnician(id, { name: name === undefined ? undefined : text(name, 'name'), active, skillIds });
  }

  private changeTechnician(id: string, { name, active, skillIds }: { name?: string; active?: boolean; skillIds?: unknown }) {
    return this.db.$transaction(async (tx) => {
      await lockTechnicians(tx, [id]);
      const technician = await tx.technician.findUniqueOrThrow({ where: { id }, include: { skills: true } });
      const skills = skillIds === undefined ? undefined : await this.requiredSkills(tx, skillIds);
      const lostSkills = skills ? technician.skills.filter(({ id }) => !skills.some((skill) => skill.id === id)).map(({ id }) => id) : [];
      const deactivating = active === false && technician.active;
      if (deactivating || lostSkills.length) {
        const open = await tx.scheduleAssignment.findFirst({ where: { technicianId: id, workOrder: {
          status: { in: ['ASSIGNED', 'IN_PROGRESS'] },
          ...(!deactivating && { requiredSkills: { some: { id: { in: lostSkills } } } }),
        } } });
        if (open) throw new ConflictException(deactivating
          ? 'Reassign, cancel, or finish this technician’s open work before deactivating them'
          : 'Cannot remove a skill required by this technician’s open work. Reassign, cancel, or finish it first.');
      }
      return tx.technician.update({ where: { id }, data: { name, active,
        ...(skills && { skills: { set: skills.map(({ id }) => ({ id })) } }),
        ...(deactivating && { sessionVersion: { increment: 1 } }),
      }, include: { skills: true } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  @Get('technicians/:id/work-history')
  @Roles('MANAGER')
  async technicianWorkHistory(@Param('id') id: string) {
    const tech = await this.db.technician.findUnique({ where: { id }, select: { id: true } });
    if (!tech) throw new NotFoundException('Technician not found');
    const previousTeam: Prisma.ScheduleEventWhereInput = { OR: [
      { action: 'RESCHEDULE', oldValue: { array_contains: [{ technicianId: id }] } },
      { action: { in: ['EDIT', 'REMOVE'] }, oldValue: { path: ['team'], array_contains: [{ technicianId: id }] } },
    ] };
    const orders = await this.db.workOrder.findMany({
      where: { OR: [{ assignments: { some: { technicianId: id } } }, { events: { some: previousTeam } }] },
      select: { id: true, summary: true, customerRef: true, status: true,
        assignments: { where: { technicianId: id }, select: { plannedStart: true, plannedEnd: true, actualStart: true,
          actualEnd: true, actualMinutes: true, incompleteReason: true } },
        events: { where: previousTeam, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1, select: { oldValue: true } },
      },
    });
    return orders.flatMap(({ assignments, events, ...workOrder }) => {
      if (assignments[0]) return [{ ...assignments[0], workOrder, former: false }];
      const prior = events[0]?.oldValue;
      const team = Array.isArray(prior) ? prior : prior && typeof prior === 'object' ? prior.team : null;
      const booking = Array.isArray(team) ? team.find((member): member is { technicianId: string; plannedStart: string; plannedEnd: string } =>
        member !== null && typeof member === 'object' && !Array.isArray(member) && member.technicianId === id &&
        typeof member.plannedStart === 'string' && typeof member.plannedEnd === 'string') : undefined;
      return booking ? [{ workOrder, former: true, plannedStart: new Date(booking.plannedStart), plannedEnd: new Date(booking.plannedEnd),
        actualStart: null, actualEnd: null, actualMinutes: null, incompleteReason: null }] : [];
    }).sort((a, b) => +b.plannedStart - +a.plannedStart || a.workOrder.id.localeCompare(b.workOrder.id));
  }

  @Get('technicians/:id/shifts/:date')
  @Roles('MANAGER')
  async dailyShift(@Param('id') id: string, @Param('date') value: string) {
    const date = day(value);
    const tech = await this.db.technician.findFirst({ where: { id, active: true }, include: { shifts: { where: { date } } } });
    if (!tech) throw new NotFoundException('Active technician not found');
    const override = tech.shifts[0];
    return { shift: workingShift(date, override), overridden: !!override };
  }

  @Patch('technicians/:id/shifts/:date')
  @Roles('MANAGER')
  setDailyShift(@Param('id') id: string, @Param('date') value: string, @Body() body: Record<string, unknown> = {}) {
    const date = day(value);
    const dayOff = body.dayOff === true;
    const start = dayOff ? date : shiftTime(date, body.start);
    const end = dayOff ? date : shiftTime(date, body.end);
    if (!dayOff && start >= end) throw new BadRequestException('Shift start must be before end');
    return this.changeDailyShift(id, date, { dayOff, start, end });
  }

  @Delete('technicians/:id/shifts/:date')
  @Roles('MANAGER')
  resetDailyShift(@Param('id') id: string, @Param('date') value: string) {
    return this.changeDailyShift(id, day(value));
  }

  private changeDailyShift(technicianId: string, date: Date, override?: ShiftWindow & { dayOff: boolean }) {
    return this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ active: boolean }[]>`SELECT "active" FROM "Technician" WHERE "id" = ${technicianId} FOR UPDATE`;
      if (!rows[0]?.active) throw new NotFoundException('Active technician not found');
      const shift = workingShift(date, override);
      const open = await tx.scheduleAssignment.findMany({ where: {
        technicianId, ...overlap(date, new Date(+date + dayMs)), workOrder: { status: { in: ['ASSIGNED', 'IN_PROGRESS'] } },
      } });
      if (open.some(({ plannedStart, plannedEnd }) => !containsSlot(shift, plannedStart, plannedEnd))) {
        throw new ConflictException('Change would leave an open booking outside the shift');
      }
      if (override) {
        await tx.shift.upsert({ where: { technicianId_date: { technicianId, date } },
          create: { technicianId, date, ...override }, update: override });
      } else {
        await tx.shift.deleteMany({ where: { technicianId, date } });
      }
      return { shift, overridden: !!override };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  private orderFields(body: Record<string, unknown>) {
    return {
      customerRef: text(body.customerRef, 'customerRef'), summary: text(body.summary, 'summary'),
      priority: integer(body.priority, 'priority'), address: text(body.address, 'address'),
      expectedMinutes: integer(body.expectedMinutes, 'expectedMinutes', 1),
    };
  }

  @Get('work-orders')
  @Roles('DISPATCHER')
  orders() {
    return this.db.workOrder.findMany({
      orderBy: [{ createdAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
      include: { requiredSkills: true, assignments: { orderBy: { technicianId: 'asc' },
        include: { technician: { select: { name: true, publicId: true } } } } },
    });
  }

  @Post('work-orders')
  @Roles('DISPATCHER')
  async create(@Body() body: Record<string, unknown> = {}) {
    const data = this.orderFields(body);
    const skills = await this.requiredSkills(this.db, body.requiredSkillIds ?? [body.requiredSkillId]);
    return this.db.workOrder.create({
      data: { ...data, skillCounts: skillCounts(body.skillCounts, skills.map(({ id }) => id)),
        requiredSkills: { connect: skills.map(({ id }) => ({ id })) } }, include: { requiredSkills: true },
    });
  }

  @Patch('work-orders/:id')
  @Roles('DISPATCHER')
  update(@Param('id') id: string, @Body() body: Record<string, unknown> = {}) {
    const data = this.orderFields(body);
    return this.db.$transaction(async (tx) => {
      const order = await lockedOrder(tx, id);
      if (order.status !== 'PLANNED' && order.status !== 'ASSIGNED') {
        throw new ConflictException('Only planned or assigned orders can be edited');
      }
      const skills = await this.requiredSkills(tx, body.requiredSkillIds);
      const requiredSkillIds = skills.map(({ id }) => id);
      const counts = body.skillCounts === undefined
        ? Object.fromEntries(requiredSkillIds.map((id) => [id, requirements(order).find((skill) => skill.id === id)?.count ?? 1]))
        : skillCounts(body.skillCounts, requiredSkillIds);
      const required = { requiredSkills: skills, skillCounts: counts };
      const releaseTeam = order.status === 'ASSIGNED' && body.releaseTeam === true;
      if (releaseTeam) {
        await tx.scheduleAssignment.deleteMany({ where: { workOrderId: id } });
      } else if (order.status === 'ASSIGNED') {
        const teamIds = order.assignments.map(({ technicianId }) => technicianId);
        await lockTechnicians(tx, teamIds);
        const team = await tx.technician.findMany({ where: { id: { in: teamIds } }, include: { skills: true } });
        if (!coversSkills(required, team) || !team.every((tech) => contributes(required, tech))) {
          throw new ConflictException('The current team does not match these skills or staffing counts. Release the team when saving to book a new one.');
        }
        if (order.assignments.some(({ plannedStart, plannedEnd }) => +plannedEnd - +plannedStart < data.expectedMinutes * minuteMs)) {
          throw new ConflictException('The existing slot is too short. Reschedule or release the team before increasing the duration.');
        }
      }
      const oldFields = this.orderFields(order);
      return tx.workOrder.update({ where: { id }, data: {
        ...data, skillCounts: counts, requiredSkills: { set: skills.map(({ id }) => ({ id })) }, version: { increment: 1 },
        ...(releaseTeam && { status: 'PLANNED' }),
        events: { create: { action: 'EDIT', oldValue: { ...oldFields, skillCounts: order.skillCounts as Prisma.InputJsonValue, requiredSkillIds: order.requiredSkills.map(({ id }) => id),
          ...(releaseTeam && { status: order.status, team: order.assignments.map(assignmentValue) }) },
          newValue: { ...data, requiredSkillIds, skillCounts: counts, ...(releaseTeam && { status: 'PLANNED', team: [] }) } } },
      }, include: { requiredSkills: true } });
    });
  }

  @Post('work-orders/:id/assign')
  @Roles('DISPATCHER')
  assign(@Param('id') id: string, @Body() body: Record<string, unknown> = {}) {
    return this.schedule(id, body, 'ASSIGN');
  }

  @Post('work-orders/:id/reschedule')
  @Roles('DISPATCHER')
  reschedule(@Param('id') id: string, @Body() body: Record<string, unknown> = {}) {
    return this.schedule(id, body, 'RESCHEDULE');
  }

  private schedule(id: string, body: Record<string, unknown>, action: 'ASSIGN' | 'RESCHEDULE') {
    const selections = ids(body.technicianIds ?? [body.technicianId], 'technician');
    const { plannedStart, plannedEnd } = slot(body.plannedStart, body.plannedEnd);
    return this.db.$transaction(async (tx) => {
      const order = await lockedOrder(tx, id);
      if (order.status !== (action === 'ASSIGN' ? 'PLANNED' : 'ASSIGNED')) {
        throw new ConflictException(action === 'ASSIGN' ? 'Job must be planned' : 'Only assigned jobs can be rescheduled');
      }
      if (+plannedEnd - +plannedStart < order.expectedMinutes * minuteMs) {
        throw new BadRequestException(`Planned slot must be at least ${order.expectedMinutes} minutes`);
      }

      const identities = await tx.technician.findMany({ where: { OR: [{ id: { in: selections } },
        { publicId: { in: selections.map((value) => value.toUpperCase()) } }] }, select: { id: true, publicId: true } });
      if (selections.some((value) => !identities.some((tech) => value === tech.id || value.toUpperCase() === tech.publicId))) {
        throw new NotFoundException('Technician not found');
      }
      const technicianIds = identities.map(({ id }) => id);
      await lockTechnicians(tx, technicianIds);
      const date = midnightUtc(plannedStart);
      const team = await tx.technician.findMany({
        where: { id: { in: technicianIds } },
        include: { skills: true, shifts: { where: { date } } },
      });
      if (team.some((tech) => !tech.active)) throw new BadRequestException('A technician is inactive');
      if (!coversSkills(order, team) || !team.every((tech) => contributes(order, tech))) {
        throw new BadRequestException('The team must meet every required skill and staffing count; each technician must contribute a required skill');
      }
      if (team.some(({ shifts }) => !containsSlot(workingShift(date, shifts[0]), plannedStart, plannedEnd))) {
        throw new BadRequestException('Slot is outside the shift for one or more technicians');
      }
      if (await tx.scheduleAssignment.findFirst({ where: {
        technicianId: { in: technicianIds }, workOrderId: { not: id }, ...overlap(plannedStart, plannedEnd),
        workOrder: { status: { not: 'CANCELLED' } },
      } })) {
        throw new ConflictException('Slot overlaps an existing job');
      }

      const assignments = technicianIds.map((technicianId) => ({ workOrderId: id, technicianId, plannedStart, plannedEnd }));
      if (action === 'RESCHEDULE') await tx.scheduleAssignment.deleteMany({ where: { workOrderId: id } });
      await tx.scheduleAssignment.createMany({ data: assignments });
      return tx.workOrder.update({
        where: { id },
        data: {
          status: 'ASSIGNED', version: { increment: 1 },
          events: { create: {
            action, oldValue: order.assignments.length ? order.assignments.map(assignmentValue) : undefined,
            newValue: assignments.map(assignmentValue),
          } },
        },
        include: { assignments: true },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  @Post('work-orders/:id/cancel')
  @Roles('DISPATCHER')
  cancel(@Param('id') id: string) {
    return this.db.$transaction(async (tx) => {
      const order = await lockedOrder(tx, id);
      if (order.status !== 'PLANNED' && order.status !== 'ASSIGNED') {
        throw new ConflictException('Only planned or assigned jobs can be cancelled');
      }
      // Keep the planned slot for display, but cancelled jobs never block it.
      return tx.workOrder.update({
        where: { id },
        data: {
          status: 'CANCELLED', version: { increment: 1 },
          events: { create: { action: 'CANCEL', oldValue: { status: order.status }, newValue: { status: 'CANCELLED' } } },
        },
      });
    });
  }

  @Delete('work-orders/:id')
  @Roles('DISPATCHER')
  removeOrder(@Param('id') id: string) {
    return this.db.$transaction(async (tx) => {
      const order = await lockedOrder(tx, id);
      if (order.status !== 'PLANNED' && order.status !== 'ASSIGNED') {
        throw new ConflictException('Only planned or assigned jobs can be removed');
      }
      if (order.assignments.length) await tx.scheduleAssignment.deleteMany({ where: { workOrderId: id } });
      return tx.workOrder.update({
        where: { id },
        data: { status: 'REMOVED', version: { increment: 1 }, events: { create: {
          action: 'REMOVE', oldValue: { status: order.status, team: order.assignments.map(assignmentValue) },
          newValue: { status: 'REMOVED', team: [] },
        } } },
      });
    });
  }

  @Post('work-orders/:id/start')
  @Roles('TECHNICIAN')
  start(@Param('id') id: string, @Req() request: { user: AuthUser }) {
    return this.progress(id, request.user, 'START');
  }

  @Post('work-orders/:id/complete')
  @Roles('TECHNICIAN')
  complete(@Param('id') id: string, @Req() request: { user: AuthUser }, @Body() body: Record<string, unknown> = {}) {
    return this.progress(id, request.user, 'COMPLETE', text(body.notes, 'notes'), integer(body.actualMinutes, 'actualMinutes', 1));
  }

  @Post('work-orders/:id/incomplete')
  @Roles('TECHNICIAN')
  incomplete(@Param('id') id: string, @Req() request: { user: AuthUser }, @Body() body: Record<string, unknown> = {}) {
    return this.progress(id, request.user, 'INCOMPLETE', text(body.reason, 'reason'));
  }

  private progress(id: string, user: AuthUser, action: 'START' | 'COMPLETE' | 'INCOMPLETE', detail?: string, completionMinutes?: number) {
    return this.db.$transaction(async (tx) => {
      const order = await lockedOrder(tx, id);
      const member = order.assignments.find((assignment) => assignment.technicianId === user.technicianId);
      if (!member) throw new ForbiddenException();
      const canStart = member.actualStart === null || member.incompleteReason !== null;
      const running = member.actualStart !== null && member.actualEnd === null;
      if ((order.status !== 'ASSIGNED' && order.status !== 'IN_PROGRESS') || (action === 'START' ? !canStart : !running)) {
        throw new ConflictException('Invalid job status for this action');
      }
      const now = new Date();
      const actual = action === 'START'
        ? { actualStart: now, actualEnd: null, incompleteReason: null }
        : {
            actualEnd: now,
            actualMinutes: integer((member.actualMinutes ?? 0) + (completionMinutes ?? Math.max(1, Math.ceil((+now - +member.actualStart!) / minuteMs))), 'total actualMinutes', 1),
            ...(action === 'COMPLETE' ? { notes: detail } : { incompleteReason: detail }),
          };
      const assignment = await tx.scheduleAssignment.update({
        where: { workOrderId_technicianId: { workOrderId: id, technicianId: member.technicianId } }, data: actual,
      });
      const completed = action === 'COMPLETE' && order.assignments.every((other) =>
        other.technicianId === member.technicianId || (other.actualEnd !== null && other.incompleteReason === null));
      const status: Status = completed ? 'COMPLETED' : 'IN_PROGRESS';
      const workOrder = await tx.workOrder.update({
        where: { id },
        data: {
          status, version: { increment: 1 },
          events: { create: { action, oldValue: { status: order.status },
             newValue: { status, technicianId: member.technicianId, at: now.toISOString(),
                ...(action !== 'START' && { actualStart: member.actualStart!.toISOString(), actualMinutes: assignment.actualMinutes }),
                ...(action === 'COMPLETE' && { completionMinutes }),
               ...(action === 'INCOMPLETE' && { reason: assignment.incompleteReason }) } } },
        },
      });
      return { ...assignment, workOrder };
    });
  }

  @Get('workload')
  @Roles('DISPATCHER', 'TECHNICIAN', 'MANAGER')
  async workload(@Query('date') date: string, @Req() request: { user: AuthUser }) {
    const start = day(date);
    const end = new Date(+start + dayMs);
    const own = request.user.role === 'TECHNICIAN';
    const horizon = own ? end : new Date(+end + searchDays * dayMs);
    if (own && !request.user.technicianId) throw new ForbiddenException();
    const [technicians, unassigned] = await Promise.all([
      this.db.technician.findMany({
        where: own ? { id: request.user.technicianId!, active: true } : {
          OR: [{ active: true }, { assignments: { some: overlap(start, end) } }],
        },
        orderBy: { name: 'asc' },
        include: {
          skills: true,
          shifts: { where: { date: { gte: start, lt: horizon } } },
          assignments: {
            where: overlap(start, horizon), orderBy: { plannedStart: 'asc' },
            include: { workOrder: { include: { requiredSkills: true } } },
          },
        },
      }),
      own ? [] : this.db.workOrder.findMany({
        where: { status: 'PLANNED', assignments: { none: {} } },
        orderBy: [{ createdAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }], include: { requiredSkills: true },
      }),
    ]);

    const roster = technicians.map(({ shifts, assignments, ...tech }) => ({
      tech, shifts: new Map(shifts.map((shift) => [+shift.date, shift])), assignments,
      busy: assignments.filter(({ workOrder }) => workOrder.status !== 'CANCELLED'),
    }));
    const rowsAt = (date: Date) => roster.map(({ tech, shifts: overrides, busy, assignments }) => {
      const override = overrides.get(+date);
      const shift = tech.active ? workingShift(date, override) : null;
      const freeSlots = freeTime(date, shift, busy);
      return { tech, override, shift, freeSlots, assignments };
    });
    const today = rowsAt(start);
    const rows = today.map(({ tech, override, shift, freeSlots, assignments }) => {
      const shifts = shift ? [{ ...shift, date: start, technicianId: tech.id, id: override?.id ?? `${tech.id}:${date}` }] : [];
      const shiftMs = shift ? +shift.end - +shift.start : 0;
      const freeMs = freeSlots.reduce((sum, free) => sum + (+free.end - +free.start), 0);
      return {
        ...tech, shifts, jobs: assignments.filter((job) => job.plannedEnd > start && job.plannedStart < end),
        freeSlots, shiftMinutes: shiftMs / minuteMs, freeMinutes: freeMs / minuteMs,
        utilisation: shiftMs ? Math.round(100 * (shiftMs - freeMs) / shiftMs) : 0,
      };
    });
    const capacity = (entries: typeof today) => entries.filter(({ tech }) => tech.active)
      .map(({ tech, freeSlots }) => ({ skills: tech.skills, freeSlots }));
    const calendar = unassigned.length ? Array.from({ length: searchDays + 1 }, (_, offset) => {
      const day = new Date(+start + offset * dayMs);
      return { date: day.toISOString().slice(0, 10), capacity: capacity(offset ? rowsAt(day) : today) };
    }) : [];

    return {
      date, technicians: rows,
      unassigned: unassigned.map((order) => {
        const availability = dailyAvailability(order, calendar[0].capacity);
        const nextAvailableDate = availability === 'full' ? date : calendar.slice(1)
          .find((entry) => dailyAvailability(order, entry.capacity) === 'full')?.date ?? null;
        const fullyStaffed = coversSkills(order, rows.filter(({ active }) => active));
        return { ...order, availability, nextAvailableDate, reason: availability === 'full' ? null : fullyStaffed ?
          'No qualified team has a long enough shared free slot' : 'Active technicians do not meet all skill and staffing requirements' };
      }),
    };
  }
}
