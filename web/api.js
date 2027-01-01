export const demoDate = '2026-01-15';
export const statuses = {
  PLANNED: 'Planned', ASSIGNED: 'Assigned', IN_PROGRESS: 'In progress',
  COMPLETED: 'Completed', CANCELLED: 'Cancelled', REMOVED: 'Removed',
};
export const time = (iso) => iso.slice(11, 16);
export const skillsOf = (rows) => [...new Map(rows.flatMap((row) => row.skills.map((skill) => [skill.id, skill]))).values()];

export function requireRole(router, ...roles) {
  const role = sessionStorage.getItem('role');
  if (sessionStorage.getItem('token') && roles.includes(role)) return role;
  void router.replace('/');
  return null;
}

export function logout() {
  sessionStorage.removeItem('token');
  sessionStorage.removeItem('role');
  window.location.replace('/');
}

export async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
  const token = sessionStorage.getItem('token');
  const response = await fetch(`/api${path}`, {
    method,
    headers: {
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...(token && path !== '/auth/login' && { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  if (response.status === 401 && path !== '/auth/login') logout();
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.message || `API request failed (${response.status})`);
  return data;
}
