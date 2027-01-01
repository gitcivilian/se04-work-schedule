import Link from 'next/link';
import { useState } from 'react';
import { time } from '../api';
import { availabilityLabels, filterOrders } from '../order-list.mjs';
import DatePicker from './DatePicker';

function TechnicianFilter({ technicians, selected, setSelected }) {
  const [query, setQuery] = useState('');
  const picked = new Set(selected);
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = technicians.filter(({ name, publicId }) => {
    const text = `${name} ${publicId}`.toLowerCase();
    return terms.every((term) => text.includes(term));
  });

  return <details className="technician-filter">
    <summary>Technicians{selected.length ? ` (${selected.length} selected)` : ''}</summary>
    <div className="technician-filter-panel">
      <label>Search by name or ID <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      <div className="inline">
        <button type="button" disabled={!selected.length} onClick={() => setSelected([])}>Clear selection</button>
      </div>
      <p className="field-note" role="status">{matches.length} of {technicians.length} technicians shown.</p>
      {matches.length ? <fieldset className="choices technician-filter-list" aria-label="Filter by technicians">
        {matches.map(({ id, publicId, name }) => <label key={id} className="technician-option">
          <input type="checkbox" checked={picked.has(id)} onChange={(event) => {
            const checked = event.target.checked;
            setSelected((current) => checked ? [...current, id] : current.filter((value) => value !== id));
          }} /><span>{name} · {publicId}</span>
        </label>)}
      </fieldset> : <p className="field-note">No technicians match your search.</p>}
    </div>
  </details>;
}

export default function OrderTable({ orders, technicians, statusLabels, date, orderLink, onDateChange, onRefresh, createButton, children }) {
  const [sort, setSort] = useState('oldest');
  const [priority, setPriority] = useState('');
  const [added, setAdded] = useState('');
  const [status, setStatus] = useState('');
  const [availability, setAvailability] = useState('');
  const [scheduled, setScheduled] = useState('');
  const [selected, setSelected] = useState([]);
  const [technicianFilterKey, setTechnicianFilterKey] = useState(0);
  const visible = filterOrders(orders, { sort, priority, added, status, availability, scheduled, technicians: selected });

  return <section className="panel" aria-labelledby="orders-heading">
    <div className="panel-heading panel-toolbar">
      <h2 id="orders-heading">All work orders</h2>
      {createButton}
    </div>
    {children}
    <div className="filter-bar" aria-label="Work order filters" role="group">
      <div className="filters primary-order-filters">
        <label>Sort by <select value={sort} onChange={(event) => setSort(event.target.value)}>
          <option value="oldest">Date added: oldest first</option>
          <option value="newest">Date added: newest first</option>
          <option value="priority-high">Priority: high to low</option>
          <option value="priority-low">Priority: low to high</option>
        </select></label>
        <label>Priority <select value={priority} onChange={(event) => setPriority(event.target.value)}>
          <option value="">All priorities</option>
          {[...new Set(orders.map((order) => order.priority))].sort((a, b) => a - b).map((value) => <option key={value}>{value}</option>)}
        </select></label>
        <DatePicker date={added} label="Date added (UTC)" onChange={setAdded} allowEmpty />
        <DatePicker date={scheduled} label="Scheduled date (UTC)" onChange={setScheduled} allowEmpty />
        <label>Status <select value={status} onChange={(event) => setStatus(event.target.value)}>
          <option value="">All statuses</option>
          {Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <div className="filters availability-filters" role="group" aria-label="Daily availability">
          <DatePicker date={date} label="Availability date (UTC)" onChange={onDateChange} />
          <label>Availability <select value={availability} onChange={(event) => setAvailability(event.target.value)}>
            <option value="">All availability</option>
            {Object.entries(availabilityLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
        </div>
        <button type="button" onClick={() => {
          setSort('oldest'); setPriority(''); setAdded(''); setStatus(''); setAvailability(''); setScheduled('');
          setSelected([]); setTechnicianFilterKey((key) => key + 1);
        }}>Clear filters</button>
        <button type="button" onClick={onRefresh}>Refresh</button>
      </div>
      <TechnicianFilter key={technicianFilterKey} technicians={technicians} selected={selected} setSelected={setSelected} />
    </div>
    <p className="pad field-note" role="status">Showing {visible.length} of {orders.length} orders.</p>
    {!!visible.length && <div className="table-scroll">
      <table className="responsive-table" role="table">
         <thead role="rowgroup"><tr role="row">{['Order', 'Date added', 'Priority', 'Status', 'Technician IDs / availability', 'Scheduled (UTC)', 'Action'].map((label) =>
          <th key={label} role="columnheader" scope="col">{label}</th>)}</tr></thead>
        <tbody role="rowgroup">{visible.map((order) => {
          const slot = order.assignments[0];
          const action = order.status === 'PLANNED' ? 'Assign' : order.status === 'ASSIGNED' ? 'Manage' : 'View';
          return <tr key={order.id} role="row">
            <th role="rowheader" scope="row">{order.summary}<div className="field-note">{order.customerRef}</div></th>
            <td role="cell" data-label="Date added">{order.createdAt?.slice(0, 10) ?? 'Unknown'}</td>
            <td role="cell" data-label="Priority">{order.priority}</td>
            <td role="cell" data-label="Status"><span className="badge" data-status={order.displayStatus}>{statusLabels[order.displayStatus]}</span></td>
            <td role="cell" data-label="Technician IDs / availability">{slot ? order.assignments.map(({ technician }) => technician.publicId).join(', ')
              : order.availability ? <>{availabilityLabels[order.availability]}<div className="field-note">{order.nextAvailableDate
                ? `First full opening: ${order.nextAvailableDate}` : 'No full opening in the next 30 days'}</div></> : '—'}</td>
            <td role="cell" data-label="Scheduled (UTC)">{slot ? `${slot.plannedStart.slice(0, 10)} · ${time(slot.plannedStart)}–${time(slot.plannedEnd)}` : '—'}</td>
            <td role="cell" data-label="Action"><Link className="touch-link" aria-label={`${action} ${order.summary}`} href={orderLink(order.id)} scroll={false}>{action}</Link></td>
          </tr>;
        })}</tbody>
      </table>
    </div>}
  </section>;
}
