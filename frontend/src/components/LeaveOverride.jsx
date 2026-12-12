// Days of an approved leave that HR later marked differently in Attendance
// (e.g. Present).  The backend sends `attendanceOverride` on each leave:
//   { days:[{date,label,restored}], restored, chargedDays, fullyOverridden, label }

const count = (value) => new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value);
const shortDate = (value) => new Date(value).toLocaleDateString(undefined, {
  day: '2-digit', month: 'short', timeZone: 'UTC',
});

/** Badge shown instead of "Approved" when every leave day was overridden. */
export function LeaveOverrideBadge({ override }) {
  return (
    <span className="badge-blue" title="Approved leave, then changed by HR in Attendance">
      {override.label === 'Changed in Attendance' ? override.label : `Marked ${override.label}`}
    </span>
  );
}

/** One-line explanation under the status: which days, and what came back to the balance. */
export function LeaveOverrideNote({ override, className = '' }) {
  if (!override?.days?.length) return null;
  const dayList = override.days.map((d) => `${shortDate(d.date)} ${d.label}`).join(', ');
  return (
    <div className={`text-[11px] leading-snug text-slate-500 ${className}`}>
      {override.fullyOverridden ? 'Approved, then marked in Attendance' : 'Marked in Attendance'}: {dayList}
      {override.restored > 0 && <> · {count(override.restored)} day(s) restored to balance</>}
    </div>
  );
}

/** True when the leave should show the override badge instead of Approved. */
export const isFullyOverridden = (lv) => lv?.status === 'approved' && Boolean(lv.attendanceOverride?.fullyOverridden);
