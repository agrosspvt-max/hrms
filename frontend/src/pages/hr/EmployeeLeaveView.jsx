import { useEffect, useState } from 'react';
import api from '../../api/axios';
import { EmptyState, Loader } from '../../components/Loader.jsx';
import Modal from '../../components/Modal.jsx';
import { errMsg, fmtDate } from '../../utils/helpers';
import { subscribe } from '../../realtime';

const eventLabels = {
  applied: 'Applied',
  approved: 'Approved',
  rejected: 'Rejected',
  edited: 'Modified after approval',
  holiday: 'Recalculated after calendar change',
  revoked: 'Revoked',
  reopened: 'Reopened for review',
};
const fieldLabels = {
  leaveType: 'Leave type', fromDate: 'Start date', toDate: 'End date',
  dayType: 'Day type', days: 'Leave days', paid: 'Payment', reason: 'Reason', hrNote: 'Approver note',
};
const capitalize = (value) => value ? value.charAt(0).toUpperCase() + value.slice(1) : '—';
const dayCount = (value) => new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value);
const leaveDate = (value) => value ? new Date(value).toLocaleDateString(undefined, {
  day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC',
}) : '—';

function changeValue(field, value) {
  if (value == null || value === '') return '—';
  if (field === 'paid') return value ? 'Paid' : 'Unpaid';
  if (field === 'fromDate' || field === 'toDate') return leaveDate(value);
  if (field === 'leaveType' || field === 'dayType') return capitalize(value);
  return String(value);
}

function LoadError({ message, onRetry }) {
  return (
    <div className="flex flex-wrap items-center gap-3 p-4" role="alert">
      <span className="text-sm text-red-700 dark:text-red-300">{message}</span>
      <button type="button" className="btn-secondary text-xs" onClick={onRetry}>Retry</button>
    </div>
  );
}

export default function EmployeeLeaveView({ audience }) {
  const [employees, setEmployees] = useState(null);
  const [selected, setSelected] = useState(null);
  const [error, setError] = useState('');
  const [requestVersion, setRequestVersion] = useState(0);
  const [search, setSearch] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    api.get('/leaves/employee-summary', { params: { audience }, signal: controller.signal })
      .then(({ data }) => { if (!controller.signal.aborted) { setEmployees(data); setError(''); } })
      .catch((err) => { if (!controller.signal.aborted) setError(errMsg(err)); });
    return () => controller.abort();
  }, [audience, requestVersion]);

  useEffect(() => {
    const refresh = () => setRequestVersion((version) => version + 1);
    return subscribe('leave:decision', refresh);
  }, []);

  const query = search.trim().toLowerCase();
  const visible = employees?.filter((employee) =>
    `${employee.name || ''} ${employee.employeeId || ''}`.toLowerCase().includes(query));
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <input type="search" className="input max-w-xs" placeholder="Search by name or employee ID"
          aria-label="Search employees" value={search} onChange={(event) => setSearch(event.target.value)} />
        <p className="text-xs text-slate-500">Paid and unpaid totals include all approved requests.</p>
      </div>
      <div className="card overflow-x-auto">
        {error ? <LoadError message={error} onRetry={() => { setError(''); setRequestVersion((version) => version + 1); }} />
          : !employees ? <Loader />
          : visible.length === 0 ? <EmptyState title="No employees found" />
          : (
            <table className="table">
              <thead><tr>
                <th scope="col">Employee</th>
                <th scope="col" className="whitespace-nowrap">Remaining days</th>
                <th scope="col" className="whitespace-nowrap">Paid days</th>
                <th scope="col" className="whitespace-nowrap">Unpaid days</th>
                <th scope="col"><span className="sr-only">Leave history</span></th>
              </tr></thead>
              <tbody>
                {visible.map((employee) => (
                  <tr key={employee._id}>
                    <td className="font-medium">
                      {employee.name}
                      {employee.role === 'hr' && <span className="ml-2 badge-blue">HR</span>}
                      {employee.role === 'super_admin' && <span className="ml-2 badge-amber">Super Admin</span>}
                      {employee.status === 'inactive' && <span className="ml-2 badge-gray">Inactive</span>}
                      <div className="text-xs text-slate-500">{employee.employeeId}</div>
                    </td>
                    <td className="font-semibold tabular-nums">{dayCount(employee.remaining)}</td>
                    <td className="tabular-nums">{dayCount(employee.paidDays)}</td>
                    <td className="tabular-nums">{dayCount(employee.unpaidDays)}</td>
                    <td className="text-right">
                      <button type="button" className="btn-ghost text-lg" onClick={() => setSelected(employee)}
                        aria-label={`View leave timeline for ${employee.name}`} aria-haspopup="dialog" title="View leave timeline">
                        <span aria-hidden="true">⋯</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </div>
      {selected && <LeaveTimeline employee={selected} version={requestVersion} onClose={() => setSelected(null)} />}
    </div>
  );
}

function LeaveTimeline({ employee, version, onClose }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    api.get(`/leaves/employees/${employee._id}/timeline`, { signal: controller.signal })
      .then(({ data }) => { if (!controller.signal.aborted) { setItems(data); setError(''); } })
      .catch((err) => { if (!controller.signal.aborted) setError(errMsg(err)); });
    return () => controller.abort();
  }, [employee._id, version, retry]);

  return (
    <Modal open size="lg" title={`Leave timeline · ${employee.name}`} onClose={onClose}
      footer={<button type="button" className="btn-secondary" onClick={onClose}>Close</button>}>
      {error ? <LoadError message={error} onRetry={() => { setError(''); setRetry((value) => value + 1); }} />
        : !items ? <Loader />
        : items.length === 0 ? <EmptyState title="No leave requests for this employee" />
        : (
          <div className="space-y-4">
            {items.map((leave) => (
              <section key={leave._id} className="rounded-xl border border-slate-200 dark:border-slate-700">
                <div className="flex flex-wrap justify-between gap-2 rounded-t-xl bg-slate-50 p-3">
                  <div>
                    <h2 className="text-sm font-semibold">{capitalize(leave.leaveType)} leave</h2>
                    <div className="text-xs text-slate-500">
                      {leaveDate(leave.fromDate)} – {leaveDate(leave.toDate)} · {dayCount(leave.days)} day(s)
                    </div>
                  </div>
                  <span className={leave.status === 'approved' ? 'badge-green' : leave.status === 'pending' ? 'badge-amber' : 'badge-gray'}>
                    {capitalize(leave.status)}
                  </span>
                </div>
                {leave.reason && <p className="px-4 pt-3 text-sm text-slate-600">{leave.reason}</p>}
                <ol className="mx-5 my-4 space-y-4 border-l border-slate-200 pl-4 dark:border-slate-700">
                  {leave.events.map((event, index) => <TimelineEvent key={`${event.kind}-${event.at}-${index}`} event={event} />)}
                </ol>
              </section>
            ))}
          </div>
        )}
    </Modal>
  );
}

function TimelineEvent({ event }) {
  const balanceChange = event.balanceChange;
  return (
    <li className="relative text-sm">
      <span aria-hidden="true" className="absolute -left-[21px] top-1.5 h-2 w-2 rounded-full bg-brand-500" />
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <strong className="text-slate-800">{eventLabels[event.kind]}{event.modified ? ' with modifications' : ''}</strong>
        <span className="text-xs text-slate-500">
          {event.at ? `${fmtDate(event.at)} · ${new Date(event.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}` : 'Date unavailable'}
        </span>
      </div>
      {event.actor && <p className="text-xs text-slate-500">By {event.actor}</p>}
      {event.details && (
        <p className="text-xs text-slate-600">
          {capitalize(event.details.leaveType)} · {leaveDate(event.details.fromDate)} – {leaveDate(event.details.toDate)}
          {' · '}{dayCount(event.details.days)} day(s){event.details.dayType === 'half' ? ' · Half day' : ''}
          {event.kind === 'approved' ? (event.details.paid ? ' · Paid' : ' · Unpaid') : ''}
        </p>
      )}
      {event.changes?.length > 0 && (
        <ul className="mt-1 space-y-1 text-xs text-slate-600">
          {event.changes.map(({ field, from, to }) => (
            <li key={field}>{fieldLabels[field] || field} · {changeValue(field, from)} → {changeValue(field, to)}</li>
          ))}
        </ul>
      )}
      {balanceChange != null && (
        <p className="mt-1 text-xs font-medium text-slate-700">
          {balanceChange > 0 && `${dayCount(balanceChange)} day(s) deducted from balance`}
          {balanceChange < 0 && `${dayCount(-balanceChange)} day(s) restored to balance`}
          {balanceChange === 0 && 'Balance deduction: 0 days'}
        </p>
      )}
      {event.note && <p className="mt-1 whitespace-pre-wrap break-words text-xs text-slate-600">{event.note}</p>}
    </li>
  );
}
