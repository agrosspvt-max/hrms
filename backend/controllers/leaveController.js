const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const Leave = require('../models/Leave');
const User = require('../models/User');
const Department = require('../models/Department');
const Notification = require('../models/Notification');
const { startOfDay, daysBetween, addDays, effectiveLeaveDays } = require('../utils/dateHelpers');
const Holiday = require('../models/Holiday');
const { logAudit } = require('../utils/audit');
const { paidFlagForLeaveType, reconcileManualLeaveDeltas, attendanceOverridesForLeaves, balanceShortfall, balanceEditError, projectedMarkChange } = require('../utils/leaveAccounting');

// After a leave changes, re-price any manual paid-leave attendance marks in
// the affected window so each day is charged once (see leaveAccounting).
// Never lets a reconcile failure undo the leave action itself.
const _reconcileMarks = async (lv, from, to, req, why) => {
  try {
    const r = await reconcileManualLeaveDeltas(lv.employee, from, to);
    if (r.change !== 0) {
      logAudit(req, {
        action: 'leave.balance.reconcile', targetType: 'Leave', targetId: lv._id,
        targetLabel: `${why}: used ${r.change > 0 ? '+' : ''}${r.change}`,
        meta: { employee: String(lv.employee), why, change: r.change,
          rows: r.rows.map((x) => ({ date: x.date, status: x.status, from: x.from, to: x.to })) },
      });
    }
    return r;
  } catch (e) {
    console.error(`[leave.reconcile] ${why} ${lv._id}: ${e.message}`);
    return null;
  }
};
const notify = require('../services/notifyEvents');
// Phase 54 -- supporting documents.  Never required; if the employee
// sends `attachmentIds[]` we link matching orphan attachments to the
// new leave.  Nothing else in the leave flow depends on this.
const LeaveAttachment = require('../models/LeaveAttachment');
// Phase 62 -- Probation validation.  Consulted BEFORE Leave.create so
// blocked requests never touch Leave History (spec item 9).  Nothing
// about approvals, balances, attendance or payroll is touched.
const probation = require('../services/probation');

/** UTC-midnight equality helper used by the edit-half-day validator. */
const _dayEq = (a, b) => {
  const x = startOfDay(new Date(a)); const y = startOfDay(new Date(b));
  return x.getTime() === y.getTime();
};

/* ================================================================
 *  F1 -- Overlapping-leave guard (P1 data-integrity fix).
 *
 *  An employee's calendar can hold at most one ACTIVE leave per day.
 *  "Active" = status in { pending, approved }.  rejected / revoked
 *  leaves have released their dates and never block a re-request.
 *
 *  Overlap is raw requested-date-range intersection at day
 *  granularity -- the SAME idiom calendar() already uses
 *  (fromDate < otherTo+1day AND toDate >= otherFrom).  We do NOT
 *  introduce a second leave-day calculator: effectiveLeaveDays stays
 *  the single source of truth for *balance*; this helper only decides
 *  *occupancy*.  dayType is deliberately ignored -- the system has no
 *  mechanism to combine two half-days into one full day, so any shared
 *  calendar day is a conflict regardless of full/half.
 *
 *  Returns the conflicting leave rows (lean) so the caller can build a
 *  409 `leave_overlap` payload.  `excludeId` skips the row being
 *  mutated (decide/edit act on an existing document).
 * ================================================================ */
const findOverlappingLeaves = async (employeeId, from, to, excludeId = null, statuses = ['pending', 'approved']) => {
  const lo = startOfDay(new Date(from));
  const hi = startOfDay(new Date(to));
  const q = {
    employee: employeeId,
    status: { $in: statuses },
    // Range intersection: existing.from <= new.to AND existing.to >= new.from.
    fromDate: { $lte: hi },
    toDate:   { $gte: lo },
  };
  if (excludeId) q._id = { $ne: excludeId };
  return Leave.find(q)
    .select('_id fromDate toDate status dayType leaveType days')
    .lean();
};

/** Shape the 409 conflict body from a set of overlapping leave rows. */
const _overlapConflictPayload = (conflicts) => ({
  error: 'leave_overlap',
  message: 'This leave overlaps with an existing active (pending or approved) leave for this employee.',
  conflicts: (conflicts || []).map((c) => ({
    leaveId: String(c._id),
    fromDate: c.fromDate,
    toDate: c.toDate,
    status: c.status,
  })),
});

/**
 * Phase 54 -- attach metadata for a batch of leaves.  Returns a Map
 * keyed by leave._id (as String) so callers can splice attachments
 * into their response without extra loops.  Attachment BYTES are
 * never returned here — only metadata.
 */
const _attachmentsForLeaves = async (leaveIds) => {
  const map = new Map();
  if (!Array.isArray(leaveIds) || leaveIds.length === 0) return map;
  const rows = await LeaveAttachment.find({
    leave: { $in: leaveIds },
    deletedAt: { $in: [null, undefined] },
  })
    .populate('uploadedBy', 'name role employeeId')
    .select('leave filename mimeType size status version uploadedBy createdAt')
    .sort({ createdAt: 1 })
    .lean();
  for (const a of rows) {
    const k = String(a.leave);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push({
      _id: a._id,
      filename: a.filename,
      mimeType: a.mimeType,
      size: a.size,
      status: a.status,
      version: a.version,
      uploadedBy: a.uploadedBy,
      createdAt: a.createdAt,
    });
  }
  return map;
};

/**
 * Employee applies for a leave.
 */
const apply = asyncHandler(async (req, res) => {
  // Super Admin has no approver above them, so they cannot create
  // leave requests through the standard workflow.
  if (req.user.role === 'super_admin') {
    res.status(403);
    throw new Error('Super Admin accounts cannot raise leave requests.');
  }

  const { fromDate, toDate, leaveType, reason } = req.body;
  if (!fromDate || !toDate) {
    res.status(400);
    throw new Error('fromDate and toDate are required');
  }
  const from = startOfDay(new Date(fromDate));
  const to = startOfDay(new Date(toDate));
  if (to < from) {
    res.status(400);
    throw new Error('toDate must be after fromDate');
  }

  // Half-day leave is only valid for a single-day request.
  const isSingleDay = from.getTime() === to.getTime();
  const dayType = req.body.dayType === 'half' && isSingleDay ? 'half' : 'full';

  // Effective leave-day count: excludes the employee's weekly-off days
  // and any company holidays that fall in the requested range so the
  // balance is never deducted for non-working days.  The employee's
  // weeklyOff config (default [0] = Sunday) is the source of truth.
  const requester = await User.findById(req.user._id).select('weeklyOff');
  // Phase 73 -- unified holiday set (Holiday collection + Event.isHoliday).
  const { holidayDaySet } = require('../services/eventOccurrences');
  const holidaySet = await holidayDaySet(from, to);
  const days = effectiveLeaveDays({
    from, to,
    weeklyOff: requester?.weeklyOff || [0],
    dayType,
    holidaySet,
  });
  if (days <= 0) {
    res.status(400);
    throw new Error('Requested period contains no working days (weekly off / holidays only). No leave to apply.');
  }

  // Phase 62 -- Probation Period gate.  ONLY the employee's own
  // apply is gated; HR / Super Admin acting through other routes
  // are untouched.  When probation is active AND the selected
  // leaveType is in the org-wide restricted list, we throw before
  // Leave.create so nothing lands in Leave History (spec item 9).
  try {
    // We need the joiningDate + probation sub-doc to derive the window.
    const empForProbation = await User.findById(req.user._id)
      .select('joiningDate probation role').lean();
    if (empForProbation && empForProbation.role === 'employee'
        && probation.isOnProbation(empForProbation)) {
      const restricted = await probation.getRestrictedTypes();
      if (Array.isArray(restricted) && restricted.includes(leaveType)) {
        const { endDate } = probation.getProbationWindow(empForProbation);
        const until = probation.formatEndDate(endDate);
        // Human-friendly label so the message reads naturally.
        const LABEL = { paid: 'Paid Leave', casual: 'Casual Leave', sick: 'Sick Leave', unpaid: 'Unpaid Leave', other: 'Other Leave' };
        const label = LABEL[leaveType] || leaveType;
        res.status(400);
        throw new Error(
          `You are currently under probation until ${until}. `
          + `${label} is not available during the probation period. `
          + `Please apply using Unpaid Leave or another eligible leave type.`,
        );
      }
    }
  } catch (e) {
    // If the check itself throws (400 for probation) we surface it;
    // any other error (DB hiccup) is logged and the request proceeds
    // to the existing pipeline so probation never becomes a hard
    // dependency on the leave apply path.
    if (res.statusCode === 400) throw e;
    if (String(e && e.message || '').startsWith('You are currently under probation')) throw e;
    console.error('[leave.apply] probation check failed (soft):', e.message);
  }

  // Balance lock (Phase 2.5, now for every role).
  //   - leaveType in { paid, casual, sick, other } counts as PAID.
  //   - leaveType === 'unpaid' bypasses the balance entirely.
  const isPaidRequest = paidFlagForLeaveType(leaveType);
  if (isPaidRequest) {
    const u = await User.findById(req.user._id).select('name leaveBalance');
    const shortfall = balanceShortfall(u, days);
    if (shortfall) { res.status(400); throw new Error(shortfall); }
  }

  // F1 -- overlap guard.  Reject before any document is created so a
  // duplicate/overlapping request never enters Leave History.  Checked
  // against the employee's OWN active (pending/approved) leaves.
  const overlaps = await findOverlappingLeaves(req.user._id, from, to);
  if (overlaps.length > 0) {
    res.status(409).json(_overlapConflictPayload(overlaps));
    return;
  }

  const lv = await Leave.create({
    employee: req.user._id,
    fromDate: from,
    toDate: to,
    leaveType,
    reason,
    days,
    dayType,
    // Explicit (matches the schema default) so the overlap guard's
    // status filter never depends on a default being applied.
    status: 'pending',
    // Lock paid flag at apply-time based on the requested type so the
    // decide() flow respects the employee's explicit choice instead of
    // silently flipping paid → unpaid on no-balance approvals.
    paid: isPaidRequest,
  });

  // Phase 54 -- link any orphan attachments the employee uploaded
  // during the two-phase apply flow.  Silent no-op when the client
  // didn't send any; strict ownership check on the update filter so
  // one employee can never re-parent another's attachments.
  const rawIds = Array.isArray(req.body?.attachmentIds) ? req.body.attachmentIds : [];
  const attachmentIds = rawIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
  let linkedCount = 0;
  if (attachmentIds.length > 0) {
    try {
      const r = await LeaveAttachment.updateMany(
        {
          _id: { $in: attachmentIds },
          employee: req.user._id,
          leave: null,
        },
        { $set: { leave: lv._id } },
      );
      linkedCount = r.modifiedCount || 0;
    } catch (e) {
      // Non-fatal: leave stays created even if the link step fails.
      // The employee can re-upload from an HR-requested doc flow
      // once we add that endpoint.
      console.error('[leaveAttachments] link failed:', e.message);
    }
  }

  // Phase 45 -- HOD informational copy DISABLED (reclassified as noise;
  // HR + Super Admin still get the canonical "leave applied" alert
  // below, and the HOD sees pending leaves in their Leave panel).

  // Global notification: HR + Super Admin see every new leave request.
  notify.notifyLeaveApplied({ leave: lv, employee: req.user });

  // Enrich the response with attachment metadata so the client can
  // update its list without a second round-trip.
  const attMap = await _attachmentsForLeaves([lv._id]);
  const withAttachments = {
    ...lv.toObject(),
    attachments: attMap.get(String(lv._id)) || [],
    attachmentsLinked: linkedCount,
  };
  res.status(201).json(withAttachments);
});

/**
 * Employee lists own leaves.
 */
const myLeaves = asyncHandler(async (req, res) => {
  const items = await Leave.find({ employee: req.user._id }).sort({ createdAt: -1 }).lean();
  // Phase 54 -- splice attachment metadata into each leave so the
  // history view can render "Supporting Documents" without a second
  // fetch per row.
  const attMap = await _attachmentsForLeaves(items.map((i) => i._id));
  // Days HR later marked differently in Attendance (e.g. Present).
  const overrides = await attendanceOverridesForLeaves(items);
  const enriched = items.map((i) => ({
    ...i,
    attachments: attMap.get(String(i._id)) || [],
    attendanceOverride: overrides.get(String(i._id)) || null,
  }));
  res.json(enriched);
});

/**
 * HR lists all leaves.
 */
const listAll = asyncHandler(async (req, res) => {
  const { status, employee, audience } = req.query;
  const where = {};
  if (status) where.status = status;
  if (employee) where.employee = employee;

  let items = await Leave.find(where)
    .populate('employee', 'name employeeId email role weeklyOff')
    .sort({ createdAt: -1 })
    .lean();

  // RBAC-aware scoping:
  //   - HR: only sees employee-role leaves (cannot decide HR leaves)
  //   - Super Admin: chooses audience (default = ALL, including legacy
  //                  leaves where the populated role might be missing)
  if (req.user.role === 'hr') {
    items = items.filter((l) => l.employee?.role === 'employee' || !l.employee?.role);
  } else if (audience === 'hr') {
    items = items.filter((l) => l.employee?.role === 'hr' || l.employee?.role === 'super_admin');
  } else if (audience === 'employee') {
    items = items.filter((l) => l.employee?.role === 'employee' || !l.employee?.role);
  }
  // audience omitted (or 'all') for Super Admin -> return everything

  // Phase 54 -- attach supporting-document metadata (bytes NOT included).
  const attMap = await _attachmentsForLeaves(items.map((i) => i._id));
  // Days HR later marked differently in Attendance (e.g. Present).
  const overrides = await attendanceOverridesForLeaves(items);
  const enriched = items.map((i) => ({
    ...i,
    attachments: attMap.get(String(i._id)) || [],
    attendanceOverride: overrides.get(String(i._id)) || null,
  }));
  res.json(enriched);
});

/**
 * HR approves / rejects.  Determines paid vs unpaid based on
 * current leave balance.
 */
const decide = asyncHandler(async (req, res) => {
  const {
    decision, hrNote,
    // Phase 77 -- HR-controlled approval changes.  When any of these
    // are provided AND differ from the pending request's values, the
    // original values are snapshotted into `originalRequest` and the
    // approval is stamped modifiedOnApproval:true.  Ignored on reject.
    leaveType: newLeaveType,
    fromDate: newFromDate,
    toDate: newToDate,
    // Phase 79 -- dayType toggle at approval time.  Full <-> Half
    // becomes a first-class edit so HR doesn't need to shrink /
    // widen the range to switch.  Recomputes Days automatically
    // via the shared effectiveLeaveDays helper.
    dayType: newDayType,
    modificationNote,
  } = req.body || {};
  if (!['approved', 'rejected'].includes(decision)) {
    res.status(400);
    throw new Error('decision must be approved or rejected');
  }
  const lv = await Leave.findById(req.params.id);
  if (!lv) { res.status(404); throw new Error('Leave not found'); }
  if (lv.status !== 'pending') { res.status(400); throw new Error('Leave already decided'); }

  // Role-aware routing: HR leaves can only be decided by a Super Admin.
  // HR cannot approve their own leave or another HR's leave.
  const requester = await User.findById(lv.employee).select('role name');
  if (requester?.role === 'hr' && req.user.role !== 'super_admin') {
    res.status(403);
    throw new Error('Only a Super Admin can approve HR leave requests.');
  }
  if (String(lv.employee) === String(req.user._id)) {
    res.status(403);
    throw new Error('You cannot decide on your own leave request.');
  }

  /* ------------------------------------------------------------
   * Phase 77 -- apply HR overrides BEFORE balance math + sync.
   * ------------------------------------------------------------ */
  const ALLOWED_TYPES = ['casual', 'sick', 'paid', 'unpaid', 'other'];
  const original = {
    leaveType: lv.leaveType, fromDate: lv.fromDate, toDate: lv.toDate,
    dayType:   lv.dayType,   days:     lv.days,
  };
  let modifiedOnApproval = false;
  const modifications = [];

  if (decision === 'approved') {
    // Leave type override.
    if (newLeaveType && newLeaveType !== lv.leaveType) {
      if (!ALLOWED_TYPES.includes(newLeaveType)) {
        res.status(400); throw new Error(`leaveType must be one of: ${ALLOWED_TYPES.join(', ')}`);
      }
      modifications.push({ field: 'leaveType', from: lv.leaveType, to: newLeaveType });
      lv.leaveType = newLeaveType;
      modifiedOnApproval = true;
    }
    // Date-range override.  Both bounds accepted independently but
    // must yield a valid ordered range.
    const nextFrom = newFromDate !== undefined && newFromDate !== null && newFromDate !== ''
      ? startOfDay(new Date(newFromDate))
      : lv.fromDate;
    const nextTo   = newToDate   !== undefined && newToDate   !== null && newToDate   !== ''
      ? startOfDay(new Date(newToDate))
      : lv.toDate;
    if (Number.isNaN(new Date(nextFrom).getTime()) || Number.isNaN(new Date(nextTo).getTime())) {
      res.status(400); throw new Error('Invalid fromDate / toDate');
    }
    if (new Date(nextFrom).getTime() > new Date(nextTo).getTime()) {
      res.status(400); throw new Error('End Date cannot be before Start Date.');
    }
    const fromChanged = startOfDay(nextFrom).getTime() !== startOfDay(lv.fromDate).getTime();
    const toChanged   = startOfDay(nextTo).getTime()   !== startOfDay(lv.toDate).getTime();
    if (fromChanged) {
      modifications.push({ field: 'fromDate', from: lv.fromDate, to: nextFrom });
      lv.fromDate = nextFrom;
      modifiedOnApproval = true;
    }
    if (toChanged) {
      modifications.push({ field: 'toDate', from: lv.toDate, to: nextTo });
      lv.toDate = nextTo;
      modifiedOnApproval = true;
    }
    // Phase 79 -- Explicit dayType toggle.  Validated against the
    // (potentially edited) date window: 'half' requires a single-day
    // request.  Applied BEFORE the recompute below so the derived
    // Days value reflects the final dayType.
    const singleDayNow = startOfDay(lv.fromDate).getTime() === startOfDay(lv.toDate).getTime();
    if (newDayType && ['full', 'half'].includes(newDayType) && newDayType !== lv.dayType) {
      if (newDayType === 'half' && !singleDayNow) {
        res.status(400); throw new Error('Half-day leave is only allowed on a single-day request.');
      }
      modifications.push({ field: 'dayType', from: lv.dayType, to: newDayType });
      lv.dayType = newDayType;
      modifiedOnApproval = true;
    }
    if (lv.reopenedAt || fromChanged || toChanged || (newDayType && newDayType !== original.dayType)) {
      // Half-day is only valid on a single-day request.  If HR
      // widened / narrowed the range past 1 day, the day-type
      // reverts to 'full' automatically (unless HR just explicitly
      // set it -- respect the explicit intent + reject earlier).
      const single = startOfDay(lv.fromDate).getTime() === startOfDay(lv.toDate).getTime();
      if (!single && lv.dayType === 'half') {
        modifications.push({ field: 'dayType', from: 'half', to: 'full' });
        lv.dayType = 'full';
      }
      // Phase 78 -- Days must be a DERIVED field.  Reuse the same
      // effectiveLeaveDays helper the apply handler uses so the Leave
      // Apply and Leave Approval pages ALWAYS produce identical day
      // counts (excludes weekly-offs + company holidays for the
      // employee).  Never recompute Days inline again -- one algorithm.
      const requesterCfg = await User.findById(lv.employee).select('weeklyOff');
      const { holidayDaySet } = require('../services/eventOccurrences');
      const holidaySet = await holidayDaySet(lv.fromDate, lv.toDate);
      const priorDays = lv.days;
      lv.days = effectiveLeaveDays({
        from: lv.fromDate, to: lv.toDate,
        weeklyOff: requesterCfg?.weeklyOff || [0],
        dayType: lv.dayType,
        holidaySet,
      });
      if (priorDays !== lv.days) {
        modifications.push({ field: 'days', from: priorDays, to: lv.days });
        modifiedOnApproval = true;
      }
    }
    if (lv.reopenedAt && lv.days <= 0) {
      res.status(400);
      throw new Error('This leave covers no working days. Change the dates or reject the request.');
    }
    if (modifiedOnApproval) {
      // Snapshot the ORIGINAL request exactly once so future edits
      // never overwrite what the employee actually asked for.
      if (!lv.reopenedAt && !lv.originalRequest?.capturedAt) {
        lv.originalRequest = { ...original, capturedAt: new Date() };
      }
      lv.modifiedOnApproval = true;
      lv.modifiedBy = req.user._id;
      lv.modifiedAt = new Date();
      lv.modificationNote = String(modificationNote || '').trim();
    }
  }

  // F1 -- overlap guard at APPROVAL.  Runs AFTER any HR date/type
  // overrides are applied to `lv` (so we validate the FINAL approved
  // window) but BEFORE balance math, save, attendance, and sync.  A
  // conflict here throws 409 and leaves the pending leave, the balance,
  // attendance, and all downstream state completely unchanged.  Skipped
  // on reject (a rejected leave never occupies dates).
  //
  // We check ONLY against already-APPROVED leaves (the real date
  // occupancy).  Other *pending* leaves are deliberately ignored here:
  // two overlapping pendings can legitimately coexist, and blocking on a
  // pending would make BOTH un-approvable.  Approving one turns it into
  // the approved occupancy that then blocks the other's approval.
  if (decision === 'approved') {
    const approveOverlaps = await findOverlappingLeaves(lv.employee, lv.fromDate, lv.toDate, lv._id, ['approved']);
    if (approveOverlaps.length > 0) {
      res.status(409).json(_overlapConflictPayload(approveOverlaps));
      return;
    }
  }

  if (decision === 'approved') {
    // Phase 2.5 rule: respect the employee's chosen leaveType.
    //   - 'unpaid' -> never deducts balance, marked unpaid attendance.
    //   - everything else -> deducts balance.  If the balance is short
    //     (HR over-allocated on behalf of the employee), the excess
    //     spills into negative `used` so the payroll engine can see and
    //     deduct salary for the uncovered days.
    const user = await User.findById(lv.employee);
    lv.paid = paidFlagForLeaveType(lv.leaveType);
    if (lv.paid) {
      // Balance lock.  Days already marked Paid in attendance are counted
      // once: approving over them costs only the difference.
      const marks = await projectedMarkChange({
        employeeId: lv.employee, from: lv.fromDate, to: lv.toDate, leaveId: lv._id,
        coverage: { from: lv.fromDate, to: lv.toDate, dayType: lv.dayType },
      });
      const shortfall = balanceShortfall(user, lv.days + marks);
      if (shortfall) { res.status(400); throw new Error(shortfall); }
      user.leaveBalance.used = (user.leaveBalance.used || 0) + lv.days;
      await user.save();
    }
  }

  lv.status = decision;
  lv.decidedBy = req.user._id;
  lv.decidedAt = new Date();
  lv.hrNote = hrNote;
  await lv.save();

  // Mirror the approval into Attendance so the calendar reflects the
  // leave days immediately + HR can revoke from there.  Fire-and-forget
  // shape so a transient Attendance write error never undoes the approval.
  //
  // businessStateSync then walks every date in the leave window and
  // brings Submissions + Compliance + Realtime nudges into sync as
  // well.  ensureDailySubmissions/incidentService are idempotent, so
  // this stays safe under retries.
  let syncSummary = null;
  if (decision === 'approved') {
    try {
      const { syncAttendanceForLeave } = require('../services/leaveAttendance');
      const result = await syncAttendanceForLeave(lv);
      console.log(`[leave→att] approved ${lv._id}: created ${result.created} / kept ${result.kept}`);
    } catch (e) {
      console.error(`[leave→att] sync failed for ${lv._id}: ${e.message}`);
    }
    // Days HR had already marked as paid leave are now covered by this
    // approval: refund those marks so the days are not charged twice.
    if (lv.paid) await _reconcileMarks(lv, lv.fromDate, lv.toDate, req, 'approved');
    try {
      const businessStateSync = require('../services/businessStateSync');
      // Pass the ORIGINAL date range as `previous` so the ranged
      // sync walks the UNION of the requested + approved windows.
      // Days trimmed at approval get their leave-linked attendance
      // and any suppressed submissions cleaned up automatically.
      syncSummary = await businessStateSync.syncForLeave(lv, {
        trigger: 'leave_changed', actor: req.user._id,
        reason: `leave approved (${lv.dayType})`,
        previous: modifiedOnApproval ? {
          fromDate: original.fromDate, toDate: original.toDate,
        } : null,
      });
    } catch (e) {
      console.error(`[leave→sync] approved ${lv._id}: ${e.message}`);
    }
  }

  logAudit(req, {
    action: requester?.role === 'hr' ? 'leave.decide.hr' : 'leave.decide.employee',
    targetType: 'Leave',
    targetId: lv._id,
    targetLabel: `${requester?.role || 'user'} ${lv.fromDate.toISOString().slice(0, 10)} → ${lv.toDate.toISOString().slice(0, 10)}`,
    meta: {
      decision, decidedAt: lv.decidedAt, paid: lv.paid, hrNote: hrNote || '',
      days: lv.days, deductedDays: decision === 'approved' && lv.paid ? lv.days : 0,
      leaveType: lv.leaveType, fromDate: lv.fromDate, toDate: lv.toDate, dayType: lv.dayType,
      // Phase 77 -- always record the modification diff so the audit
      // log shows exactly what HR changed at approval time.
      modifiedOnApproval, modificationNote: modifiedOnApproval ? lv.modificationNote : '',
      modifications: modifiedOnApproval ? modifications.map((m) => ({
        field: m.field,
        from: m.from instanceof Date ? m.from.toISOString().slice(0, 10) : m.from,
        to:   m.to   instanceof Date ? m.to.toISOString().slice(0, 10)   : m.to,
      })) : [],
      originalRequest: modifiedOnApproval ? {
        leaveType: original.leaveType,
        fromDate:  original.fromDate,
        toDate:    original.toDate,
        dayType:   original.dayType,
        days:      original.days,
      } : null,
    },
  });

  // Notify the leave owner.  When HR modified the request, the
  // notification body carries the human-readable diff so the
  // employee sees WHAT changed, not just "approved".  Falls back to
  // the standard notifier when nothing changed.
  if (modifiedOnApproval) {
    try {
      const _emitModified = require('../services/notifyEvents').notifyLeaveDecisionModified
        || null;
      if (_emitModified) {
        await _emitModified({ leave: lv, decidedBy: req.user, modifications, originalRequest: original });
      } else {
        // Compose a message inline via the same Notification model +
        // realtime channel the existing notifier uses -- avoids a
        // second require and keeps the code path uniform.
        const Notification = require('../models/Notification');
        const rt = require('../services/realtime');
        // Human-readable label per field so the notification reads
        // "Days: 4 -> 3" instead of the raw JSON key.
        const _labels = {
          leaveType: 'Leave Type',
          fromDate:  'Start Date',
          toDate:    'End Date',
          dayType:   'Day Type',
          days:      'Days',
        };
        const parts = modifications.map((m) => {
          const from = m.from instanceof Date ? m.from.toISOString().slice(0, 10) : m.from;
          const to   = m.to   instanceof Date ? m.to.toISOString().slice(0, 10)   : m.to;
          return `${_labels[m.field] || m.field}: ${from} → ${to}`;
        });
        await Notification.create({
          recipient: lv.employee,
          sender:    req.user._id,
          type:      'leave_decision',
          title:     'Leave approved with modifications',
          message:   `Your leave was approved with modifications by ${req.user.name || 'HR'}. Changes: ${parts.join(' | ')}.`,
        });
        try {
          rt.publish(lv.employee, 'notification:new', { priority: 'normal' });
          rt.publish(lv.employee, 'leave:decision', { leaveId: lv._id, decision: 'approved', modified: true });
        } catch (_) { /* silent */ }
      }
    } catch (e) { console.error('[notify] modified-approval:', e.message); }
  } else {
    notify.notifyLeaveDecision({ leave: lv, decidedBy: req.user, decision });
  }

  // Emit the domain event for future subscribers (compliance re-tick,
  // analytics warm, etc.).  Existing subscribers already fan out via
  // notifyEvents above; the bus emission is additive.
  try {
    require('../services/events').publish('leave.status.changed', {
      leaveId: String(lv._id),
      employeeId: String(lv.employee),
      previousStatus: 'pending',
      newStatus: decision,
      dayType: lv.dayType,
      fromDate: lv.fromDate,
      toDate: lv.toDate,
      trigger: 'decide',
      actor: String(req.user._id),
    });
  } catch (_) { /* silent */ }

  res.json({ ...lv.toObject(), sync: syncSummary });
});

/**
 * HR updates leave-balance config for an employee.
 */
const setBalance = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) { res.status(404); throw new Error('Employee not found'); }
  const { yearlyAllowance, monthlyAllowance, used, resetDate } = req.body;
  const editError = balanceEditError(user, { yearlyAllowance, used });
  if (editError) { res.status(400); throw new Error(editError); }
  if (yearlyAllowance !== undefined) user.leaveBalance.yearlyAllowance = yearlyAllowance;
  if (monthlyAllowance !== undefined) user.leaveBalance.monthlyAllowance = monthlyAllowance;
  if (used !== undefined) user.leaveBalance.used = used;
  if (resetDate !== undefined) user.leaveBalance.resetDate = resetDate;
  await user.save();
  res.json(user);
});

/**
 * Calendar view (HR): all approved leaves in a month.
 */
const calendar = asyncHandler(async (req, res) => {
  const { year, month } = req.query;
  const y = Number(year) || new Date().getFullYear();
  const m = Number(month) || new Date().getMonth() + 1;
  const from = new Date(Date.UTC(y, m - 1, 1));
  const to = new Date(Date.UTC(y, m, 1));
  const items = await Leave.find({
    status: 'approved',
    fromDate: { $lt: to },
    toDate: { $gte: from },
  }).populate('employee', 'name employeeId');
  res.json(items);
});

/**
 * POST /api/leaves/:id/revoke
 * HR / Super Admin can pull back an already-approved leave.  Restores
 * the consumed paid-leave units onto the employee's balance, marks the
 * leave 'revoked' (so attendance derive + leave analytics ignore it),
 * notifies the employee, and writes an audit log entry.
 *
 * Role guards mirror the decide() flow:
 *   - HR cannot revoke an HR / Super Admin leave (Super Admin only).
 *   - Caller cannot revoke their own leave.
 *
 * Attendance auto-clears: deriveAttendance() filters on status:'approved',
 * so the day-by-day calendar reverts to its derived state (present /
 * weekly off / etc.) without further action.
 */
const revoke = asyncHandler(async (req, res) => {
  const lv = await Leave.findById(req.params.id);
  if (!lv) { res.status(404); throw new Error('Leave not found'); }
  if (lv.status !== 'approved') {
    res.status(400);
    throw new Error(`Only an approved leave can be revoked (current status: ${lv.status}).`);
  }

  const requester = await User.findById(lv.employee).select('role name email');
  if (requester?.role === 'hr' && req.user.role !== 'super_admin') {
    res.status(403);
    throw new Error('Only a Super Admin can revoke HR leave approvals.');
  }
  if (String(lv.employee) === String(req.user._id)) {
    res.status(403);
    throw new Error('You cannot revoke your own leave.');
  }

  const reason = (req.body?.reason || '').trim();
  // Reason is encouraged but not strictly required so HR can act quickly.

  // Days of this leave HR already handed back by marking them Present /
  // Unpaid in Attendance: the net refund is only what the leave still charged.
  const priorOverride = lv.paid
    ? (await attendanceOverridesForLeaves([lv.toObject()])).get(String(lv._id)) : null;
  const restoredNow = lv.paid ? Math.max(0, Math.round((lv.days - (priorOverride?.restored || 0)) * 100) / 100) : 0;

  lv.status = 'revoked';
  lv.revokedBy = req.user._id;
  lv.revokedAt = new Date();
  lv.revokeReason = reason;
  await lv.save();

  // Drop every leave-linked Attendance record so the calendar reverts to
  // its derived state (Present / Absent / Weekly Off / etc.).  Manual
  // overrides HR may have authored separately on the same days are NOT
  // touched -- those records have leaveId=null.
  try {
    const { clearAttendanceForLeave } = require('../services/leaveAttendance');
    const r = await clearAttendanceForLeave(lv._id);
    console.log(`[leave→att] revoked ${lv._id}: deleted ${r.deleted} attendance record(s)`);
  } catch (e) {
    console.error(`[leave→att] clear failed for ${lv._id}: ${e.message}`);
  }
  // Paid-leave marks on these days were charging nothing while the leave
  // covered them; with the leave gone they must charge again.
  // Runs BEFORE the refund so a Present mark's give-back is undone first and
  // the clamp at 0 below can never swallow part of the refund.
  if (lv.paid) await _reconcileMarks(lv, lv.fromDate, lv.toDate, req, 'revoked');

  // Restore the exact units the leave consumed (lv.days), but only if the
  // leave was paid -- unpaid approvals never touched the balance.
  if (lv.paid) {
    const user = await User.findById(lv.employee);
    if (user) {
      const cur = Number(user.leaveBalance?.used) || 0;
      // Math.max with 0 protects against accidental negatives if the
      // balance was manually edited downstream.
      user.leaveBalance.used = Math.max(0, Math.round((cur - lv.days) * 100) / 100);
      await user.save();
    }
  }

  // Bring Submissions + Compliance + Realtime nudges back into sync.
  // Every day previously covered by the revoked leave needs to be
  // re-materialised (or, if a full-day suppression had been applied,
  // un-hidden) via businessStateSync.
  let syncSummary = null;
  try {
    const businessStateSync = require('../services/businessStateSync');
    syncSummary = await businessStateSync.syncForLeave(lv, {
      trigger: 'leave_changed', actor: req.user._id,
      reason: `leave revoked: ${reason || 'no reason'}`,
    });
  } catch (e) {
    console.error(`[leave→sync] revoke ${lv._id}: ${e.message}`);
  }

  try {
    require('../services/events').publish('leave.status.changed', {
      leaveId: String(lv._id),
      employeeId: String(lv.employee),
      previousStatus: 'approved',
      newStatus: 'revoked',
      dayType: lv.dayType,
      fromDate: lv.fromDate,
      toDate: lv.toDate,
      trigger: 'revoke',
      actor: String(req.user._id),
    });
  } catch (_) { /* silent */ }

  // Phase 45 -- DISABLED.  Spec keeps only "leave approved" / "leave
  // rejected" notifications; revocation is not in that meaningful set.
  // The leave will visibly disappear from the employee's My Leaves
  // page, which is the canonical place to learn about it.

  logAudit(req, {
    action: requester?.role === 'hr' ? 'leave.revoke.hr' : 'leave.revoke.employee',
    targetType: 'Leave',
    targetId: lv._id,
    targetLabel: `${requester?.name || 'user'} ${lv.fromDate.toISOString().slice(0, 10)} → ${lv.toDate.toISOString().slice(0, 10)}`,
    meta: { revokedAt: lv.revokedAt, days: lv.days, paid: lv.paid, reason, restored: restoredNow },
  });

  res.json({ ...lv.toObject(), sync: syncSummary });
});

const reopen = asyncHandler(async (req, res) => {
  const leave = await Leave.findById(req.params.id);
  if (!leave) { res.status(404); throw new Error('Leave not found'); }
  if (leave.status !== 'revoked') {
    res.status(409);
    throw new Error('Only revoked leave can be reopened.');
  }

  const employee = await User.findById(leave.employee).select('role');
  if (!employee) { res.status(404); throw new Error('Employee not found'); }
  if (employee.role !== 'employee' && req.user.role !== 'super_admin') {
    res.status(403);
    throw new Error('Only a Super Admin can reopen HR leave requests.');
  }
  if (String(leave.employee) === String(req.user._id)) {
    res.status(403);
    throw new Error('You cannot reopen your own leave request.');
  }

  const overlaps = await findOverlappingLeaves(leave.employee, leave.fromDate, leave.toDate, leave._id);
  if (overlaps.length > 0) return res.status(409).json(_overlapConflictPayload(overlaps));

  const {
    decidedAt, decidedBy, hrNote, revokedAt, revokedBy, revokeReason,
    leaveType, fromDate, toDate, dayType, days, paid, modifiedOnApproval, modificationNote,
  } = leave;
  const archive = {
    decidedAt, decidedBy, hrNote, revokedAt, revokedBy, revokeReason,
    leaveType, fromDate, toDate, dayType, days, paid, modifiedOnApproval, modificationNote,
    reopenedAt: new Date(), reopenedBy: req.user._id, note: String(req.body?.note || '').trim(),
  };
  const updated = await Leave.findOneAndUpdate(
    { _id: leave._id, status: 'revoked', updatedAt: leave.updatedAt },
    {
      $set: { status: 'pending', reopenedAt: archive.reopenedAt, modifiedOnApproval: false },
      $unset: { decidedAt: 1, decidedBy: 1, hrNote: 1, revokedAt: 1, revokedBy: 1, revokeReason: 1, modifiedAt: 1, modifiedBy: 1, modificationNote: 1 },
      $push: { reopenHistory: archive },
    },
    { new: true, runValidators: true },
  );
  if (!updated) { res.status(409); throw new Error('This leave changed. Refresh the request and try again.'); }

  logAudit(req, {
    action: 'leave.reopen', targetType: 'Leave', targetId: leave._id,
    meta: { previousStatus: 'revoked', status: 'pending', note: archive.note },
  });
  res.json({ _id: updated._id, status: updated.status });
});

/* ================================================================
 *  Phase 76 -- Proper Leave Edit (PUT /leaves/:id)
 *
 *  Preserves the original document so audit history / attachments /
 *  linked references stay intact.  Recognised mutations:
 *
 *    dayType     ('full' <-> 'half')  -- must remain a single-day
 *                                         leave when 'half'.
 *    fromDate    -- clamped to <= toDate; only allowed to move.
 *    toDate      -- clamped to >= fromDate.
 *    leaveType   -- casual / sick / paid / unpaid / other.
 *    reason      -- free text.
 *    hrNote      -- free text.
 *    paid        -- explicit override (unpaid <-> paid).
 *
 *  A body of shape { force: true, forceReason: '...' } will suppress
 *  in-progress submissions when the new state is a full-day leave.
 *  Without `force`, the endpoint returns 409 with a conflict payload
 *  the frontend renders as the "Options" prompt from the spec.
 *
 *  Balance is reconciled based on days-delta so the ledger stays
 *  correct across full<->half + date-range edits.  ONE syncForLeave
 *  call fires at the end; ONE audit log entry captures the diff.
 * ================================================================ */
const edit = asyncHandler(async (req, res) => {
  const lv = await Leave.findById(req.params.id);
  if (!lv) { res.status(404); throw new Error('Leave not found'); }
  if (lv.status !== 'approved') {
    res.status(400);
    throw new Error(`Only an approved leave can be edited (current status: ${lv.status}).`);
  }

  const requester = await User.findById(lv.employee).select('role name');
  if (requester?.role === 'hr' && req.user.role !== 'super_admin') {
    res.status(403); throw new Error('Only a Super Admin can edit HR leave.');
  }
  if (String(lv.employee) === String(req.user._id)) {
    res.status(403); throw new Error('You cannot edit your own leave.');
  }

  // Capture the pre-image so businessStateSync can walk the UNION of
  // the old and new day ranges (edits that shrink the window need to
  // sync the days that dropped off).
  const previous = {
    fromDate: lv.fromDate, toDate: lv.toDate,
    dayType:  lv.dayType,  leaveType: lv.leaveType,
    days:     lv.days,     paid: lv.paid,
    reason:   lv.reason,   hrNote: lv.hrNote,
  };

  const body = req.body || {};
  const patch = {};
  if (body.dayType   && ['full', 'half'].includes(body.dayType))   patch.dayType   = body.dayType;
  if (body.leaveType && ['casual', 'sick', 'paid', 'unpaid', 'other'].includes(body.leaveType)) patch.leaveType = body.leaveType;
  if (body.reason    !== undefined) patch.reason    = String(body.reason || '').trim();
  if (body.hrNote    !== undefined) patch.hrNote    = String(body.hrNote || '').trim();
  if (body.fromDate  !== undefined) patch.fromDate  = startOfDay(new Date(body.fromDate));
  if (body.toDate    !== undefined) patch.toDate    = startOfDay(new Date(body.toDate));
  if (body.paid      !== undefined) patch.paid      = !!body.paid;
  // The paid flag follows the leave type unless HR overrides it explicitly.  Changing
  // the type alone (unpaid -> casual / paid ...) used to leave `paid` stale, so the
  // leave said "paid" while its attendance (and the balance) stayed unpaid.
  else if (patch.leaveType && patch.leaveType !== lv.leaveType) patch.paid = paidFlagForLeaveType(patch.leaveType);

  const forced = !!body.force;
  const forceReason = String(body.forceReason || '').trim();

  // Apply the patch to a working copy and validate.
  const next = {
    fromDate:  patch.fromDate  || lv.fromDate,
    toDate:    patch.toDate    || lv.toDate,
    dayType:   patch.dayType   || lv.dayType,
    leaveType: patch.leaveType || lv.leaveType,
    paid:      patch.paid      !== undefined ? patch.paid : lv.paid,
  };
  const isSingleDay = _dayEq(next.fromDate, next.toDate);
  if (next.dayType === 'half' && !isSingleDay) {
    res.status(400); throw new Error('Half-day leave is only allowed on a single-day request.');
  }
  if (new Date(next.fromDate).getTime() > new Date(next.toDate).getTime()) {
    res.status(400); throw new Error('fromDate must be <= toDate.');
  }

  // F1 -- overlap guard on post-approval edit.  Validate the NEW window
  // against the employee's OTHER active leaves (excluding this one)
  // BEFORE mutating the document, balance, attendance, or firing sync.
  // A conflict throws 409 and the leave keeps its current dates/state.
  // Checked against other APPROVED leaves (the actual date occupancy);
  // this edit path only runs on already-approved leaves.
  const editOverlaps = await findOverlappingLeaves(lv.employee, next.fromDate, next.toDate, lv._id, ['approved']);
  if (editOverlaps.length > 0) {
    res.status(409).json(_overlapConflictPayload(editOverlaps));
    return;
  }

  // Days delta = new units - old units.  Balance is only touched on
  // paid leaves.  Unpaid <-> paid transitions credit / debit the full
  // new day count.
  //
  // Issue #2 fix: use the SAME canonical calculator apply() and
  // decide() use -- effectiveLeaveDays -- so weekly-offs and
  // company/event holidays inside the range are excluded.  The
  // previous raw `(to-from)/DAY + 1` formula counted them, producing
  // a larger day count (and wrong balance delta) than the other paths.
  const _editWeeklyOff = (await User.findById(lv.employee).select('weeklyOff'))?.weeklyOff || [0];
  const _editHolidaySet = await require('../services/eventOccurrences').holidayDaySet(next.fromDate, next.toDate);
  const nextDays = effectiveLeaveDays({
    from: next.fromDate,
    to: next.toDate,
    weeklyOff: _editWeeklyOff,
    dayType: next.dayType,
    holidaySet: _editHolidaySet,
  });

  // Conflict pre-check (before mutating anything): if the NEW state
  // is a full-day leave, dry-run the sync to see whether any day now
  // suppresses a Submission with employee work.
  const bss = require('../services/businessStateSync');
  const willBeFullDay = next.dayType === 'full';
  if (willBeFullDay && !forced) {
    try {
      const dry = await bss.syncEmployeeRange({
        employeeId: lv.employee,
        from: new Date(Math.min(new Date(previous.fromDate).getTime(), new Date(next.fromDate).getTime())),
        to:   new Date(Math.max(new Date(previous.toDate).getTime(),   new Date(next.toDate).getTime())),
        trigger: 'leave_changed',
        actor: req.user._id,
        dryRun: true,
      });
      const workConflicts = (dry.conflicts || []).filter((c) => c.code === 'submission_has_work');
      // We DRY-RAN against the CURRENT leave state.  To predict the
      // NEW state, we also need to consider the days that will now be
      // covered by a full-day leave but currently are not (e.g. half
      // -> full).  Simplest correct: also dry-run each new-window day
      // via a shim leave override.
      if (patch.dayType === 'full' && lv.dayType !== 'full') {
        // For same-day edits, check today's existing sub for work.
        const dayStart = startOfDay(next.fromDate);
        const existing = await Submission.find({
          employee: lv.employee, date: dayStart,
          deleted: { $ne: true }, hidden: { $ne: true },
        });
        for (const sub of existing) {
          if (bss._hasEmployeeWork(sub)) {
            workConflicts.push({
              code: 'submission_has_work', submissionId: sub._id,
              template: sub.template,
              message: 'Employee has already started work on this submission.',
              date: startOfDay(next.fromDate).toISOString().slice(0, 10),
            });
          }
        }
      }
      if (workConflicts.length > 0) {
        res.status(409).json({
          conflict: true,
          code: 'submission_has_work',
          message: 'Employee has already started today\'s work. Provide force:true with forceReason to proceed.',
          conflicts: workConflicts,
        });
        return;
      }
    } catch (e) { console.error('[leave.edit conflict pre-check]', e.message); }
  }

  // Balance lock: an edit may not charge more than the employee has left.
  {
    const extra = (next.paid ? nextDays : 0) - (previous.paid ? (Number(previous.days) || 0) : 0);
    const marks = await projectedMarkChange({
      employeeId: lv.employee, leaveId: lv._id,
      from: new Date(Math.min(new Date(previous.fromDate).getTime(), new Date(next.fromDate).getTime())),
      to: new Date(Math.max(new Date(previous.toDate).getTime(), new Date(next.toDate).getTime())),
      coverage: next.paid ? { from: next.fromDate, to: next.toDate, dayType: next.dayType } : null,
    });
    const owner = await User.findById(lv.employee).select('name leaveBalance');
    const shortfall = balanceShortfall(owner, extra + marks);
    if (shortfall) { res.status(400); throw new Error(shortfall); }
  }

  // Apply the patch to the persistent doc.
  Object.assign(lv, patch);
  lv.days = nextDays;
  await lv.save();

  // Reconcile balance: adjust user.leaveBalance.used by (new - old) IF
  // paid; unpaid -> paid transitions debit fully; paid -> unpaid credits
  // fully.
  const user = await User.findById(lv.employee);
  if (user) {
    const wasPaid = previous.paid;
    const isPaid  = lv.paid;
    let delta = 0;
    if (wasPaid && isPaid)  delta = nextDays - (Number(previous.days) || 0);
    else if (!wasPaid && isPaid) delta = nextDays;
    else if (wasPaid && !isPaid) delta = -(Number(previous.days) || 0);
    if (delta !== 0) {
      const cur = Number(user.leaveBalance?.used) || 0;
      user.leaveBalance.used = Math.max(0, Math.round((cur + delta) * 100) / 100);
      await user.save();
    }
  }

  // Attendance sync -- ONE reconcile of this leave's records: refreshes rows whose
  // paid / half-day classification changed, creates rows for new days, releases rows
  // for days that left the window (a manual mark a leave had superseded is given
  // back).  No clear-then-recreate, so nothing else on those days is disturbed.
  try {
    await require('../services/leaveAttendance').syncAttendanceForLeave(lv);
  } catch (e) { console.error('[leave.edit attendance]', e.message); }
  // Coverage changed on the union of the old and new windows.
  await _reconcileMarks(lv,
    new Date(Math.min(new Date(previous.fromDate).getTime(), new Date(lv.fromDate).getTime())),
    new Date(Math.max(new Date(previous.toDate).getTime(), new Date(lv.toDate).getTime())),
    req, 'edited');

  // Business-state sync across the UNION of previous + new window.
  let syncSummary = null;
  try {
    syncSummary = await bss.syncForLeave(lv, {
      trigger: 'leave_changed', actor: req.user._id, previous,
      force: forced, reason: forceReason || `edit: ${previous.dayType} -> ${lv.dayType}`,
    });
  } catch (e) { console.error('[leave.edit sync]', e.message); }

  // Audit + event bus.
  logAudit(req, {
    action: 'leave.edit',
    targetType: 'Leave', targetId: lv._id,
    targetLabel: `edit ${lv.fromDate.toISOString().slice(0, 10)} → ${lv.toDate.toISOString().slice(0, 10)}`,
    meta: {
      previous: {
        fromDate: previous.fromDate, toDate: previous.toDate,
        dayType: previous.dayType, leaveType: previous.leaveType,
        days: previous.days, paid: previous.paid, reason: previous.reason, hrNote: previous.hrNote,
      },
      next: {
        fromDate: lv.fromDate, toDate: lv.toDate,
        dayType: lv.dayType, leaveType: lv.leaveType,
        days: lv.days, paid: lv.paid, reason: lv.reason, hrNote: lv.hrNote,
      },
      forced, forceReason: forced ? forceReason : '',
    },
  });
  try {
    require('../services/events').publish('leave.status.changed', {
      leaveId: String(lv._id),
      employeeId: String(lv.employee),
      previousStatus: 'approved',
      newStatus: 'approved',
      previous: {
        fromDate: previous.fromDate, toDate: previous.toDate,
        dayType: previous.dayType, days: previous.days, paid: previous.paid,
      },
      next: {
        fromDate: lv.fromDate, toDate: lv.toDate,
        dayType: lv.dayType, days: lv.days, paid: lv.paid,
      },
      trigger: 'edit',
      actor: String(req.user._id),
    });
  } catch (_) { /* silent */ }

  res.json({ ...lv.toObject(), sync: syncSummary });
});

module.exports = { apply, myLeaves, listAll, decide, setBalance, calendar, revoke, reopen, edit };
