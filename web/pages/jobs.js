import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { api, demoDate, logout, requireRole, statuses, time } from '../api';
import DatePicker from '../components/DatePicker';

export default function Jobs() {
  const router = useRouter();
  const [date, setDate] = useState(demoDate);
  const [jobs, setJobs] = useState(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(null);

  useEffect(() => {
    if (!router.isReady || !requireRole(router, 'TECHNICIAN')) return;
    setJobs(null);
    setError('');
    let ignore = false;
    api(`/workload?date=${encodeURIComponent(date)}`).then((data) => {
      if (!ignore) setJobs(data.technicians.flatMap((row) => row.jobs));
    }).catch((error) => { if (!ignore) setError(error.message); });
    return () => { ignore = true; };
  }, [router.isReady, date]);

  async function progress(event, id, action) {
    event.preventDefault();
    setError('');
    setPending(id);
    const fields = new FormData(event.currentTarget);
    const body = action === 'complete' ? { notes: fields.get('notes'), actualMinutes: Number(fields.get('actualMinutes')) } : action === 'incomplete' ? { reason: fields.get('reason') } : {};
    try {
      const { workOrder, ...assignment } = await api(`/work-orders/${id}/${action}`, body);
      setJobs((jobs) => jobs?.map((row) => row.workOrder.id === id ? { ...assignment, workOrder: { ...row.workOrder, ...workOrder } } : row));
    } catch (error) { setError(error.message); }
    finally { setPending(null); }
  }

  return <main className="shell page">
    <header className="page-header">
      <h1>My jobs</h1>
      <nav aria-label="Page actions"><button type="button" className="small" onClick={logout}>Log out</button></nav>
    </header>
    <div className="filters">
      <DatePicker date={date} onChange={setDate} />
    </div>
    {error && <p className="message error" role="alert">{error}</p>}
    {!jobs && !error && <p className="message" role="status">Loading your jobs…</p>}
    {jobs?.length === 0 && <p className="message">No jobs for this date.</p>}
    {!!jobs?.length && <section className="panel">
      <h2 className="panel-heading" id="jobs-heading">Your schedule</h2>
      <div className="table-scroll" role="region" aria-labelledby="jobs-heading" tabIndex={0}>
        <table className="responsive-table" role="table">
          <thead role="rowgroup"><tr role="row"><th role="columnheader">Job</th><th role="columnheader">Address</th><th role="columnheader">Planned (UTC)</th><th role="columnheader">My status</th><th role="columnheader">Actual minutes</th><th role="columnheader">Notes / reason</th><th role="columnheader">Action</th></tr></thead>
          <tbody role="rowgroup">{jobs.map(({ workOrder: job, plannedStart, plannedEnd, actualStart, actualEnd, actualMinutes, notes, incompleteReason }) => {
            const status = job.status === 'CANCELLED' ? 'CANCELLED' : incompleteReason ? 'INCOMPLETE' : actualEnd ? 'COMPLETED' : actualStart ? 'IN_PROGRESS' : 'ASSIGNED';
            return <tr role="row" key={job.id}>
            <th role="rowheader" scope="row">{job.summary}</th><td role="cell" data-label="Address">{job.address}</td>
            <td role="cell" data-label="Planned (UTC)" className="time">{time(plannedStart)}–{time(plannedEnd)}</td>
            <td role="cell" data-label="My status"><span className="badge" data-status={status}>{status === 'INCOMPLETE' ? 'Incomplete' : statuses[status]}</span></td>
            <td role="cell" data-label="Actual minutes">{actualMinutes ?? '—'}</td>
            <td role="cell" data-label="Notes / reason">{incompleteReason || notes || <span className="muted">—</span>}</td>
            <td role="cell" data-label={['ASSIGNED', 'INCOMPLETE', 'IN_PROGRESS'].includes(status) ? 'Action' : undefined}>{['ASSIGNED', 'INCOMPLETE'].includes(status) && <form onSubmit={(event) => progress(event, job.id, 'start')}>
              <button className="small" disabled={!!pending}>{pending === job.id ? 'Starting…' : status === 'INCOMPLETE' ? 'Retry' : 'Start'}</button>
            </form>}
              {status === 'IN_PROGRESS' && <div className="stack">
                <form className="compact-form" onSubmit={(event) => progress(event, job.id, 'complete')}>
                  <label>Notes <textarea name="notes" required /></label>
                  <label>{actualMinutes ? 'Actual minutes (this attempt)' : 'Actual minutes'} <input name="actualMinutes" type="number" min="1" max="2147483647" step="1" required /></label>
                  <button className="small" disabled={!!pending}>Complete</button>
                </form>
                <details>
                  <summary>Mark incomplete</summary>
                  <form className="compact-form" onSubmit={(event) => progress(event, job.id, 'incomplete')}>
                    <label>Reason <textarea name="reason" required /></label>
                    <button className="small" disabled={!!pending}>Save as incomplete</button>
                  </form>
                </details>
              </div>}
            </td>
          </tr>;
          })}</tbody>
        </table>
      </div>
    </section>}
  </main>;
}
