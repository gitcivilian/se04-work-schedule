import Link from 'next/link';
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { api, demoDate, requireRole, time } from '../api';
import { boardStatuses, bookingStatus } from '../board-status.mjs';
import DatePicker from '../components/DatePicker';
import ScheduleNav from '../components/ScheduleNav';

const orderLabels = { ...boardStatuses, PLANNED: 'Planned', ASSIGNED: 'Assigned', REMOVED: 'Removed' };

function TechnicianWorkHistory({ technicianId }) {
  const [jobs, setJobs] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let ignore = false;
    api(`/technicians/${encodeURIComponent(technicianId)}/work-history`).then((jobs) => {
      if (!ignore) setJobs(jobs);
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [technicianId]);

  const now = Date.now();
  return <section aria-labelledby="work-history-heading" className="stack">
    <div>
      <h2 id="work-history-heading">All work orders</h2>
      <p className="field-note">All dates, newest booking first. Includes orders previously assigned to this technician.</p>
    </div>
    {error && <p className="message error" role="alert">{error}</p>}
    {!jobs && !error && <p role="status">Loading work history…</p>}
    {jobs?.length === 0 && <p className="field-note">No work orders assigned yet.</p>}
    {!!jobs?.length && <div className="table-scroll">
      <table className="responsive-table" role="table">
        <thead role="rowgroup"><tr role="row">{['Work order', 'Booked slot (UTC)', 'Technician status', 'Order status', 'Actual minutes'].map((label) =>
          <th key={label} role="columnheader" scope="col">{label}</th>)}</tr></thead>
        <tbody role="rowgroup">{jobs.map((job) => {
          const { workOrder, former, plannedStart, plannedEnd, actualMinutes } = job;
          const status = former ? null : bookingStatus(job, now);
          return <tr key={workOrder.id} role="row">
            <th role="rowheader" scope="row">{workOrder.summary}<div className="field-note">{workOrder.customerRef}</div></th>
            <td role="cell" data-label="Booked slot (UTC)">{plannedStart.slice(0, 10)} · {time(plannedStart)}–{time(plannedEnd)}{former && <div className="field-note">Former booking</div>}</td>
            <td role="cell" data-label="Technician status"><span className="badge" data-status={status}>{former ? 'No longer assigned' : boardStatuses[status]}</span></td>
            <td role="cell" data-label="Order status"><span className="badge" data-status={workOrder.status}>{orderLabels[workOrder.status]}</span></td>
            <td role="cell" data-label="Actual minutes">{actualMinutes ?? '—'}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>}
  </section>;
}

function DailyWorkload({ technicianId, date, onDateChange }) {
  const [workload, setWorkload] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let ignore = false;
    api(`/workload?date=${encodeURIComponent(date)}`).then(({ technicians }) => {
      if (ignore) return;
      const row = technicians.find(({ id }) => id === technicianId);
      if (row) setWorkload(row);
      else setError('No schedule is available for this technician. Refresh to check the roster.');
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [date, technicianId]);

  const shift = workload?.shifts[0];
  const now = Date.now();
  return <section className="stack" aria-labelledby="daily-workload-heading">
      <h2 id="daily-workload-heading">Daily workload</h2>
      <div className="inline"><DatePicker date={date} label="Profile date (UTC)" onChange={onDateChange} /></div>
      {error && <p className="message error" role="alert">{error}</p>}
      {!workload && !error && <p role="status">Loading daily workload…</p>}
      {workload && <>
        <dl className="order-facts">
          <div><dt>Effective shift (UTC)</dt><dd>{shift ? `${time(shift.start)}–${time(shift.end)}` : 'Day off'}</dd></div>
          <div><dt>Free time</dt><dd>{workload.freeMinutes} min</dd></div>
          <div><dt>Planned utilisation</dt><dd>{workload.utilisation}%</dd></div>
          <div><dt>Free slots (UTC)</dt><dd>{workload.freeSlots.map(({ start, end }) => `${time(start)}–${time(end)}`).join(', ') || 'None'}</dd></div>
        </dl>
        <div>
          <h2>Jobs for {date}</h2>
          {workload.jobs.length ? <ul>{workload.jobs.map((job) => {
            const status = bookingStatus(job, now);
            return <li key={job.workOrder.id}>
              <strong>{job.workOrder.summary}</strong> · {time(job.plannedStart)}–{time(job.plannedEnd)} UTC · {boardStatuses[status]}
              {job.actualMinutes != null && ` · ${job.actualMinutes} actual min`}
            </li>;
          })}</ul> : <p className="field-note">No bookings for this date.</p>}
        </div>
      </>}
  </section>;
}

function TechnicianProfile({ technician, date, revision, onDateChange, closeHref }) {
  return <section className="panel profile-panel" aria-labelledby="technician-profile-heading">
    <div className="panel-heading panel-toolbar">
      <h2 id="technician-profile-heading">{technician.name} — technician profile</h2>
      <Link className="touch-link" href={closeHref} scroll={false}>Close profile</Link>
    </div>
    <div className="pad stack">
      <dl className="order-facts">
        <div><dt>Technician ID</dt><dd>{technician.publicId}</dd></div>
        <div><dt>Status</dt><dd>{technician.active ? 'Active' : 'Inactive'}</dd></div>
        <div><dt>Skills</dt><dd>{technician.skills.map(({ name }) => name).join(', ')}</dd></div>
        <div><dt>Default hours (UTC)</dt><dd>Mon–Sat, 09:00–17:00</dd></div>
      </dl>
       {technician.active ? <DailyWorkload key={`${date}:${revision}`} technicianId={technician.id} date={date} onDateChange={onDateChange} />
         : <p className="field-note">Inactive technicians do not receive new work. Their booking history is still available below.</p>}
      <TechnicianWorkHistory technicianId={technician.id} />
    </div>
  </section>;
}

function ShiftForm({ path, onSaved }) {
  const [schedule, setSchedule] = useState(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [dayOff, setDayOff] = useState(false);

  useEffect(() => {
    let ignore = false;
    api(path).then((data) => {
      if (!ignore) { setSchedule(data); setDayOff(!data.shift); }
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [path]);

  async function save(method, body) {
    setError('');
    setPending(true);
    try {
      const data = await api(path, body, method);
      setSchedule(data);
      setDayOff(!data.shift);
      onSaved();
    } catch (error) { setError(error.message); }
    finally { setPending(false); }
  }

  return <>
    {error && <p className="message error" role="alert">{error}</p>}
    {!schedule && !error && <p role="status">Loading shift…</p>}
    {schedule && <form className="stack" key={JSON.stringify(schedule)} onSubmit={(event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      void save('PATCH', { dayOff, start: fields.get('start'), end: fields.get('end') });
    }}>
      <p className="field-note" role="status">{schedule.overridden ? 'Custom shift' : 'Default schedule'}: {schedule.shift ? `${time(schedule.shift.start)}–${time(schedule.shift.end)} UTC` : 'Day off'}</p>
      <fieldset className="choices" disabled={pending}>
        <legend>Availability</legend>
        <label><input type="checkbox" checked={dayOff} onChange={(event) => setDayOff(event.target.checked)} />Day off</label>
      </fieldset>
      <div className="form-grid">
        <label>Shift start (UTC) <input type="time" name="start" defaultValue={schedule.shift ? time(schedule.shift.start) : '09:00'} disabled={dayOff || pending} required /></label>
        <label>Shift end (UTC) <input type="time" name="end" defaultValue={schedule.shift ? time(schedule.shift.end) : '17:00'} disabled={dayOff || pending} required /></label>
      </div>
      <div className="inline">
        <button disabled={pending}>Save shift</button>
        <button type="button" disabled={pending || !schedule.overridden} onClick={() => void save('DELETE')}>Restore default</button>
      </div>
    </form>}
  </>;
}

export default function Technicians() {
  const router = useRouter();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [shiftTech, setShiftTech] = useState('');
  const [profileRevision, setProfileRevision] = useState(0);
  const [role, setRole] = useState(null);
  const [credentials, setCredentials] = useState(null);
  const [editingId, setEditingId] = useState('');
  const [notice, setNotice] = useState('');
  const date = typeof router.query.date === 'string' ? router.query.date : demoDate;
  const profileId = typeof router.query.profile === 'string' ? router.query.profile : '';
  const profile = data?.technicians.find(({ id }) => id === profileId);
  const editing = data?.technicians.find(({ id }) => id === editingId);
  const rosterLink = (profile, day = date) => ({ pathname: '/technicians', query: { date: day, ...(profile && { profile }) } });
  const setDate = (day) => { if (day) void router.replace(rosterLink(profileId, day), undefined, { scroll: false }); };
  const activeRoster = data?.technicians.filter(({ active }) => active) ?? [];
  const selected = activeRoster.find(({ id }) => id === shiftTech) ?? (profile?.active ? profile : activeRoster[0]);
  const shiftPath = selected && date ? `/technicians/${encodeURIComponent(selected.id)}/shifts/${encodeURIComponent(date)}` : '';

  useEffect(() => { setShiftTech(''); }, [profileId]);

  useEffect(() => {
    if (!router.isReady || !requireRole(router, 'MANAGER')) return;
    setRole('MANAGER');
    let ignore = false;
    Promise.all([api('/technicians/roster'), api('/skills')]).then(([technicians, skills]) => {
      if (!ignore) setData({ technicians, skills });
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [router.isReady]);

  function updateRoster(tech) {
    setData((current) => ({ ...current, technicians: [...current.technicians.filter(({ id }) => id !== tech.id), tech]
      .sort((a, b) => a.name.localeCompare(b.name) || a.publicId.localeCompare(b.publicId)) }));
  }

  async function add(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    setError('');
    setNotice('');
    setPending(true);
    try {
      const { initialPassword, ...tech } = await api('/technicians', {
        name: fields.get('name'), skillIds: fields.getAll('skillIds'),
      });
      updateRoster(tech);
      setCredentials({ id: tech.publicId, password: initialPassword });
      form.reset();
    } catch (error) { setError(error.message); }
    finally { setPending(false); }
  }

  async function saveTechnician(event) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setNotice('');
    setError('');
    setPending(true);
    try {
      const tech = await api(`/technicians/${encodeURIComponent(editingId)}`, {
        name: fields.get('name'), skillIds: fields.getAll('skillIds'), active: fields.has('active'),
      }, 'PATCH');
      updateRoster(tech);
      if (!tech.active) setCredentials((current) => current?.id === tech.publicId ? null : current);
      setProfileRevision((revision) => revision + 1);
      setEditingId('');
      setNotice(`Saved ${tech.name} (${tech.active ? 'active' : 'inactive'}).`);
    } catch (error) { setError(error.message); }
    finally { setPending(false); }
  }

  return <main className="shell page">
    <header className="page-header">
      <h1>Manage technicians</h1>
      <ScheduleNav page="technicians" date={date} role={role} />
    </header>
    {error && <p className="message error" role="alert">{error}</p>}
    {notice && <p className="message" role="status">{notice}</p>}
    {!data && !error && <p className="message" role="status">Loading technicians…</p>}
    {profile && <TechnicianProfile key={profile.id} technician={profile} date={date} revision={profileRevision} onDateChange={setDate} closeHref={rosterLink()} />}
    {data && profileId && !profile && <p className="message" role="status">Technician not found.</p>}
    {data && <div className="forms">
      <div className="stack">
      <section className="panel">
        <h2 className="panel-heading">Technician roster</h2>
        <div className="table-scroll">
          <table className="responsive-table" role="table">
            <thead role="rowgroup"><tr role="row"><th role="columnheader">Name</th><th role="columnheader">Technician ID</th><th role="columnheader">Skills</th><th role="columnheader">Status</th><th role="columnheader">Action</th></tr></thead>
            <tbody role="rowgroup">{data.technicians.map((tech) => <tr role="row" key={tech.id}>
              <th role="rowheader" scope="row">{tech.name}</th><td role="cell" data-label="Technician ID">{tech.publicId}</td>
               <td role="cell" data-label="Skills">{tech.skills.map(({ name }) => name).join(', ')}</td>
               <td role="cell" data-label="Status">{tech.active ? 'Active' : 'Inactive'}</td>
              <td role="cell" data-label="Action"><div className="inline">
                <Link className="touch-link" aria-label={`View profile for ${tech.name}`} href={rosterLink(tech.id)}>View profile</Link>
                 <button type="button" className="small" aria-label={`Edit ${tech.name}`} disabled={pending}
                   onClick={() => { setEditingId(tech.id); setError(''); setNotice(''); }}>Edit</button>
              </div></td>
            </tr>)}</tbody>
          </table>
          {!data.technicians.length && <p className="pad muted">No technicians yet.</p>}
        </div>
        {editing && <form className="pad stack" key={editing.id} aria-label="Edit technician" onSubmit={saveTechnician}>
          <h3>Edit {editing.name} · {editing.publicId}</h3>
          <label>Name <input name="name" defaultValue={editing.name} required disabled={pending} /></label>
          <fieldset className="choices" disabled={pending}>
            <legend>Skills</legend>
            {data.skills.map((skill) => <label key={skill.id}><input type="checkbox" name="skillIds" value={skill.id}
              defaultChecked={editing.skills.some(({ id }) => id === skill.id)} />{skill.name}</label>)}
          </fieldset>
          <label><input type="checkbox" name="active" defaultChecked={editing.active} disabled={pending} /> Active</label>
          <p className="field-note">Inactive technicians cannot sign in or receive new work. Their ID and work history are kept.</p>
          <div className="inline">
            <button disabled={pending}>Save technician</button>
            <button type="button" disabled={pending} onClick={() => { setEditingId(''); setError(''); }}>Cancel edit</button>
          </div>
        </form>}
      </section>
      <section className="panel">
        <h2 className="panel-heading">Daily shifts</h2>
        <div className="pad stack">
          <p className="field-note">Default: Monday–Saturday, 09:00–17:00 UTC. Set a different shift or day off for one technician and date.</p>
          {selected && <div className="form-grid">
            <label>Technician <select value={selected.id} onChange={(event) => setShiftTech(event.target.value)}>
               {activeRoster.map(({ id, publicId, name }) => <option key={id} value={id}>{name} · {publicId}</option>)}
            </select></label>
            <label>Shift date <input type="date" value={date} onChange={(event) => setDate(event.target.value)} /></label>
          </div>}
           {shiftPath && <ShiftForm key={shiftPath} path={shiftPath} onSaved={() => {
             if (selected.id === profileId) setProfileRevision((revision) => revision + 1);
           }} />}
        </div>
      </section>
      </div>
      <section className="panel">
        <h2 className="panel-heading">Add technician</h2>
        <form className="pad stack" onSubmit={add}>
          <label>Name <input name="name" required /></label>
          <fieldset className="choices">
            <legend>Skills</legend>
            {data.skills.map((skill) => <label key={skill.id}><input type="checkbox" name="skillIds" value={skill.id} />{skill.name}</label>)}
          </fieldset>
          <div><button disabled={pending}>Add technician</button></div>
        </form>
        {credentials && <div className="pad stack" aria-label="New technician credentials" role="region">
          <p>Copy these credentials now. The password won’t be shown again after you close this.</p>
          <label>Technician ID <input value={credentials.id} readOnly onFocus={(event) => event.target.select()} /></label>
          <label>Generated password <input value={credentials.password} readOnly onFocus={(event) => event.target.select()} /></label>
          <div><button type="button" onClick={() => setCredentials(null)}>Done</button></div>
        </div>}
      </section>
    </div>}
  </main>;
}
