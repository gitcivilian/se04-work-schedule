import Link from 'next/link';
import { logout } from '../api';

export default function ScheduleNav({ page, date, role }) {
  return <nav className="actions schedule-nav" aria-label="Schedule navigation">
    {role === 'DISPATCHER' && <Link className="button" href={{ pathname: '/assign', query: { date } }} aria-current={page === 'orders' ? 'page' : undefined}>Work orders</Link>}
    {role && <Link className="button" href={{ pathname: '/board', query: { date } }} aria-current={page === 'board' ? 'page' : undefined}>Capacity board</Link>}
    {role === 'MANAGER' && <Link className="button" href={{ pathname: '/technicians', query: { date } }} aria-current={page === 'technicians' ? 'page' : undefined}>Manage technicians</Link>}
    <button type="button" onClick={logout}>Log out</button>
  </nav>;
}
