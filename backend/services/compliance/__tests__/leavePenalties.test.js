/**
 * leavePenalties.test.js -- a leave approved AFTER its day clears the
 * penalties that day already collected; a rejected one does not.
 *
 *   cd backend && node services/compliance/__tests__/leavePenalties.test.js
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
const Penalty = M('Penalty'); const Submission = M('Submission');
const engine = require('../../penaltyEngine');
const DAY = '2026-12-15';                                   // Tuesday
const one = (E, over = {}) => leave(E, { fromDate: D(DAY), toDate: D(DAY), days: 1, ...over });
const stub = (E, day = DAY, over = {}) => Submission.create({ _id: oid(), employee: E._id, date: D(day), template: oid(), templateType: 'task', submitted: false, tasks: [], ...over });
const pen = (E, over = {}) => Penalty.create({ _id: oid(), employee: E._id, category: 'missed_submission', source: 'automatic', probable: false, status: 'active', targetDate: D(DAY), submission: null, ...over });
const st = async (p) => (await Penalty.findById(p._id)).status;
const setup = async () => { _stub.reset(); return [await hr(), await emp()]; };

(async () => {
  for (const type of ['paid', 'unpaid']) {
    const [H, E] = await setup();
    const s = await stub(E); const lv = await one(E, { leaveType: type, paid: type === 'paid' });
    const p = await pen(E, { submission: s._id }); const p2 = await pen(E, { category: 'performance_lock', submission: s._id });
    await approve(H, lv);
    assert.deepStrictEqual([await st(p), await st(p2)], ['cancelled', 'cancelled'], type);
    ok(`applied for 15 Dec, approved (${type}) later -> every automatic penalty of that day is cancelled`);
    // the daily run must not raise it again
    await engine.enforceAbsentSubmission({ employeeId: E._id, previousDay: D(DAY) });
    assert.strictEqual((await Penalty.find({ employee: E._id, status: 'active' })).length, 0);
    ok(`   ...and the daily run does not raise it again (${type})`);
  }

  let [H, E] = await setup(); let s = await stub(E); let lv = await one(E); let p = await pen(E, { submission: s._id });
  await run(lc.decide, { decision: 'rejected' }, lv._id, H);
  assert.strictEqual(await st(p), 'active'); ok('rejected -> the penalty stays');

  [H, E] = await setup(); s = await stub(E); lv = await one(E); p = await pen(E, { submission: s._id });
  const manual = await pen(E, { category: 'manual_marks', source: 'manual' });
  const other = await pen(E, { targetDate: D('2026-12-16') });
  const E2 = await emp(); const theirs = await pen(E2);
  await approve(H, lv);
  assert.deepStrictEqual([await st(p), await st(manual), await st(other), await st(theirs)], ['cancelled', 'active', 'active', 'active']);
  ok('HR-made penalties, other days and other employees are untouched');

  await run(lc.revoke, { reason: 't' }, lv._id, H);
  assert.strictEqual(await st(p), 'active'); ok('leave revoked -> the penalty it cancelled comes back');

  [H, E] = await setup(); s = await stub(E); lv = await one(E); p = await pen(E, { submission: s._id, status: 'cancelled', cancelReason: 'HR waived' });
  await approve(H, lv); await run(lc.revoke, { reason: 't' }, lv._id, H);
  assert.strictEqual(await st(p), 'cancelled'); ok('a penalty HR cancelled by hand never comes back on revoke');

  [H, E] = await setup(); s = await stub(E); lv = await one(E); p = await pen(E, { submission: s._id });
  await approve(H, lv); await Submission.updateOne({ _id: s._id }, { $set: { submitted: true } });
  await run(lc.revoke, { reason: 't' }, lv._id, H);
  assert.strictEqual(await st(p), 'cancelled'); ok('work submitted meanwhile -> not restored on revoke');

  [H, E] = await setup(); s = await stub(E); lv = await one(E, { dayType: 'half', days: 0.5 }); p = await pen(E, { submission: s._id });
  await approve(H, lv);
  assert.strictEqual(await st(p), 'active'); ok('half-day leave -> work was still due, the penalty stays');

  [H, E] = await setup(); s = await stub(E); lv = await one(E); p = await pen(E, { submission: s._id });
  await mark(H, E, DAY, 'present'); await approve(H, lv);
  assert.strictEqual(await st(p), 'active'); ok('HR marked the day Present -> the penalty stays');

  [H, E] = await setup(); lv = await leave(E, { fromDate: D('2026-12-14'), toDate: D('2026-12-16'), days: 3 });
  const ps = []; for (const d of ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17']) { const x = await stub(E, d); ps.push(await pen(E, { targetDate: D(d), submission: x._id })); }
  await approve(H, lv);
  assert.deepStrictEqual(await Promise.all(ps.map(st)), ['cancelled', 'cancelled', 'cancelled', 'active']);
  await run(lc.edit, { toDate: '2026-12-15' }, lv._id, H);
  assert.deepStrictEqual(await Promise.all(ps.map(st)), ['cancelled', 'cancelled', 'active', 'active']);
  ok('multi-day leave clears each of its days; shortening it gives back only the dropped day');

  console.log(`\n  ${n} leave-penalty checks passed`); process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
