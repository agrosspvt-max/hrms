/**
 * leaveAccounting
 *
 * Single source of truth for "how much paid leave is consumed on a given
 * day" so that leave balances are deducted exactly ONCE per day, no matter
 * which subsystem touches the day:
 *
 *   - leaveController.decide  : deducts a leave's days when HR APPROVES it.
 *   - attendanceController     : HR manually overrides a day's status.
 *   - submissionController     : auto half-day at submission time.
 *
 * The rule the business cares about (see spec):
 *   A manual attendance override is an attendance-STATE correction, not a
 *   new leave transaction.  If an approved paid leave already deducted the
 *   balance for that day, an override to the matching paid status must NOT
 *   deduct again.
 *
 * We achieve idempotency by treating the day's total paid-leave units as a
 * target, subtracting whatever an approved paid leave already accounts for,
 * and letting the override deduct ONLY the remaining difference.  That
 * remaining amount is persisted on the Attendance record as `leaveDelta`,
 * so clearing the override refunds exactly its own contribution and never
 * the approval's.
 */

const Leave = require('../models/Leave');
const { startOfDay } = require('./dateHelpers');

// Paid-leave units consumed by an attendance status.  Only the two "paid
// leave" statuses draw down the balance; everything else is 0.
const STATUS_LEAVE_UNITS = { half_paid: 0.5, full_paid: 1 };

/**
 * Target paid-leave units a day should consume given an attendance status.
 */
const leaveUnitsForStatus = (status) => STATUS_LEAVE_UNITS[status] || 0;

/**
 * Paid-leave units ALREADY deducted from the balance for this employee/day
 * via an approved PAID leave record (unpaid approved leaves never touch the
 * balance, so they count as 0).  A half-day leave contributes 0.5, a
 * full-day leave 1; the total is capped at 1 (a single day can't consume
 * more than one leave unit).
 */
const approvedPaidLeaveUnitsForDay = async (employeeId, day) => {
  const d = startOfDay(day);
  const leaves = await Leave.find({
    employee: employeeId,
    status: 'approved',
    paid: true,
    fromDate: { $lte: d },
    toDate: { $gte: d },
  }).select('dayType');
  if (leaves.length === 0) return 0;

  // A holiday or weekly off inside the leave window was never charged by the
  // leave (effectiveLeaveDays skips it), so the leave covers nothing there.
  if (await isNonWorkingDay(employeeId, d)) return 0;

  let units = 0;
  for (const lv of leaves) units += lv.dayType === 'half' ? 0.5 : 1;
  return Math.min(units, 1);
};

/** The employee's weekly off or a company holiday (Holiday list or holiday Event). */
const isNonWorkingDay = async (employeeId, day) => {
  const User = require('../models/User');
  const { holidayDaySet } = require('../services/eventOccurrences');
  const d = startOfDay(day);
  const user = await User.findById(employeeId).select('weeklyOff').lean();
  const weeklyOff = Array.isArray(user?.weeklyOff) && user.weeklyOff.length ? user.weeklyOff : [0];
  if (weeklyOff.includes(d.getUTCDay())) return true;
  const holidays = await holidayDaySet(d, d);
  return holidays.has(d.toISOString().slice(0, 10));
};

/**
 * Compute the incremental leave-balance change a manual override should
 * apply, so that a day is never double-deducted.
 *
 * @param {number} targetUnits        units the new status wants the day to consume
 * @param {number} approvalUnits      units an approved paid leave already deducted
 * @param {number} existingOverrideDelta units a PRIOR manual override on this day deducted
 *
 * Returns { overrideDelta, balanceChange } where:
 *   - overrideDelta  = units this override itself is responsible for
 *                      (persist on Attendance.leaveDelta).  SIGNED: a mark
 *                      that uses LESS of the day than the approved leave
 *                      (Present, Unpaid, Absent, or Half Paid on a full-day
 *                      leave) is negative -- the attendance mark is the
 *                      record of what happened that day, so the leave stops
 *                      charging the part the employee did not take as paid
 *                      leave.  Clearing the mark charges it again.
 *   - balanceChange  = amount to add to leaveBalance.used right now
 *                      (overrideDelta minus what the prior override took)
 */
const computeOverrideLeaveDelta = ({ targetUnits, approvalUnits, existingOverrideDelta = 0 }) => {
  // Only deduct the part of the target NOT already covered by an approval.
  const overrideDelta = round2(targetUnits - approvalUnits);
  const balanceChange = round2(overrideDelta - existingOverrideDelta);
  return { overrideDelta, balanceChange };
};

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * THE leave-balance lock: nobody (HR and Super Admin included) may take more
 * paid leave than the employee has left.  Returns the refusal message when
 * charging `charge` more days would pass the yearly allowance, else null.
 * Giving days back (charge <= 0) is always allowed, even on a balance that is
 * already negative.
 */
const balanceShortfall = (user, charge) => {
  const need = round2(Number(charge) || 0);
  if (need <= 0) return null;
  const allowance = user?.leaveBalance?.yearlyAllowance ?? 12;
  const used = Number(user?.leaveBalance?.used) || 0;
  if (round2(used + need) <= allowance) return null;
  const left = Math.max(0, round2(allowance - used));
  return `Not enough leave balance: ${user?.name || 'this employee'} has ${left} day(s) left and this needs ${need}. Use Unpaid instead.`;
};

/**
 * Baseline 0 for direct edits of the balance fields: an edit may not push
 * remaining below zero (or further below, if it already is).
 */
const balanceEditError = (user, next = {}) => {
  const bal = user?.leaveBalance || {};
  const left = (b) => (Number(b.yearlyAllowance ?? 12)) - (Number(b.used) || 0);
  const after = left({
    yearlyAllowance: next.yearlyAllowance ?? bal.yearlyAllowance,
    used: next.used ?? bal.used,
  });
  if (after >= 0 || after >= left(bal)) return null;
  return `Leave balance cannot go below 0: this would leave ${user?.name || 'this employee'} at ${round2(after)} day(s).`;
};

/**
 * How much the existing manual attendance marks in [from, to] will move the
 * balance once a leave changes -- computed BEFORE saving, so the lock can
 * judge the net charge of an approval or edit.  `coverage` is the paid leave
 * as it is about to be ({ from, to, dayType }), or null if it will not be paid.
 */
const projectedMarkChange = async ({ employeeId, from, to, coverage = null, leaveId = null }) => {
  const Attendance = require('../models/Attendance');
  const marks = await Attendance.find({
    employee: employeeId, source: 'manual',
    date: { $gte: startOfDay(from), $lte: startOfDay(to) },
  }).select('date status leaveDelta');
  let change = 0;
  for (const row of marks) {
    const d = startOfDay(row.date);
    // eslint-disable-next-line no-await-in-loop
    const others = await Leave.find({
      employee: employeeId, status: 'approved', paid: true, fromDate: { $lte: d }, toDate: { $gte: d },
    }).select('dayType');
    let covered = others.filter((l) => String(l._id) !== String(leaveId))
      .reduce((sum, l) => sum + (l.dayType === 'half' ? 0.5 : 1), 0);
    if (coverage && d >= startOfDay(coverage.from) && d <= startOfDay(coverage.to)) {
      covered += coverage.dayType === 'half' ? 0.5 : 1;
    }
    // eslint-disable-next-line no-await-in-loop
    if (covered > 0 && await isNonWorkingDay(employeeId, d)) covered = 0;
    const expected = round2(leaveUnitsForStatus(row.status) - Math.min(covered, 1));
    change = round2(change + expected - (Number(row.leaveDelta) || 0));
  }
  return change;
};

/**
 * Keep every MANUAL attendance mark in [from, to] carrying exactly
 * units(status) - approvedLeaveUnits (signed) -- the same rule the
 * attendance paths apply when a day is marked, re-applied after the LEAVE side
 * changes.  Without it the order of events decided the balance:
 *
 *   HR marks the day Full Paid (deducts 1) -> the leave is approved (deducts
 *   again) = the day is charged twice.
 *   The leave is approved -> HR marks the day (deducts 0) -> the leave is
 *   revoked (refunds 1) = the still-marked day is charged nothing.
 *
 * Call after any approve / revoke / edit / day-count change of a leave, once
 * the leave itself is saved.  Idempotent: rows already right are left alone.
 * Every changed row moves `leaveBalance.used` by exactly its own difference.
 *
 * @returns {{ rows: Array<{date, status, from, to}>, change: number }}
 */
const reconcileManualLeaveDeltas = async (employeeId, from, to, { apply = true } = {}) => {
  const Attendance = require('../models/Attendance');
  const User = require('../models/User');
  const out = { rows: [], change: 0 };
  if (!employeeId || !from || !to) return out;

  // Every manual mark: a Present / Unpaid / Absent mark on an approved paid
  // leave day gives that day back to the balance (negative delta).
  const marks = await Attendance.find({
    employee: employeeId,
    source: 'manual',
    date: { $gte: startOfDay(from), $lte: startOfDay(to) },
  }).select('date status leaveDelta');

  for (const row of marks) {
    const current = Number(row.leaveDelta) || 0;
    // eslint-disable-next-line no-await-in-loop
    const covered = await approvedPaidLeaveUnitsForDay(employeeId, row.date);
    const expected = round2(leaveUnitsForStatus(row.status) - covered);
    if (expected === current) continue;
    if (apply) {
      // Only move the balance for a row this call really changed, so two
      // overlapping reconciles can never both apply the same difference.
      // eslint-disable-next-line no-await-in-loop
      const res = await Attendance.updateOne(
        { _id: row._id, source: 'manual', status: row.status, leaveDelta: row.leaveDelta ?? null },
        { $set: { leaveDelta: expected } },
        { timestamps: false },          // the mark's own time still means "when HR marked it"
      );
      if (!res || res.modifiedCount === 0) continue;
    }
    out.rows.push({ date: row.date, status: row.status, from: current, to: expected });
    out.change = round2(out.change + (expected - current));
  }

  if (apply && out.change !== 0) {
    const user = await User.findById(employeeId);
    if (user) {
      const used = (Number(user.leaveBalance?.used) || 0) + out.change;
      user.leaveBalance.used = Math.max(0, round2(used));
      await user.save();
    }
  }
  return out;
};

/**
 * Whether a leave of this type is PAID.  The single rule used by apply, decide
 * and edit: only 'unpaid' bypasses the balance; casual / sick / paid / other
 * are paid.  `Leave.paid` must always be derived from the type through this
 * helper (an explicit HR override on edit aside), never set independently.
 */
const paidFlagForLeaveType = (leaveType) => leaveType !== 'unpaid';

// Statuses a manual mark can carry, as people read them.
const STATUS_LABELS = Object.freeze({
  present: 'Present', absent: 'Absent', weekly_off: 'Weekly off',
  full_paid: 'Paid leave', half_paid: 'Half day (paid)',
  full_unpaid: 'Unpaid', half_unpaid: 'Half day (unpaid)',
});
// An UNPAID leave never touches the balance; these marks still contradict it.
const UNPAID_LEAVE_OVERRIDES = ['present', 'half_paid', 'full_paid'];

/**
 * For each APPROVED leave, the days HR later marked differently in Attendance
 * (display only -- the balance is already right through leaveDelta).
 *   paid leave   : manual marks in its window carrying a negative leaveDelta
 *                  (the part of the day handed back to the balance)
 *   unpaid leave : manual Present / Paid marks in its window
 * Returns Map(leaveId -> { days:[{date,status,label,restored,actor,at,note}],
 *   restored, chargedDays, fullyOverridden, label }).
 */
const attendanceOverridesForLeaves = async (leaves) => {
  const Attendance = require('../models/Attendance');
  const out = new Map();
  const approved = (leaves || []).filter((lv) => lv && lv.status === 'approved');
  const byEmployee = new Map();
  for (const lv of approved) {
    // A deleted employee's leave populates to employee: null -- nothing to look up.
    const ref = lv.employee?._id || lv.employee;
    if (!ref) continue;
    const id = String(ref);
    if (!byEmployee.has(id)) byEmployee.set(id, []);
    byEmployee.get(id).push(lv);
  }
  for (const [employee, list] of byEmployee) {
    const from = new Date(Math.min(...list.map((lv) => startOfDay(lv.fromDate).getTime())));
    const to = new Date(Math.max(...list.map((lv) => startOfDay(lv.toDate).getTime())));
    // eslint-disable-next-line no-await-in-loop
    const rows = await Attendance.find({ employee, source: 'manual', date: { $gte: from, $lte: to } })
      .select('date status leaveDelta note setBy updatedAt createdAt').populate('setBy', 'name').lean();
    for (const lv of list) {
      const paid = lv.paid ?? paidFlagForLeaveType(lv.leaveType);
      const lo = startOfDay(lv.fromDate).getTime();
      const hi = startOfDay(lv.toDate).getTime();
      const days = rows
        .filter((row) => {
          const t = startOfDay(row.date).getTime();
          if (t < lo || t > hi) return false;
          return paid ? (Number(row.leaveDelta) || 0) < 0 : UNPAID_LEAVE_OVERRIDES.includes(row.status);
        })
        .sort((a, b) => new Date(a.date) - new Date(b.date))
        .map((row) => ({
          date: row.date, status: row.status, label: STATUS_LABELS[row.status] || row.status,
          restored: paid ? round2(-(Number(row.leaveDelta) || 0)) : 0,
          actor: row.setBy?.name || null, at: row.updatedAt || row.createdAt || null, note: row.note || '',
        }));
      if (!days.length) continue;
      const total = Number(lv.days) || 0;
      const restored = round2(days.reduce((sum, d) => sum + d.restored, 0));
      const labels = [...new Set(days.map((d) => d.label))];
      out.set(String(lv._id), {
        days,
        restored,
        chargedDays: paid ? Math.max(0, round2(total - restored)) : 0,
        fullyOverridden: paid ? restored >= total : days.length >= Math.ceil(total),
        label: labels.length === 1 ? labels[0] : 'Changed in Attendance',
      });
    }
  }
  return out;
};

module.exports = {
  attendanceOverridesForLeaves,
  STATUS_LABELS,
  STATUS_LEAVE_UNITS,
  leaveUnitsForStatus,
  approvedPaidLeaveUnitsForDay,
  isNonWorkingDay,
  balanceShortfall,
  balanceEditError,
  projectedMarkChange,
  computeOverrideLeaveDelta,
  paidFlagForLeaveType,
  reconcileManualLeaveDeltas,
  round2,
};
