import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bookingStatus } from '../web/board-status.mjs';

const plannedEnd = '2026-01-15T11:00:00Z';
const scheduledEnd = Date.parse(plannedEnd);
const actualStart = '2026-01-15T10:05:00Z';
const assigned = { workOrder: { status: 'ASSIGNED' }, plannedEnd };
const active = { ...assigned, workOrder: { status: 'IN_PROGRESS' }, actualStart };

test('a booking expires at its planned end if the technician has not closed it', () => {
  assert.equal(bookingStatus(assigned, scheduledEnd - 1), 'ASSIGNED');
  assert.equal(bookingStatus(active, scheduledEnd - 1), 'IN_PROGRESS');
  assert.equal(bookingStatus(assigned, scheduledEnd), 'EXPIRED');
  assert.equal(bookingStatus(active, scheduledEnd), 'EXPIRED');
});

test('incomplete, completed and cancelled outcomes take precedence over expiry', () => {
  const afterEnd = scheduledEnd + 60_000;
  const closed = { ...active, actualEnd: '2026-01-15T10:55:00Z' };
  assert.equal(bookingStatus(closed, afterEnd), 'COMPLETED');
  assert.equal(bookingStatus({ ...closed, incompleteReason: 'Missing part' }, afterEnd), 'INCOMPLETE');
  assert.equal(bookingStatus({ ...assigned, workOrder: { status: 'CANCELLED' } }, afterEnd), 'CANCELLED');
});

test('a pending technician does not inherit a teammate’s active status', () => {
  assert.equal(bookingStatus({ ...active, actualStart: null }, scheduledEnd - 1), 'ASSIGNED');
});
