const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const Attendance = require('../models/Attendance');
const AuditLog = require('../models/AuditLog');
const Leave = require('../models/Leave');
const User = require('../models/User');
const { paidFlagForLeaveType, round2, attendanceOverridesForLeaves } = require('../utils/leaveAccounting');

const employeeScope = (user, audience) => {
  if (user.role !== 'super_admin' || audience === 'employee') return { role: 'employee' };
  if (audience === 'hr') return { role: { $in: ['hr', 'super_admin'] } };
  return {};
};

const isPaid = (leave) => leave.paid ?? paidFlagForLeaveType(leave.leaveType);
const units = (leave) => isPaid(leave) ? (Number(leave.days) || 0) : 0;

// Days HR marked Full / Half Paid in Attendance that no approved paid leave
// covers.  `leaveDelta` on a manual row is exactly what that mark charges the
// balance (utils/leaveAccounting keeps it at the uncovered part of the day),
// so these days are paid leave the employee took without a leave request.
const PAID_MARK_STATUSES = ['full_paid', 'half_paid'];
const chargingMarkFilter = { source: 'manual', status: { $in: PAID_MARK_STATUSES }, leaveDelta: { $gt: 0 } };
// Days an approved paid leave covered that HR then marked Present / Unpaid /
// Absent (or Half Paid on a full-day leave): the negative leaveDelta is what
// went back to the balance.
const restoringMarkFilter = { source: 'manual', leaveDelta: { $lt: 0 } };

// How the balance adds up.  `adjustment` is whatever the stored `used`
// carries beyond the records (a manual balance edit, an opening balance):
// shown so Remaining always reconciles with the visible numbers.
const balanceBreakdown = (leaveBalance, leavePaidDays, attendancePaidDays, attendanceRestoredDays = 0) => {
  const allowance = leaveBalance?.yearlyAllowance ?? 12;
  const used = leaveBalance?.used ?? 0;
  const paidDays = round2(leavePaidDays + attendancePaidDays - attendanceRestoredDays);
  // Remaining never shows below 0.  Days taken beyond the allowance (from
  // before the lock) are shown as unpaid instead of as a negative balance.
  const overLimit = round2(Math.max(0, used - allowance));
  return {
    allowance, used, remaining: round2(Math.max(0, allowance - used)), overLimit,
    leavePaidDays: round2(leavePaidDays), attendancePaidDays: round2(attendancePaidDays),
    attendanceRestoredDays: round2(attendanceRestoredDays),
    paidDays: round2(Math.max(0, paidDays - overLimit)), adjustment: round2(used - paidDays),
  };
};

const employeeSummary = asyncHandler(async (req, res) => {
  const employees = await User.find(employeeScope(req.user, req.query.audience))
    .select('name employeeId role status leaveBalance.yearlyAllowance leaveBalance.used')
    .sort({ name: 1, employeeId: 1 }).lean();

  const totals = await Leave.aggregate([
    { $match: { employee: { $in: employees.map((employee) => employee._id) }, status: 'approved' } },
    { $group: {
      _id: { employee: '$employee', paid: { $ifNull: ['$paid', { $ne: ['$leaveType', 'unpaid'] }] } },
      days: { $sum: '$days' },
    } },
  ]);
  const marks = await Attendance.aggregate([
    { $match: { employee: { $in: employees.map((employee) => employee._id) }, ...chargingMarkFilter } },
    { $group: { _id: '$employee', days: { $sum: '$leaveDelta' } } },
  ]);
  const restoring = await Attendance.aggregate([
    { $match: { employee: { $in: employees.map((employee) => employee._id) }, ...restoringMarkFilter } },
    { $group: { _id: '$employee', days: { $sum: '$leaveDelta' } } },
  ]);
  const byEmployee = new Map();
  const entry = (id) => {
    if (!byEmployee.has(String(id))) byEmployee.set(String(id), { leavePaid: 0, unpaid: 0, attendancePaid: 0, restored: 0 });
    return byEmployee.get(String(id));
  };
  for (const { _id, days } of totals) entry(_id.employee)[_id.paid ? 'leavePaid' : 'unpaid'] = days;
  for (const { _id, days } of marks) entry(_id).attendancePaid = days;
  for (const { _id, days } of restoring) entry(_id).restored = -days;

  res.json(employees.map(({ leaveBalance, ...employee }) => {
    const t = byEmployee.get(String(employee._id)) || { leavePaid: 0, unpaid: 0, attendancePaid: 0, restored: 0 };
    const balance = balanceBreakdown(leaveBalance, t.leavePaid, t.attendancePaid, t.restored);
    return {
      ...employee,
      ...balance,
      unpaidDays: round2(t.unpaid + balance.overLimit),
    };
  }));
});

const decisionActions = ['leave.decide.employee', 'leave.decide.hr'];
const revokeActions = ['leave.revoke.employee', 'leave.revoke.hr'];
const editActions = ['leave.edit', 'leave.days.recalc'];
const auditActions = [...decisionActions, ...revokeActions, ...editActions];

const snapshot = (leave) => {
  const { leaveType, fromDate, toDate, dayType, days } = leave;
  return { leaveType, fromDate, toDate, dayType, days, paid: isPaid(leave) };
};

const changeFields = ['leaveType', 'fromDate', 'toDate', 'dayType', 'days', 'paid', 'reason', 'hrNote'];
const comparable = (key, value) => {
  if (!value || (key !== 'fromDate' && key !== 'toDate')) return value;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString().slice(0, 10);
};
const changesBetween = (before, after) => changeFields.flatMap((field) => {
  if (before[field] == null && after[field] == null) return [];
  const from = comparable(field, before[field]);
  const to = comparable(field, after[field]);
  return from === to ? [] : [{ field, from, to }];
});

const cycleEvents = (leave, logs, includeApplication) => {
  const modified = logs.filter((log) => editActions.includes(log.action));
  const decision = logs.find((log) => decisionActions.includes(log.action));
  const revocation = logs.find((log) => revokeActions.includes(log.action));
  // Older decisions omit the approved count. Recover the original decision
  // from the earliest subsequent change before falling back to the saved row.
  const firstEdit = modified.find((log) => log.action === 'leave.edit')?.meta?.previous;
  const firstChange = modified[0]?.meta;
  const approved = {
    ...snapshot({ ...(firstEdit || leave), ...decision?.meta }),
    days: decision?.meta?.days ?? firstChange?.previous?.days ?? firstChange?.previousDays ?? leave.days,
    paid: decision?.meta?.paid ?? firstChange?.previous?.paid ?? firstChange?.paid ?? isPaid(leave),
  };
  const application = leave.originalRequest?.capturedAt ? snapshot(leave.originalRequest) : approved;
  const original = decision?.meta?.originalRequest || (includeApplication ? application : null);
  const events = includeApplication ? [{ kind: 'applied', at: leave.createdAt, details: application }] : [];

  if (leave.status === 'approved' || leave.status === 'revoked') {
    events.push({
      kind: 'approved',
      at: leave.decidedAt || decision?.createdAt,
      actor: leave.decidedBy?.name || decision?.actor?.name,
      details: approved,
      balanceChange: decision?.meta?.deductedDays ?? units(approved),
      modified: Boolean(leave.modifiedOnApproval),
      changes: leave.modifiedOnApproval ? (decision?.meta?.modifications ?? (original ? changesBetween(original, approved) : [])) : [],
      note: leave.modifiedOnApproval ? (decision?.meta?.modificationNote ?? leave.modificationNote) : (decision?.meta?.hrNote ?? firstEdit?.hrNote ?? leave.hrNote),
    });
  } else if (leave.status === 'rejected') {
    events.push({
      kind: 'rejected', at: leave.decidedAt || decision?.createdAt,
      actor: leave.decidedBy?.name || decision?.actor?.name, note: leave.hrNote,
    });
  }

  for (const log of modified) {
    const meta = log.meta || {};
    if (log.action === 'leave.edit') {
      const before = meta.previous || {};
      const after = meta.next || {};
      events.push({
        kind: 'edited', at: log.createdAt, actor: log.actor?.name,
        changes: changesBetween(before, after), note: meta.forceReason,
        balanceChange: round2(units(after) - units(before)),
      });
    } else {
      events.push({
        kind: 'holiday', at: log.createdAt, actor: log.actor?.name, note: meta.reason,
        changes: changesBetween({ days: meta.previousDays }, { days: meta.newDays }),
        balanceChange: meta.paid ? (Number(meta.delta) || 0) : 0,
      });
    }
  }
  if (leave.status === 'revoked') {
    events.push({
      kind: 'revoked', at: leave.revokedAt || revocation?.createdAt,
      actor: leave.revokedBy?.name || revocation?.actor?.name, note: leave.revokeReason,
      balanceChange: -(revocation?.meta?.restored ?? units(leave)),
    });
  }
  return events;
};

const leaveTimeline = (leave, logs, override) => {
  const archives = leave.reopenHistory || [];
  const cycles = [...archives.map((archive) => ({ ...archive, status: 'revoked' })), leave];
  const cycleLogs = cycles.map(() => []);
  for (const log of logs) {
    // A decision or revocation can be logged after its downstream sync completes.
    const at = new Date(log.meta?.decidedAt ?? log.meta?.revokedAt ?? log.createdAt);
    const index = archives.findIndex((archive) => at < new Date(archive.reopenedAt));
    cycleLogs[index === -1 ? archives.length : index].push(log);
  }

  const events = cycles.flatMap((cycle, index) => {
    const history = cycleEvents({ ...cycle, createdAt: leave.createdAt, originalRequest: leave.originalRequest }, cycleLogs[index], index === 0);
    if (index < archives.length) {
      history.push({ kind: 'reopened', at: cycle.reopenedAt, actor: cycle.reopenedBy?.name, note: cycle.note });
    }
    return history;
  });
  for (const day of override?.days || []) {
    events.push({
      kind: 'attendance', at: day.at, actor: day.actor, date: day.date, label: day.label,
      balanceChange: -day.restored, note: day.note,
    });
  }
  return {
    _id: leave._id, status: leave.status, reason: leave.reason, ...snapshot(leave),
    attendanceOverride: override || null,
    events: events.sort((a, b) => a.at && b.at ? new Date(a.at) - new Date(b.at) : 0),
  };
};

const employeeTimeline = asyncHandler(async (req, res) => {
  const { employeeId } = req.params;
  if (!mongoose.isObjectIdOrHexString(employeeId)) {
    res.status(400);
    throw new Error('Invalid employee');
  }
  const employee = await User.findOne({ _id: employeeId, ...employeeScope(req.user) })
    .select('name employeeId leaveBalance.yearlyAllowance leaveBalance.used').lean();
  if (!employee) {
    res.status(404);
    throw new Error('Employee not found');
  }
  const leaves = await Leave.find({ employee: employee._id })
    .select('leaveType fromDate toDate days dayType status paid reason createdAt decidedAt decidedBy hrNote revokedAt revokedBy revokeReason originalRequest modifiedOnApproval modificationNote reopenHistory')
    .populate('decidedBy revokedBy reopenHistory.decidedBy reopenHistory.revokedBy reopenHistory.reopenedBy', 'name')
    .sort({ createdAt: -1, _id: -1 }).lean();
  const byLeave = new Map(leaves.map((leave) => [String(leave._id), []]));
  if (leaves.length > 0) {
    const logs = await AuditLog.find({
      targetType: 'Leave', targetId: { $in: leaves.map((leave) => leave._id) }, action: { $in: auditActions },
    }).select('targetId action actor meta createdAt').populate('actor', 'name')
      .sort({ createdAt: 1, _id: 1 }).lean();
    for (const log of logs) byLeave.get(String(log.targetId)).push(log);
  }
  const markRows = await Attendance.find({ employee: employee._id, ...chargingMarkFilter })
    .select('date status leaveDelta note setBy updatedAt createdAt').populate('setBy', 'name')
    .sort({ date: -1 }).lean();
  const attendanceMarks = markRows.map((row) => ({
    _id: row._id, date: row.date, status: row.status, days: round2(row.leaveDelta),
    note: row.note || '', actor: row.setBy?.name || null, at: row.updatedAt || row.createdAt || null,
  }));
  const leavePaidDays = leaves.filter((leave) => leave.status === 'approved').reduce((sum, leave) => sum + units(leave), 0);
  const attendancePaidDays = attendanceMarks.reduce((sum, mark) => sum + mark.days, 0);
  const restoring = await Attendance.find({ employee: employee._id, ...restoringMarkFilter }).select('leaveDelta').lean();
  const attendanceRestoredDays = -restoring.reduce((sum, row) => sum + (Number(row.leaveDelta) || 0), 0);
  const overrides = await attendanceOverridesForLeaves(leaves.map((leave) => ({ ...leave, employee: employee._id })));

  res.json({
    balance: balanceBreakdown(employee.leaveBalance, leavePaidDays, attendancePaidDays, attendanceRestoredDays),
    leaves: leaves.map((leave) => leaveTimeline(leave, byLeave.get(String(leave._id)), overrides.get(String(leave._id)))),
    attendanceMarks,
  });
});

module.exports = { employeeSummary, employeeTimeline };
