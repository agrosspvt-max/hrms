const filterLabels = {
  employee: 'Employee',
  applied: 'Applied',
  type: 'Type',
  from: 'From',
  to: 'To',
  status: 'Status',
};

const typeOptions = ['casual', 'sick', 'paid', 'unpaid', 'other'];
const statusOptions = ['pending', 'approved', 'rejected', 'revoked'];
const capitalize = (value) => value.charAt(0).toUpperCase() + value.slice(1);

const localDay = (value) => {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, '0')).join('-');
};

const dateMatches = (value, bounds) => {
  if (!bounds?.start && !bounds?.end) return true;
  return Boolean(value && (!bounds.start || value >= bounds.start) && (!bounds.end || value <= bounds.end));
};

export function matchesLeaveFilters(leave, filters) {
  return (!filters.employee || String(leave.employee?._id) === filters.employee)
    && (!filters.type || leave.leaveType === filters.type)
    && (!filters.status || leave.status === filters.status)
    && dateMatches(localDay(leave.createdAt), filters.applied)
    && dateMatches(leave.fromDate?.slice(0, 10), filters.from)
    && dateMatches(leave.toDate?.slice(0, 10), filters.to);
}

export function hasFilter(value) {
  return typeof value === 'object' ? Boolean(value?.start || value?.end) : Boolean(value);
}

export function LeaveFilterHeader({ field, open, value, onToggle }) {
  return (
    <th scope="col">
      <button type="button"
        className={`inline-flex items-center gap-1 whitespace-nowrap rounded text-left hover:underline ${hasFilter(value) ? 'text-brand-700 dark:text-brand-300' : ''}`}
        aria-label={`Filter by ${filterLabels[field]}`}
        aria-expanded={open}
        onClick={onToggle}>
        {filterLabels[field]}
        <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="M2 3h12L9 8v4l-2 1V8L2 3Z" fill={hasFilter(value) ? 'currentColor' : 'none'} />
        </svg>
      </button>
    </th>
  );
}

export function LeaveFilterControls({ field, value, employees, onChange, onClose }) {
  const dateField = ['applied', 'from', 'to'].includes(field);
  const options = field === 'employee'
    ? employees.map((employee) => ({ value: String(employee._id), label: [employee.name, employee.employeeId].filter(Boolean).join(' · ') }))
    : (field === 'type' ? typeOptions : statusOptions).map((option) => ({ value: option, label: capitalize(option) }));
  const dateLabel = { applied: 'Applied date', from: 'Leave start date', to: 'Leave end date' };

  return (
    <div className="flex flex-wrap items-end gap-2" role="group" aria-label={`${filterLabels[field]} filter`}>
      {dateField ? (
        <>
          <label className="text-xs normal-case">
            {dateLabel[field]} on or after
            <input type="date" className="input mt-1 block" value={value?.start || ''} max={value?.end || undefined}
              onChange={(event) => onChange({ ...value, start: event.target.value })} />
          </label>
          <label className="text-xs normal-case">
            {dateLabel[field]} on or before
            <input type="date" className="input mt-1 block" value={value?.end || ''} min={value?.start || undefined}
              onChange={(event) => onChange({ ...value, end: event.target.value })} />
          </label>
        </>
      ) : (
        <label className="text-xs normal-case">
          {filterLabels[field]}
          <select className="input mt-1 block max-w-xs" value={value || ''} onChange={(event) => onChange(event.target.value)}>
            <option value="">All {field === 'employee' ? 'employees' : field === 'type' ? 'types' : 'statuses'}</option>
            {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
      )}
      <button type="button" className="btn-ghost text-xs" disabled={!hasFilter(value)} onClick={() => onChange(dateField ? {} : '')}>Clear</button>
      <button type="button" className="btn-secondary text-xs" onClick={onClose}>Done</button>
    </div>
  );
}
