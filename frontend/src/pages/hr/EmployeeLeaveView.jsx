import { useEffect, useState } from 'react';
import api from '../../api/axios';
import { EmptyState, Loader } from '../../components/Loader.jsx';
import Modal from '../../components/Modal.jsx';
import { errMsg, fmtDate } from '../../utils/helpers';
import { subscribe } from '../../realtime';
import { LeaveOverrideBadge, isFullyOverridden } from '../../components/LeaveOverride.jsx';

const eventLabels = {
  applied: 'Applied',
  approved: 'Approved',
  rejected: 'Rejected',
  edited: 'Modified after approval',
  holiday: 'Recalculated after calendar change',
  revoked: 'Revoked',
  reopened: 'Reopened for review',
  attendance: 'Changed in Attendance',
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

// `adjustment` = stored used minus the recorded paid days.  Negative means the
// balance was adjusted in the employee's favour (more remaining).
const adjustmentText = (adjustment) =>
  `${adjustment < 0 ? '+' : '−'}${dayCount(Math.abs(adjustment))} manual balance adjustment`;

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
        <p className="text-xs text-slate-500">Paid days include approved paid leave and days marked Paid in Attendance.</p>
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
                    <td className="tabular-nums">
                      <span className="font-semibold">{dayCount(employee.remaining)}</span>
                      {employee.adjustment !== 0 && (
                        <div className="text-xs text-slate-500">{adjustmentText(employee.adjustment)}</div>
                      )}
                    </td>
                    <td className="tabular-nums">
                      {dayCount(employee.paidDays)}
                      {employee.attendancePaidDays > 0 && (
                        <div className="text-xs text-slate-500">incl. {dayCount(employee.attendancePaidDays)} marked in Attendance</div>
                      )}
                    </td>
                    <td className="tabular-nums">
                      {dayCount(employee.unpaidDays)}
                      {employee.overLimit > 0 && (
                        <div className="text-xs text-slate-500">incl. {dayCount(employee.overLimit)} over allowance</div>
                      )}
                    </td>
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
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    api.get(`/leaves/employees/${employee._id}/timeline`, { signal: controller.signal })
      .then((response) => { if (!controller.signal.aborted) { setData(response.data); setError(''); } })
      .catch((err) => { if (!controller.signal.aborted) setError(errMsg(err)); });
    return () => controller.abort();
  }, [employee._id, version, retry]);
  const items = data?.leaves;
  const marks = data?.attendanceMarks || [];

  return (
    <Modal open size="lg" title={`Leave timeline · ${employee.name}`} onClose={onClose}
      footer={<button type="button" className="btn-secondary" onClick={onClose}>Close</button>}>
      {error ? <LoadError message={error} onRetry={() => { setError(''); setRetry((value) => value + 1); }} />
        : !items ? <Loader />
        : (
          <div className="space-y-4">
            <BalanceSummary balance={data.balance} />
            {marks.length > 0 && <AttendanceMarks marks={marks} />}
            {items.length === 0 && <EmptyState title="No leave requests for this employee" />}
            {items.map((leave) => (
              <section key={leave._id} className="rounded-xl border border-slate-200 dark:border-slate-700">
                <div className="flex flex-wrap justify-between gap-2 rounded-t-xl bg-slate-50 p-3">
                  <div>
                    <h2 className="text-sm font-semibold">{capitalize(leave.leaveType)} leave</h2>
                    <div className="text-xs text-slate-500">
                      {leaveDate(leave.fromDate)} – {leaveDate(leave.toDate)} · {dayCount(leave.days)} day(s)
                    </div>
                  </div>
                  {isFullyOverridden(leave) ? <LeaveOverrideBadge override={leave.attendanceOverride} /> : (
                    <span className={leave.status === 'approved' ? 'badge-green' : leave.status === 'pending' ? 'badge-amber' : 'badge-gray'}>
                      {capitalize(leave.status)}
                    </span>
                  )}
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

function BalanceSummary({ balance }) {
  const rows = [
    ['Yearly allowance', balance.allowance, ''],
    ['Approved paid leave', balance.leavePaidDays, '−'],
    ['Marked paid in Attendance', balance.attendancePaidDays, '−'],
    ...(balance.attendanceRestoredDays > 0
      ? [['Leave days marked Present / Unpaid in Attendance', balance.attendanceRestoredDays, '+']] : []),
  ];
  return (
    <section className="rounded-xl border border-slate-200 p-3 dark:border-slate-700" aria-label="How the remaining balance adds up">
      <h2 className="mb-2 text-sm font-semibold">Leave balance</h2>
      <dl className="space-y-1 text-sm">
        {rows.map(([label, value, sign]) => (
          <div key={label} className="flex justify-between gap-3">
            <dt className="text-slate-600">{label}</dt>
            <dd className="tabular-nums">{value > 0 ? sign : ''}{dayCount(value)}</dd>
          </div>
        ))}
        {balance.adjustment !== 0 && (
          <div className="flex justify-between gap-3">
            <dt className="text-slate-600">Manual balance adjustment</dt>
            <dd className="tabular-nums">{balance.adjustment < 0 ? '+' : '−'}{dayCount(Math.abs(balance.adjustment))}</dd>
          </div>
        )}
        {balance.overLimit > 0 && (
          <div className="flex justify-between gap-3">
            <dt className="text-slate-600">Over allowance, counted as unpaid</dt>
            <dd className="tabular-nums">+{dayCount(balance.overLimit)}</dd>
          </div>
        )}
        <div className="flex justify-between gap-3 border-t border-slate-200 pt-1 font-semibold dark:border-slate-700">
          <dt>Remaining</dt>
          <dd className="tabular-nums">{dayCount(balance.remaining)}</dd>
        </div>
      </dl>
      {balance.adjustment !== 0 && (
        <p className="mt-2 text-xs text-slate-500">
          The stored balance differs from the recorded leave by {dayCount(Math.abs(balance.adjustment))} day(s).
          This comes from a manual edit to Used in the employee's profile, such as an opening balance
          entered when the employee was added.
        </p>
      )}
    </section>
  );
}

function AttendanceMarks({ marks }) {
  const total = marks.reduce((sum, mark) => sum + mark.days, 0);
  return (
    <section className="rounded-xl border border-slate-200 dark:border-slate-700">
      <div className="flex flex-wrap justify-between gap-2 rounded-t-xl bg-slate-50 p-3">
        <div>
          <h2 className="text-sm font-semibold">Marked as paid leave in Attendance</h2>
          <div className="text-xs text-slate-500">Days set to Paid directly in Attendance, with no leave request covering them</div>
        </div>
        <span className="badge-blue">{dayCount(total)} day(s)</span>
      </div>
      <ol className="mx-5 my-4 space-y-3 border-l border-slate-200 pl-4 dark:border-slate-700">
        {marks.map((mark) => (
          <li key={mark._id} className="relative text-sm">
            <span aria-hidden="true" className="absolute -left-[21px] top-1.5 h-2 w-2 rounded-full bg-brand-500" />
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <strong className="text-slate-800">
                {leaveDate(mark.date)} · {mark.status === 'half_paid' ? 'Half day (Paid)' : 'Full day (Paid)'}
              </strong>
              {mark.at && <span className="text-xs text-slate-500">Marked {fmtDate(mark.at)}</span>}
            </div>
            {mark.actor && <p className="text-xs text-slate-500">By {mark.actor}</p>}
            <p className="mt-1 text-xs font-medium text-slate-700">{dayCount(mark.days)} day(s) deducted from balance</p>
            {mark.note && <p className="mt-1 whitespace-pre-wrap break-words text-xs text-slate-600">{mark.note}</p>}
          </li>
        ))}
      </ol>
    </section>
  );
}

function TimelineEvent({ event }) {
  const balanceChange = event.balanceChange;
  return (
    <li className="relative text-sm">
      <span aria-hidden="true" className="absolute -left-[21px] top-1.5 h-2 w-2 rounded-full bg-brand-500" />
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <strong className="text-slate-800">
          {event.kind === 'attendance' ? `Marked ${event.label} in Attendance` : eventLabels[event.kind]}
          {event.modified ? ' with modifications' : ''}
        </strong>
        <span className="text-xs text-slate-500">
          {event.at ? `${fmtDate(event.at)} · ${new Date(event.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}` : 'Date unavailable'}
        </span>
      </div>
      {event.actor && <p className="text-xs text-slate-500">By {event.actor}</p>}
      {event.kind === 'attendance' && event.date && (
        <p className="text-xs text-slate-600">Leave day {leaveDate(event.date)} is no longer charged as leave</p>
      )}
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
