/**
 * leaveDoubleDeduction.test.js -- a leave day is charged to the balance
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

(async () => {
  /* 1: the AMI0073 sequence -- marks first, then the leave is approved */
  _stub.reset(); let H = await hr(); let E = await emp();
  for (const d of WEEK) await mark(H, E, d);
  assert.strictEqual(await used(E), 5);
  let lv = await leave(E); await approve(H, lv);
  assert.strictEqual(await used(E), 5, 'five days charged once, not 10');
  ok('1  HR marks 5 days Full Paid, THEN the 5-day leave is approved -> used 5 (was 10)');

  /* 2: her extra marks outside the leave still charge */
  await mark(H, E, '2026-12-05'); await mark(H, E, '2026-12-07');
  assert.strictEqual(await used(E), 7);
  ok('2  plus two marks outside the leave (5 Dec, 7 Dec) -> used 7: only uncovered days add');

  /* 3: approval first, then marks */
  _stub.reset(); H = await hr(); E = await emp();
  lv = await leave(E); await approve(H, lv);
  for (const d of WEEK) await mark(H, E, d);
  assert.strictEqual(await used(E), 5);
  ok('3  leave approved, THEN HR marks the same days Full Paid -> used 5');

  /* 4: approve, mark, revoke -> the marks charge again */
  await run(lc.revoke, { reason: 't' }, lv._id, H);
  assert.strictEqual(await used(E), 5, 'the days are still marked paid leave');
  ok('4  ...then the leave is revoked -> used stays 5 (the marked days now charge; was 0)');

  /* 5: mark, approve, revoke */
  _stub.reset(); H = await hr(); E = await emp();
  for (const d of WEEK) await mark(H, E, d);
  lv = await leave(E); await approve(H, lv);
  await run(lc.revoke, { reason: 't' }, lv._id, H);
  assert.strictEqual(await used(E), 5);
  ok('5  marks, approve, revoke -> used 5 throughout, never 10 or 0');

  /* 6: half-day mark under a full-day leave, and a half-day leave under a full-day mark */
  _stub.reset(); H = await hr(); E = await emp();
  await mark(H, E, '2026-11-30', 'half_paid');
  lv = await leave(E, { fromDate: D('2026-11-30'), toDate: D('2026-11-30'), days: 1 }); await approve(H, lv);
  // The Half Paid mark stays on the day (attendance + salary show half), so the
  // balance charges what the mark says: 0.5, not the leave's full day.
  assert.strictEqual(await used(E), 0.5);
  const E2 = await emp();
  await mark(H, E2, '2026-11-30', 'full_paid');
  const lv2 = await leave(E2, { fromDate: D('2026-11-30'), toDate: D('2026-11-30'), days: 0.5, dayType: 'half' }); await approve(H, lv2);
  assert.strictEqual(await used(E2), 1, 'half from the leave + the uncovered half from the mark');
  ok('6  mixed half/full: the attendance mark decides the day (0.5 under a full-day leave; 1 over a half-day leave)');

  /* 7: editing the leave shorter -> days it no longer covers charge via their marks */
  _stub.reset(); H = await hr(); E = await emp();
  for (const d of WEEK.slice(0, 3)) await mark(H, E, d);
  lv = await leave(E, { toDate: D('2026-12-02'), days: 3 }); await approve(H, lv);
  assert.strictEqual(await used(E), 3);
  await run(lc.edit, { toDate: '2026-11-30' }, lv._id, H);
  assert.strictEqual((await Leave.findById(lv._id)).days, 1);
  assert.strictEqual(await used(E), 3, 'leave refunds 2, the two still-marked days charge 2');
  ok('7  3-day leave over 3 marks edited down to 1 day -> used stays 3');

  /* 8: unpaid leave never absorbs a paid mark */
  _stub.reset(); H = await hr(); E = await emp();
  await mark(H, E, '2026-11-30');
  lv = await leave(E, { leaveType: 'unpaid', paid: false, fromDate: D('2026-11-30'), toDate: D('2026-11-30'), days: 1 }); await approve(H, lv);
  assert.strictEqual(await used(E), 1);
  ok('8  unpaid leave over a paid mark -> the mark keeps charging (used 1)');

  /* 9: clearing a covered mark changes nothing; clearing an uncovered one refunds it */
  _stub.reset(); H = await hr(); E = await emp();
  for (const d of WEEK) await mark(H, E, d);
  await mark(H, E, '2026-12-05');
  lv = await leave(E); await approve(H, lv);
  assert.strictEqual(await used(E), 6);
  await run(ac.clearStatus, {}, E._id, H, { date: '2026-12-01' });
  assert.strictEqual(await used(E), 6, 'the leave still covers 1 Dec');
  await run(ac.clearStatus, {}, E._id, H, { date: '2026-12-05' });
  assert.strictEqual(await used(E), 5);
  ok('9  clearing a covered mark keeps used 6; clearing the uncovered 5 Dec mark -> 5');

  /* 10: repairing records written by the old code (preview, then apply, then idempotent) */
  _stub.reset(); H = await hr(); E = await emp();
  for (const d of WEEK) await Attendance.create({ employee: E._id, date: D(d), status: 'full_paid', source: 'manual', leaveDelta: 1 });
  await Leave.create({ _id: oid(), employee: E._id, leaveType: 'paid', dayType: 'full', fromDate: D('2026-11-30'), toDate: D('2026-12-04'),
    days: 5, status: 'approved', paid: true, decidedAt: new Date() });
  await User.updateOne({ _id: E._id }, { $set: { 'leaveBalance.used': 10 } });
  const preview = await reconcileManualLeaveDeltas(E._id, D('2026-11-30'), D('2026-12-04'), { apply: false });
  assert.deepStrictEqual([preview.change, preview.rows.length, await used(E)], [-5, 5, 10]);
  const applied = await reconcileManualLeaveDeltas(E._id, D('2026-11-30'), D('2026-12-04'));
  assert.deepStrictEqual([applied.change, await used(E)], [-5, 5]);
  const again = await reconcileManualLeaveDeltas(E._id, D('2026-11-30'), D('2026-12-04'));
  assert.deepStrictEqual([again.change, again.rows.length, await used(E)], [0, 0, 5]);
  ok('10 old double-counted records: preview reports -5 without writing; apply 10 -> 5; a second run changes nothing');

  console.log(`\n  ${n} leave double-deduction checks passed`);
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
