/**
 * leavePenalties.js -- keep a day's AUTOMATIC penalties in step with leave.
 *
 * A leave is often decided after its day has passed.  Until then the day looks
 * worked, so the daily run raises penalties (missed submission, performance
 * lock, dependency).  Once a full-day leave is approved -- paid or unpaid --
 * the employee was not expected to work and those penalties are cancelled.
 *
 *   approved full-day leave covers the day -> cancel its open automatic penalties
 *   the leave no longer covers it (revoked / dates moved / made half-day)
 *                                          -> restore exactly the ones it cancelled
 *   pending or rejected leave              -> nothing changes
 *
 * Not touched: penalties HR created by hand, penalties HR already cancelled or
 * resolved, half-day leaves (work is still due), and days HR marked Present /
 * Half Day in Attendance (the attendance mark decides the day).
 *
 * Called from businessStateSync.syncEmployeeDay, so approve / revoke / edit /
 * holiday changes all go through it.  Idempotent.
 */
const mongoose = require('mongoose');
const Penalty = require('../models/Penalty');
const Attendance = require('../models/Attendance');
const Submission = require('../models/Submission');
const AuditLog = require('../models/AuditLog');
const { startOfDay, formatYMD } = require('../utils/dateHelpers');

const SYSTEM_ACTOR_ID = new mongoose.Types.ObjectId('000000000000000000000000');
const OPEN = ['active', 'pending', 'scheduled'];
const MISSED = ['missed_submission', 'absent_submission'];
const WORKED_MARKS = ['present', 'half_paid', 'half_unpaid'];

const _audit = async (action, p, actor, meta) => {
  try {
    await AuditLog.create({
      actor: actor || SYSTEM_ACTOR_ID, actorRole: actor ? '' : 'system',
      action, targetType: 'Penalty', targetId: p._id,
      targetLabel: `${p.category} · ${formatYMD(p.targetDate)}`,
      meta: { employee: String(p.employee), category: p.category, date: formatYMD(p.targetDate), ...meta },
    });
  } catch (e) { console.error('[leavePenalties] audit:', e.message); }
};

/**
 * @param {ObjectId} employeeId
 * @param {Date}     day
 * @param {Object|null} leave  the approved leave covering the day, or null
 * @returns {{ cleared: Array, restored: Array }} the penalties affected
 */
const syncPenaltiesForLeaveDay = async ({ employeeId, day, leave = null, actor = null, dryRun = false }) => {
  const target = startOfDay(day);
  const out = { cleared: [], restored: [] };
  const fullDay = !!leave && leave.status === 'approved' && leave.dayType !== 'half';

  if (fullDay) {
    const open = await Penalty.find({
      employee: employeeId, targetDate: target, source: 'automatic', status: { $in: OPEN },
    }).lean();
    if (!open.length) return out;
    const mark = await Attendance.findOne({ employee: employeeId, date: target }).lean();
    if (mark && mark.source === 'manual' && WORKED_MARKS.includes(mark.status)) return out;

    for (const p of open) {
      if (!dryRun) {
        const r = await Penalty.updateOne(
          { _id: p._id, status: p.status },                 // not if HR changed it meanwhile
          { $set: {
            status: 'cancelled', cancelledAt: new Date(), cancelledBy: actor,
            cancelReason: 'Leave approved for this day',
            clearedByLeave: leave._id, clearedFromStatus: p.status,
          } },
        );
        if (r && r.modifiedCount === 0) continue;
        await _audit('penalty.leave_cleared', p, actor, { leaveId: String(leave._id), previousStatus: p.status });
      }
      out.cleared.push(p);
    }
  } else {
    const mine = await Penalty.find({
      employee: employeeId, targetDate: target, status: 'cancelled', clearedByLeave: { $ne: null },
    }).lean();
    for (const p of mine) {
      if (!p.clearedByLeave) continue;
      if (MISSED.includes(p.category) && p.submission) {
        const sub = await Submission.findById(p.submission).select('submitted deleted').lean();
        if (!sub || sub.submitted || sub.deleted) continue;  // nothing is missing any more
      }
      if (!dryRun) {
        const r = await Penalty.updateOne(
          { _id: p._id, status: 'cancelled' },
          { $set: {
            status: p.clearedFromStatus || 'active', cancelledAt: null, cancelledBy: null,
            cancelReason: '', clearedByLeave: null, clearedFromStatus: '',
          } },
        );
        if (r && r.modifiedCount === 0) continue;
        await _audit('penalty.leave_restored', p, actor, { leaveId: String(p.clearedByLeave) });
      }
      out.restored.push(p);
    }
    // A lock / dependency penalty whose cause was fixed while it was cancelled
    // must not come back to life: let the engine's own rule close it again.
    if (!dryRun && out.restored.length) {
      const engine = require('./penaltyEngine');
      if (out.restored.some((p) => p.category === 'performance_lock')) await engine.onPendingTaskResolved({ employeeId });
      if (out.restored.some((p) => p.category === 'dependency_pending')) await engine.onDependencyResolved({ employeeId });
    }
  }

  if (!dryRun && (out.cleared.length || out.restored.length)) {
    try {
      require('./realtime').publish(employeeId, 'penalty:changed', {
        event: out.cleared.length ? 'cleared_by_leave' : 'restored_after_leave', date: formatYMD(target),
      });
    } catch (_) { /* best-effort */ }
  }
  return out;
};

module.exports = { syncPenaltiesForLeaveDay };
