import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterOrders, orderStatus } from '../web/order-list.mjs';

const orders = [
  { id: 'c', createdAt: '2026-01-26T00:00:01.000Z', priority: 8, displayStatus: 'PLANNED', availability: 'partial' },
  { id: 'a', createdAt: null, priority: 2, displayStatus: 'REMOVED' },
  { id: 'b', createdAt: '2026-01-15T01:23:45.000Z', priority: 1, displayStatus: 'PLANNED', availability: 'full' },
];
const ids = (filters) => filterOrders(orders, filters).map(({ id }) => id);

test('order list defaults to added order and changes sort only when selected', () => {
  assert.deepEqual(ids({}), ['a', 'b', 'c']);
  assert.deepEqual(ids({ sort: 'newest' }), ['c', 'b', 'a']);
  assert.deepEqual(ids({ sort: 'priority-high' }), ['c', 'a', 'b']);
  assert.deepEqual(ids({ sort: 'priority-low' }), ['b', 'a', 'c']);
});

test('date, numeric priority, status and availability filters can be combined', () => {
  assert.deepEqual(ids({ added: '2026-01-26', priority: '8', status: 'PLANNED', availability: 'partial' }), ['c']);
  assert.deepEqual(ids({ added: '2026-01-15', availability: 'partial' }), []);
  assert.deepEqual(ids({ status: 'REMOVED' }), ['a']);
});

test('scheduled date is independent of date added; technician selections match any teammate', () => {
  const booked = (id, date, technicians) => ({ id, createdAt: '2026-01-01', displayStatus: 'COMPLETED',
    assignments: technicians.map((technicianId) => ({ technicianId, plannedStart: `${date}T11:00:00Z` })) });
  const all = [booked('a', '2026-01-15', ['alex']), booked('b', '2026-01-15', ['blair', 'casey']),
    booked('c', '2026-01-16', ['blair']), booked('d', '2026-01-15', ['casey']), ...orders.slice(0, 1)];
  const matched = (filters) => filterOrders(all, filters).map(({ id }) => id);
  assert.deepEqual(matched({ scheduled: '2026-01-15', technicians: ['alex', 'blair'] }), ['a', 'b']);
  assert.deepEqual(matched({ technicians: ['blair'] }), ['b', 'c']);
  assert.deepEqual(matched({ scheduled: '2026-01-15', added: '2026-01-15' }), []);
});

test('order status preserves removal and identifies incomplete or overdue team work', () => {
  const open = { status: 'IN_PROGRESS', assignments: [{ plannedEnd: '2026-01-15T11:00:00Z' }] };
  const now = Date.parse('2026-01-15T12:00:00Z');
  assert.equal(orderStatus(open, now), 'EXPIRED');
  assert.equal(orderStatus({ ...open, assignments: [{ ...open.assignments[0], incompleteReason: 'Missing part' }] }, now), 'INCOMPLETE');
  assert.equal(orderStatus({ status: 'REMOVED', assignments: [] }, now), 'REMOVED');
});
