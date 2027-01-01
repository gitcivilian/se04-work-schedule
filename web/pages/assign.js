import Link from 'next/link';
import { useRouter } from 'next/router';
import { useEffect, useRef, useState } from 'react';
import { api, demoDate, requireRole, time } from '../api';
import { boardStatuses, bookingStatus } from '../board-status.mjs';
import { orderStatus } from '../order-list.mjs';
import OrderTable from '../components/OrderTable';
import ScheduleNav from '../components/ScheduleNav';

const toUtc = (value) => new Date(`${value}Z`).toISOString();
const orderLabels = { ...boardStatuses, ASSIGNED: 'Assigned', REMOVED: 'Removed' };
const datedTime = (value) => value ? `${value.slice(0, 10)} · ${time(value)}` : '—';

function orderDetails(form) {
  const fields = new FormData(form);
  const requiredSkillIds = fields.getAll('requiredSkillIds');
  return {
    customerRef: fields.get('customerRef'), summary: fields.get('summary'), address: fields.get('address'), requiredSkillIds,
    skillCounts: Object.fromEntries(requiredSkillIds.map((id) => [id, Number(fields.get(`count:${id}`))])),
    priority: Number(fields.get('priority')), expectedMinutes: Number(fields.get('expectedMinutes')),
    releaseTeam: fields.has('releaseTeam'),
  };
}

function SkillRequirement({ skill, order }) {
  const [checked, setChecked] = useState(() => !!order?.requiredSkills.some(({ id }) => id === skill.id));
  return <div className="skill-requirement">
    <label><input type="checkbox" name="requiredSkillIds" value={skill.id} checked={checked} onChange={(event) => setChecked(event.target.checked)} />{skill.name}</label>
    {checked && <label>Technicians needed <input aria-label={`Technicians needed for ${skill.name}`} name={`count:${skill.id}`} type="number"
      min="1" max="2147483647" step="1" defaultValue={order?.skillCounts?.[skill.id] ?? 1} required /></label>}
  </div>;
}

function OrderFields({ order, skills, skillKey }) {
  return <>
    <label>Customer reference <input name="customerRef" defaultValue={order?.customerRef} required /></label>
    <label>Priority <input name="priority" type="number" step="1" defaultValue={order?.priority ?? 1} required /></label>
    <label className="full">Summary <input name="summary" defaultValue={order?.summary} required /></label>
    <label className="full">Address <input name="address" defaultValue={order?.address} required /></label>
    <fieldset className="full choices" key={skillKey}>
      <legend>Required skills</legend>
      {skills.map((skill) => <SkillRequirement key={skill.id} skill={skill} order={order} />)}
    </fieldset>
    <label>Expected minutes <input name="expectedMinutes" type="number" min="1" defaultValue={order?.expectedMinutes} required /></label>
  </>;
}

function TeamForm({ order, board, date, pending, save }) {
  const [start, setStart] = useState(order.assignments[0]?.plannedStart.slice(0, 16) ?? '');
  const [end, setEnd] = useState(order.assignments[0]?.plannedEnd.slice(0, 16) ?? '');
  const [selected, setSelected] = useState(order.assignments.map(({ technicianId }) => technicianId));
  const [matching, setMatching] = useState(null);
  const [schedule, setSchedule] = useState(null);
  const bookingDate = start ? start.slice(0, 10) : date;
  const orderedSlot = start && end && start < end;
  const tooShort = orderedSlot && Date.parse(`${end}Z`) - Date.parse(`${start}Z`) < order.expectedMinutes * 60_000;
  const lookup = orderedSlot && !tooShort ? new URLSearchParams({ workOrderId: order.id, start: `${start}Z`, end: `${end}Z` }).toString() : '';

  useEffect(() => {
    if (bookingDate === date) return;
    let ignore = false;
    api(`/workload?date=${encodeURIComponent(bookingDate)}`).then((data) => {
      if (!ignore) setSchedule({ date: bookingDate, rows: data.technicians });
    }).catch((error) => { if (!ignore) setSchedule({ date: bookingDate, error: error.message }); });
    return () => { ignore = true; };
  }, [bookingDate, date]);

  useEffect(() => {
    if (!lookup) return;
    let ignore = false;
    api(`/technicians?${lookup}`).then((rows) => {
      if (!ignore) setMatching({ lookup, ids: new Set(rows.map(({ id }) => id)) });
    }).catch((error) => { if (!ignore) setMatching({ lookup, error: error.message }); });
    return () => { ignore = true; };
  }, [lookup]);

  const availability = lookup && matching?.lookup === lookup ? matching : null;
  const bookingSchedule = bookingDate === date ? { rows: board.technicians } : schedule?.date === bookingDate ? schedule : null;
  const technicians = bookingSchedule?.rows ?? board.technicians;
  const qualified = technicians.filter((tech) => tech.active && tech.skills.some((skill) => order.requiredSkills.some(({ id }) => id === skill.id)));
  const availableTeam = qualified.filter((tech) => selected.includes(tech.id) && availability?.ids?.has(tech.id));
  const coverage = order.requiredSkills.map((skill) => ({ ...skill, needed: order.skillCounts?.[skill.id] ?? 1,
    covered: availableTeam.filter((tech) => tech.skills.some(({ id }) => id === skill.id)).length }));
  const teamReady = availableTeam.length === selected.length && coverage.every(({ needed, covered }) => covered >= needed);

  return <form className="form-grid" onSubmit={(event) => save(event, selected, start, end)}>
    <label>Start (UTC) <input type="datetime-local" value={start} onChange={(event) => setStart(event.target.value)} required /></label>
    <label>End (UTC) <input type="datetime-local" value={end} onChange={(event) => setEnd(event.target.value)} required /></label>
    <fieldset className="full choices">
      <legend>Technicians · {bookingDate}</legend>
      {!bookingSchedule && <p className="field-note" role="status">Loading bookings…</p>}
      {bookingSchedule?.error && <p className="field-note" role="alert">{bookingSchedule.error}</p>}
      {!qualified.length && <p className="field-note">No active technicians match this order.</p>}
      {qualified.map((tech) => {
        const checked = selected.includes(tech.id);
        const unavailable = availability?.ids && !availability.ids.has(tech.id);
        const jobs = tech.jobs.filter(({ workOrder }) => workOrder.id !== order.id && workOrder.status !== 'CANCELLED');
        return <div className="candidate" key={tech.id}>
          <label>
          <input type="checkbox" checked={checked} disabled={!!pending || (!checked && unavailable)}
            onChange={(event) => {
              const checked = event.target.checked;
              setSelected((ids) => checked ? [...ids, tech.id] : ids.filter((id) => id !== tech.id));
            }} />
          {tech.name} · {tech.publicId} ({tech.skills.map(({ name }) => name).join(', ')}){unavailable ? ' — unavailable in this slot' : ''}
          </label>
          {bookingSchedule?.rows && <div className="field-note">
            {tech.shifts.length ? `Shift: ${time(tech.shifts[0].start)}–${time(tech.shifts[0].end)}` : 'No shift'}
            {!!jobs.length && <ul>{jobs.map(({ plannedStart, plannedEnd, workOrder }) => <li key={workOrder.id}>
              {time(plannedStart)}–{time(plannedEnd)} · {workOrder.summary}
            </li>)}</ul>}
          </div>}
        </div>;
      })}
    </fieldset>
    <p className="full field-note" aria-live="polite">{coverage.map(({ name, needed, covered }) => `${name} ${covered}/${needed}`).join(' · ')}</p>
    {start && end && !orderedSlot && <p className="full field-note">Start must be before end.</p>}
    {tooShort && <p className="full field-note">Planned slot must be at least {order.expectedMinutes} minutes.</p>}
    {lookup && !availability && <p className="full field-note" role="status">Checking availability…</p>}
    {availability?.error && <p className="full field-note" role="alert">{availability.error}</p>}
    <div className="full"><button disabled={!!pending || !teamReady}>{pending === 'save' ? 'Saving…' : order.assignments.length ? 'Reschedule' : 'Assign'}</button></div>
  </form>;
}

export default function Assign() {
  const router = useRouter();
  const date = typeof router.query.date === 'string' ? router.query.date : demoDate;
  const id = router.query.id;
  const [board, setBoard] = useState(null);
  const [orders, setOrders] = useState(null);
  const [skills, setSkills] = useState([]);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [skillKey, setSkillKey] = useState(0);
  const [now, setNow] = useState(null);
  const details = useRef(null);
  const orderLink = (id) => ({ pathname: '/assign', query: { date, ...(id && { id }) } });

  useEffect(() => {
    if (!router.isReady || !requireRole(router, 'DISPATCHER')) return;
    setError('');
    let ignore = false;
    Promise.all([api(`/workload?date=${encodeURIComponent(date)}`), api('/skills'), api('/work-orders')]).then(([data, skills, orders]) => {
      if (!ignore) {
        setBoard(data);
        setSkills(skills);
        setOrders(orders);
      }
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [router.isReady, date, revision]);

  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 15_000);
    return () => window.clearInterval(timer);
  }, []);

  const daily = new Map((board?.date === date ? board.unassigned : []).map((job) => [job.id, job]));
  const listed = (orders ?? []).map((order) => ({ ...order, availability: daily.get(order.id)?.availability,
    nextAvailableDate: daily.get(order.id)?.nextAvailableDate, displayStatus: orderStatus(order, now) }));
  const filterRoster = new Map((board?.technicians ?? []).map((tech) => [tech.id, tech]));
  for (const order of orders ?? []) for (const { technicianId, technician } of order.assignments) {
    filterRoster.set(technicianId, { ...technician, id: technicianId });
  }
  const technicians = [...filterRoster.values()].sort((a, b) => a.name.localeCompare(b.name) || a.publicId.localeCompare(b.publicId));
  const order = listed.find((order) => order.id === id);
  const totalActualMinutes = order?.assignments.reduce((total, { actualMinutes }) =>
    actualMinutes == null ? total : (total ?? 0) + actualMinutes, null);
  const selectedId = order?.id;
  const canManage = order?.status === 'PLANNED' || order?.status === 'ASSIGNED';

  useEffect(() => { if (selectedId) details.current?.focus(); }, [selectedId]);

  async function create(event) {
    event.preventDefault();
    setError('');
    setNotice('');
    setPending('create');
    const form = event.currentTarget;
    try {
      const job = await api('/work-orders', orderDetails(form));
      form.reset();
      setSkillKey((key) => key + 1);
      setOrders((orders) => [...orders, { ...job, assignments: [] }]);
      setRevision((value) => value + 1);
      setNotice(`Created ${job.summary}. You can add another order.`);
      form.elements.namedItem('customerRef')?.focus();
    } catch (error) { setError(error.message); }
    finally { setPending(''); }
  }

  async function edit(event) {
    event.preventDefault();
    setError('');
    setPending('edit');
    try {
      await api(`/work-orders/${order.id}`, orderDetails(event.currentTarget), 'PATCH');
      setRevision((revision) => revision + 1);
      setNotice(`Updated ${order.summary}.`);
    } catch (error) { setError(error.message); }
    finally { setPending(''); }
  }

  async function save(event, technicianIds, start, end) {
    event.preventDefault();
    setError('');
    setPending('save');
    try {
      const action = order.assignments.length ? 'reschedule' : 'assign';
      const plannedStart = toUtc(start);
      await api(`/work-orders/${order.id}/${action}`, {
        technicianIds, plannedStart, plannedEnd: toUtc(end),
      });
      setRevision((value) => value + 1);
      setNotice(`${order.summary} ${action === 'assign' ? 'assigned' : 'rescheduled'}.`);
    } catch (error) { setError(error.message); }
    finally { setPending(''); }
  }

  async function closeOrder(event, action) {
    event.preventDefault();
    const removing = action === 'remove';
    if (!window.confirm(`${removing ? 'Remove' : 'Cancel'} “${order.summary}”? Any booked time will be released.`)) return;
    setError('');
    setNotice('');
    setPending(action);
    try {
      const closed = removing ? await api(`/work-orders/${order.id}`, undefined, 'DELETE') : await api(`/work-orders/${order.id}/cancel`, {});
      setOrders((orders) => orders.map((item) => item.id === order.id ? { ...item, ...closed, assignments: removing ? [] : item.assignments } : item));
      setRevision((value) => value + 1);
      setNotice(`${removing ? 'Removed' : 'Cancelled'} ${order.summary}.`);
    } catch (error) { setError(error.message); }
    finally { setPending(''); }
  }

  return <main className="shell page">
    <header className="page-header">
      <h1>Work orders</h1>
      <ScheduleNav page="orders" date={date} role="DISPATCHER" />
    </header>
    {error && <p className="message error" role="alert">{error}</p>}
    {notice && <p className="message" role="status">{notice}</p>}
    {!orders && !error && <p className="message" role="status">Loading work orders…</p>}
    {orders && <div className="stack">
      {order && <div className="forms">
        <section className="panel" ref={details} tabIndex={-1} aria-labelledby="selected-order-heading">
          <h2 className="panel-heading" id="selected-order-heading">{order.summary}</h2>
          <div className="pad stack">
            <dl className="order-facts">
              <div><dt>Status</dt><dd><span className="badge" data-status={order.displayStatus}>{orderLabels[order.displayStatus]}</span></dd></div>
              <div><dt>Customer reference</dt><dd>{order.customerRef}</dd></div>
              <div><dt>Service address</dt><dd>{order.address}</dd></div>
              <div><dt>Priority</dt><dd>{order.priority}</dd></div>
              <div><dt>Required skills</dt><dd>{order.requiredSkills.map(({ id, name }) => `${order.skillCounts?.[id] ?? 1} × ${name}`).join(', ')}</dd></div>
              <div><dt>Estimated duration</dt><dd>{order.expectedMinutes} min</dd></div>
              <div><dt>Planned start (UTC)</dt><dd>{datedTime(order.assignments[0]?.plannedStart)}</dd></div>
              <div><dt>Planned end (UTC)</dt><dd>{datedTime(order.assignments[0]?.plannedEnd)}</dd></div>
              <div><dt>Total actual labour</dt><dd>{totalActualMinutes == null ? '—' : `${totalActualMinutes} min`}</dd></div>
            </dl>
            {!!order.assignments.length && <section className="stack" aria-label="Technician reports">
              <h3>Technician reports</h3>
              {order.assignments.map((assignment) => {
                const status = bookingStatus({ ...assignment, workOrder: order }, now);
                return <article className="technician-report stack" key={assignment.technicianId} aria-label={assignment.technician.publicId}>
                  <div className="inline"><strong>{assignment.technician.name} · {assignment.technician.publicId}</strong><span className="badge" data-status={status}>{boardStatuses[status]}</span></div>
                  <dl className="order-facts">
                    <div><dt>Actual start (UTC)</dt><dd>{datedTime(assignment.actualStart)}</dd></div>
                    <div><dt>Actual end (UTC)</dt><dd>{datedTime(assignment.actualEnd)}</dd></div>
                    <div><dt>Actual duration</dt><dd>{assignment.actualMinutes == null ? '—' : `${assignment.actualMinutes} min`}</dd></div>
                  </dl>
                  {assignment.notes && <div><strong>Completion notes</strong><p className="report-notes">{assignment.notes}</p></div>}
                  {assignment.incompleteReason && <div><strong>Incomplete reason</strong><p className="report-notes">{assignment.incompleteReason}</p></div>}
                </article>;
              })}
            </section>}
            {canManage && board?.date === date && <TeamForm key={`${order.id}:${order.version}`} order={order} board={board} date={date} pending={pending} save={save} />}
            {canManage && <div className="inline">
              <form onSubmit={(event) => closeOrder(event, 'cancel')}><button className="danger small" disabled={!!pending}>{pending === 'cancel' ? 'Cancelling…' : 'Cancel order'}</button></form>
              <form onSubmit={(event) => closeOrder(event, 'remove')}><button className="danger small" disabled={!!pending}>{pending === 'remove' ? 'Removing…' : 'Remove order'}</button></form>
            </div>}
            <Link href={orderLink()} scroll={false}>Close order details</Link>
          </div>
        </section>
        {canManage && <section className="panel">
          <h2 className="panel-heading">Edit work order</h2>
          <form className="pad form-grid" key={`${order.id}:${order.version}`} onSubmit={edit}>
            <OrderFields order={order} skills={skills} />
            {!!order.assignments.length && <fieldset className="full choices"><legend>Scheduled team</legend>
              <label><input type="checkbox" name="releaseTeam" />Release the team and return this order to unassigned</label>
            </fieldset>}
            <div className="full"><button disabled={!!pending}>{pending === 'edit' ? 'Saving…' : 'Save changes'}</button></div>
          </form>
        </section>}
      </div>}
      {id && !order && <p className="message">Work order not found.</p>}
       <OrderTable orders={listed} technicians={technicians} statusLabels={orderLabels} date={date} orderLink={orderLink}
        onDateChange={(next) => void router.replace({ pathname: '/assign', query: { date: next, ...(id && { id }) } }, undefined, { scroll: false })}
        onRefresh={() => setRevision((value) => value + 1)}
        createButton={<button type="button" aria-expanded={showCreate} aria-controls="create-order" onClick={() => setShowCreate((value) => !value)}>{showCreate ? 'Close create form' : 'Create order'}</button>}>
        <div id="create-order" hidden={!showCreate}>
          {showCreate && <form className="pad form-grid filter-bar" aria-label="Create a work order" onSubmit={create}>
             <OrderFields skills={skills} skillKey={skillKey} />
            <div className="full"><button disabled={!!pending}>{pending === 'create' ? 'Saving…' : 'Save order'}</button></div>
          </form>}
        </div>
      </OrderTable>
    </div>}
  </main>;
}
