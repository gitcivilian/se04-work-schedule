import { useId } from 'react';

export default function DatePicker({ date, onChange, label = 'Date (UTC)', allowEmpty = false }) {
  const inputId = useId();
  function move(amount) {
    const current = date ? new Date(`${date}T00:00:00Z`) : new Date();
    if (Number.isNaN(+current)) return;
    current.setUTCDate(current.getUTCDate() + amount);
    const next = current.toISOString().split('T')[0];
    if (/^\d{4}-\d{2}-\d{2}$/.test(next) && !next.startsWith('0000-')) onChange(next);
  }

  return <div className="date-picker" role="group" aria-label={label} tabIndex={0} onKeyDown={(event) => {
    if (event.target.tagName === 'INPUT' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      move(event.key === 'ArrowLeft' ? -1 : 1);
    }
  }}>
    <label htmlFor={inputId}>{label}</label>
    <div className="date-picker-controls">
      <button type="button" className="small" aria-label="Previous day" onClick={() => move(-1)}>←</button>
      <input id={inputId} type="date" value={date} onChange={(event) => {
        if (allowEmpty || event.target.value) onChange(event.target.value);
      }} />
      <button type="button" className="small" aria-label="Next day" onClick={() => move(1)}>→</button>
    </div>
  </div>;
}
