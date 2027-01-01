import Link from 'next/link';
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { api, demoDate, requireRole, skillsOf, time } from '../api';
import { boardStatuses, bookingStatus } from '../board-status.mjs';
import { availabilityLabels } from '../order-list.mjs';
import DatePicker from '../components/DatePicker';
import ScheduleNav from '../components/ScheduleNav';

const bookingStatuses = Object.entries(boardStatuses);

export default function Board() {
  const router = useRouter();
  const date = typeof router.query.date === 'string' ? router.query.date : demoDate;
  const [role, setRole] = useState(null);
  const [board, setBoard] = useState(null);
  const [skill, setSkill] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [now, setNow] = useState(null);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 15_000);
    window.addEventListener('focus', tick);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', tick); };
  }, []);

  useEffect(() => {
    if (!router.isReady) return;
    const role = requireRole(router, 'DISPATCHER', 'MANAGER');
    if (!role) return;
    setRole(role);
    setBoard(null);
    setError('');
    let ignore = false;
    api(`/workload?date=${encodeURIComponent(date)}`).then((data) => {
      if (!ignore) setBoard(data);
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [router.isReady, date, refresh]);

  const rows = board?.technicians ?? [];
  const unassigned = board?.unassigned ?? [];
  const skills = skillsOf([...rows, ...unassigned.map(({ requiredSkills }) => ({ skills: requiredSkills }))]);
  const hasSkill = (job) => !skill || job.requiredSkills.some(({ id }) => id === skill);
  const visibleUnassigned = unassigned.filter(hasSkill);
  const visibleRows = rows.filter((row) => !skill || row.skills.some((item) => item.id === skill)).map((row) => ({
    ...row,
    jobs: row.jobs.filter(({ workOrder }) => hasSkill(workOrder)).map((job) => ({ ...job, displayStatus: bookingStatus(job, now) }))
      .filter(({ displayStatus }) => !status || status === displayStatus),
  })).filter((row) => !status || row.jobs.length);
  const dispatcher = role === 'DISPATCHER';
  const assignLink = (id) => ({ pathname: '/assign', query: { date, ...(id && { id }) } });

  return <main className="shell page">
    <header className="page-header">
      <h1>Capacity board</h1>
      <ScheduleNav page="board" date={date} role={role} />
    </header>
    {error && <p className="message error" role="alert">{error}</p>}
    <section className="panel" aria-labelledby="schedule-heading">
        <h2 className="panel-heading" id="schedule-heading">Technician schedule</h2>
        <div className="filters filter-bar" role="group" aria-label="Capacity filters">
          <DatePicker date={date} onChange={(date) => void router.replace({ pathname: '/board', query: { date } }, undefined, { scroll: false })} />
          <label>Skill <select value={skill} onChange={(event) => setSkill(event.target.value)}>
            <option value="">All skills</option>
            {skills.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>
          <label>Status <select value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">All statuses</option>
            {bookingStatuses.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select></label>
          <button type="button" onClick={() => setRefresh((value) => value + 1)}>Refresh</button>
        </div>
        {!board && !error && <p className="pad muted" role="status">Loading schedule…</p>}
        {board && status !== 'PLANNED' && (visibleRows.length ? <div className="table-scroll" role="region" aria-label="Technician schedule table" tabIndex={0}>
          <table className="responsive-table" role="table">
            <thead role="rowgroup"><tr role="row"><th role="columnheader">Technician</th><th role="columnheader">Skills</th><th role="columnheader">Jobs (UTC)</th><th role="columnheader">Free time (UTC)</th><th role="columnheader">Utilisation</th></tr></thead>
            <tbody role="rowgroup">{visibleRows.map(({ jobs, ...row }) => <tr role="row" key={row.id}>
                <th role="rowheader" scope="row">{role === 'MANAGER' && row.active
                  ? <Link className="touch-link" aria-label={`View profile for ${row.name}`} href={{ pathname: '/technicians', query: { date, profile: row.id } }}>{row.name}</Link>
                  : row.name}<div className="field-note">{row.publicId}{!row.active && ' · Inactive'}</div></th>
                <td role="cell" data-label="Skills">{row.skills.map((skill) => skill.name).join(', ')}</td>
                <td role="cell" data-label="Jobs (UTC)">{jobs.length ? <div className="job-list">{jobs.map(({ workOrder: job, plannedStart, plannedEnd, actualStart, incompleteReason, displayStatus }) => <div className="job-item" key={job.id}>
                  <div className="job-title">{job.summary}</div>
                  <div className="inline">
                    <span className="muted time">{time(plannedStart)}–{time(plannedEnd)}</span>
                    <span className="badge" data-status={displayStatus}>{boardStatuses[displayStatus]}</span>
                    {dispatcher && ['ASSIGNED', 'IN_PROGRESS'].includes(job.status) && <Link className="touch-link" href={assignLink(job.id)}>Manage</Link>}
                  </div>
                  {displayStatus === 'EXPIRED' && <div className="field-note">{actualStart ? 'Not closed' : 'Not started'}</div>}
                  {displayStatus === 'INCOMPLETE' && <div><strong>Reason:</strong> {incompleteReason}</div>}
                </div>)}</div> : <span className="muted">—</span>}</td>
                <td role="cell" data-label="Free time (UTC)"><span className="time">{row.freeMinutes} min</span>{row.freeSlots.map((slot) => <div className="muted time" key={slot.start}>{time(slot.start)}–{time(slot.end)}</div>)}</td>
                <td role="cell" data-label="Utilisation" className="time">{row.utilisation}%</td>
              </tr>)}</tbody>
          </table>
        </div> : <p className="pad muted">{status ? 'No bookings match these filters.' : 'No technicians match this skill.'}</p>)}
    </section>
    {board && (!status || status === 'PLANNED') && <section className="panel unassigned-panel" aria-labelledby="unassigned-heading">
      <h2 className="panel-heading" id="unassigned-heading">Unassigned work</h2>
      {visibleUnassigned.length ? <div className="table-scroll" role="region" aria-label="Unassigned work table" tabIndex={0}>
        <table className="responsive-table" role="table">
          <thead role="rowgroup"><tr role="row"><th role="columnheader">Job</th><th role="columnheader">Required skills</th><th role="columnheader">Priority</th><th role="columnheader">Minutes</th><th role="columnheader">Availability</th>{dispatcher && <th role="columnheader">Action</th>}</tr></thead>
          <tbody role="rowgroup">{visibleUnassigned.map((job) => <tr role="row" key={job.id}>
            <th role="rowheader" scope="row">{job.summary}</th>
            <td role="cell" data-label="Required skills">{job.requiredSkills.map(({ id, name }) => `${job.skillCounts?.[id] ?? 1} × ${name}`).join(', ')}</td>
            <td role="cell" data-label="Priority">{job.priority}</td>
            <td role="cell" data-label="Minutes">{job.expectedMinutes}</td>
            <td role="cell" data-label="Availability">{availabilityLabels[job.availability]}
              {job.reason && <div className="field-note">{job.reason}</div>}
              <div className="field-note">{job.nextAvailableDate ? `First full opening: ${job.nextAvailableDate}` : 'No full opening in the next 30 days'}</div>
            </td>
            {dispatcher && <td role="cell" data-label="Action"><Link className="touch-link" href={assignLink(job.id)}>Assign</Link></td>}
          </tr>)}</tbody>
        </table>
      </div> : <p className="pad muted">No unassigned jobs match.</p>}
    </section>}
  </main>;
}
