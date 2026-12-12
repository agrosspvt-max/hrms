/**
 * leavePresentOverride.test.js -- the attendance mark decides a leave day
 * exactly ONCE, however it was recorded: HR marking the day Paid in
 * attendance, the employee's leave being approved, or both, in any order.
 *
 * Regression for: AMI0073 showed -2.5 remaining.  HR marked 30 Nov-4 Dec
 * Full Paid in attendance (charged 5), then her leave for the same days was
 * approved (charged 5 again).  Approval never looked at the existing marks.
 *
 *   cd backend && node services/compliance/__tests__/leaveDoubleDeduction.test.js
 */
process.env.NODE_ENV = 'test';
const assert = require('assert');
const mongoose = require('mongoose');
const _stub = require('./_stubMongo');
const oid = () => new mongoose.Types.ObjectId();
const M = (n) => require(`../../../models/${n}`);
const names = ['User', 'Leave', 'Submission', 'Attendance', 'Holiday', 'Template', 'Assignment', 'DependencyTask', 'Penalty', 'Notification',
  'ComplianceRule', 'ComplianceIncident', 'ComplianceEvent', 'ComplianceActionEffect', 'MarksLedger', 'FinancialLedger', 'PercentageLedger',
  'AttendanceLedger', 'AuditLog', 'Event'];
const models = names.map(M);
const [User, Leave, , Attendance] = models;
models.forEach((m, i) => (names[i] === 'ComplianceIncident'
  ? _stub.install(m, { uniqueBy: [{ keys: ['naturalKey'], filter: { source: 'automatic' } }] })
  : _stub.install(m)));

const lc = require('../../../controllers/leaveController');
const ac = require('../../../controllers/attendanceController');
const { reconcileManualLeaveDeltas } = require('../../../utils/leaveAccounting');
const D = (s) => new Date(`${s}T00:00:00Z`);
let n = 0; const ok = (m) => { n += 1; console.log(`  ok  ${n}: ${m}`); };

const mkRes = () => { const r = { statusCode: 200 }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
const run = async (h, body, id, user, query = {}) => {
  const res = mkRes();
  await h({ body, params: { id: String(id) }, user, ip: '1', get: () => '', headers: {}, query }, res, (e) => { if (e) throw e; });
  return res;
};
const hr = () => User.create({ _id: oid(), name: 'HR', employeeId: `HR${oid()}`.slice(0, 10), email: `h${oid()}@x`, password: 'p', role: 'hr', status: 'active' });
const emp = () => User.create({ _id: oid(), name: 'Emp', employeeId: `E${oid()}`.slice(0, 10), email: `e${oid()}@x`, password: 'p', role: 'employee',
  status: 'active', weeklyOff: [0], leaveBalance: { yearlyAllowance: 20.5, monthlyAllowance: 1.5, used: 0 } });
// Mon 30 Nov - Fri 4 Dec 2026: five working days (weekly off = Sunday).
const leave = (e, over = {}) => Leave.create({ _id: oid(), employee: e._id, leaveType: 'paid', dayType: 'full',
  fromDate: D('2026-11-30'), toDate: D('2026-12-04'), days: 5, status: 'pending', paid: true, ...over });
const WEEK = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'];
const mark = (H, E, day, status = 'full_paid') => run(ac.setStatus, { date: day, status }, E._id, H);
const approve = (H, lv) => run(lc.decide, { decision: 'approved' }, lv._id, H);
const used = async (E) => (await User.findById(E._id)).leaveBalance.used;
const { attendanceOverridesForLeaves } = require('../../../utils/leaveAccounting');
const Event = M('Event');
const status = async (E, day) => (await Attendance.findOne({ employee: E._id, date: D(day) }))?.status ?? null;
const override = async (lv) => (await attendanceOverridesForLeaves([await Leave.findById(lv._id).lean()])).get(String(lv._id)) || null;
// Fri 11 Dec 2026: a one-day leave (the AMI0071 case).
const oneDay = (E, over = {}) => leave(E, { fromDate: D('2026-12-11'), toDate: D('2026-12-11'), days: 1, ...over });

(async () => {
  /* 1: the reported case */
  _stub.reset(); let H = await hr(); let E = await emp();
  let lv = await oneDay(E); await approve(H, lv);
  assert.strictEqual(await used(E), 1);
  await mark(H, E, '2026-12-11', 'present');
  assert.strictEqual(await used(E), 0, 'the day goes back to the balance');
  let o = await override(lv);
  assert.ok(o && o.fullyOverridden && o.label === 'Present' && o.restored === 1 && o.chargedDays === 0);
  ok('1  approved 1-day leave, HR marks it Present -> used 1 -> 0; the request shows "Marked Present"');

  /* 2: clearing the mark gives the day back to the leave */
  await run(ac.clearStatus, {}, E._id, H, { date: '2026-12-11' });
  assert.strictEqual(await used(E), 1);
  assert.strictEqual(await status(E, '2026-12-11'), 'full_paid', 'the leave row is back, not Absent');
  assert.strictEqual(await override(lv), null);
  ok('2  HR clears the Present mark -> used 1 again and the day shows the leave again');

  /* 3: revoking after a Present mark never double-refunds */
  await mark(H, E, '2026-12-11', 'present');
  await run(lc.revoke, { reason: 't' }, lv._id, H);
  assert.strictEqual(await used(E), 0);
  assert.strictEqual(await status(E, '2026-12-11'), 'present');
  ok('3  marked Present, then the leave is revoked -> used 0 (not -1), the Present mark stays');

  /* 4: Unpaid / Absent marks also stop the leave charging (no double penalty) */
  for (const st of ['full_unpaid', 'absent']) {
    _stub.reset(); H = await hr(); E = await emp();
    lv = await oneDay(E); await approve(H, lv);
    await mark(H, E, '2026-12-11', st);
    assert.strictEqual(await used(E), 0, st);
  }
  ok('4  an Unpaid or Absent mark on an approved paid leave day -> balance not charged');

  /* 5: Half Paid on a full-day leave charges half */
  _stub.reset(); H = await hr(); E = await emp();
  lv = await oneDay(E); await approve(H, lv);
  await mark(H, E, '2026-12-11', 'half_paid');
  assert.strictEqual(await used(E), 0.5);
  o = await override(lv);
  assert.ok(o && o.restored === 0.5 && !o.fullyOverridden);
  ok('5  Half Paid mark on a full-day leave -> used 0.5; shown as partly changed');

  /* 6: multi-day leave, one day Present */
  _stub.reset(); H = await hr(); E = await emp();
  lv = await leave(E); await approve(H, lv);
  await mark(H, E, '2026-12-02', 'present');
  assert.strictEqual(await used(E), 4);
  o = await override(lv);
  assert.ok(o && !o.fullyOverridden && o.chargedDays === 4 && o.days.length === 1);
  ok('6  5-day leave with one day marked Present -> used 4; request stays Approved with a note');

  /* 7: Present mark made BEFORE the approval */
  _stub.reset(); H = await hr(); E = await emp();
  await mark(H, E, '2026-12-11', 'present');
  lv = await oneDay(E); await approve(H, lv);
  assert.strictEqual(await used(E), 0);
  assert.strictEqual(await status(E, '2026-12-11'), 'present');
  ok('7  day already marked Present, then the leave is approved -> used 0, Present kept');

  /* 8: a mark on a holiday inside the leave window refunds nothing */
  _stub.reset(); H = await hr(); E = await emp();
  await Event.create({ _id: oid(), title: 'Fest', date: D('2026-12-02'), startDate: D('2026-12-02'), isHoliday: true, createdBy: H._id });
  lv = await leave(E, { days: 4 }); await approve(H, lv);
  assert.strictEqual(await used(E), 4);
  await mark(H, E, '2026-12-02', 'present');
  assert.strictEqual(await used(E), 4, 'the holiday was never charged, so nothing comes back');
  ok('8  Present on a holiday inside the leave window -> used unchanged');

  /* 9: a deleted employee's leave (populated employee: null) never breaks the list */
  const orphan = { _id: oid(), employee: null, status: 'approved', paid: true, fromDate: D('2026-12-11'), toDate: D('2026-12-11'), days: 1 };
  const m = await attendanceOverridesForLeaves([orphan, await Leave.findById(lv._id).lean()]);
  assert.ok(!m.has(String(orphan._id)));
  ok('9  a leave whose employee was deleted is skipped, the rest still load');

  console.log(`\n${n} passed`);
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
