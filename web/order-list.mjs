import { bookingStatus } from './board-status.mjs';

export const availabilityLabels = {
  full: 'Fully available', partial: 'Partially available', none: 'Not available',
};

export function orderStatus(order, now) {
  if (!['ASSIGNED', 'IN_PROGRESS'].includes(order.status)) return order.status;
  const members = order.assignments.map((assignment) => bookingStatus({ ...assignment, workOrder: order }, now));
  if (members.includes('INCOMPLETE')) return 'INCOMPLETE';
  if (members.includes('EXPIRED')) return 'EXPIRED';
  return order.status;
}

function byAdded(a, b) {
  return (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id);
}

export function filterOrders(orders, { sort, priority, added, status, availability, scheduled, technicians = [] }) {
  const selected = new Set(technicians);
  return orders.filter((order) =>
    (!priority || String(order.priority) === priority) &&
    (!added || order.createdAt?.slice(0, 10) === added) &&
    (!status || order.displayStatus === status) &&
    (!availability || order.availability === availability) &&
    (!scheduled || order.assignments?.some(({ plannedStart }) => plannedStart.slice(0, 10) === scheduled)) &&
    (!selected.size || order.assignments?.some(({ technicianId }) => selected.has(technicianId))),
  ).sort((a, b) => {
    if (sort === 'newest') return byAdded(b, a);
    if (sort === 'priority-high') return b.priority - a.priority || byAdded(a, b);
    if (sort === 'priority-low') return a.priority - b.priority || byAdded(a, b);
    return byAdded(a, b);
  });
}
