export const boardStatuses = {
  PLANNED: 'Not assigned', ASSIGNED: 'Pending start', IN_PROGRESS: 'In progress',
  INCOMPLETE: 'Incomplete', EXPIRED: 'Expired', COMPLETED: 'Completed', CANCELLED: 'Cancelled',
};

export function bookingStatus({ workOrder, incompleteReason, actualStart, actualEnd, plannedEnd }, now) {
  if (workOrder.status === 'CANCELLED') return 'CANCELLED';
  if (incompleteReason) return 'INCOMPLETE';
  if (actualEnd) return 'COMPLETED';
  if (now != null && Date.parse(plannedEnd) <= now) return 'EXPIRED';
  return actualStart ? 'IN_PROGRESS' : 'ASSIGNED';
}
