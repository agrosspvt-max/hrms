/**
 * leaveBalanceLock.test.js -- nobody can take more paid leave than is left.
 *   cd backend && node services/compliance/__tests__/leaveBalanceLock.test.js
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
const DAY = '2026-12-15';
const withLeft = async (left) => { _stub.reset(); const H = await hr(); const E = await emp();
  await User.updateOne({ _id: E._id }, { $set: { leaveBalance: { yearlyAllowance: 20, used: 20 - left } } }); return [H, E]; };
const one = (E, over = {}) => leave(E, { fromDate: D(DAY), toDate: D(DAY), days: 1, ...over });
const st = async (lv) => (await Leave.findById(lv._id)).status;
const row = (E, d = DAY) => Attendance.findOne({ employee: E._id, date: D(d) });
const refused = async (fn) => { let r; try { r = await fn(); } catch (e) { r = { err: e }; } assert.ok(/Not enough leave balance/.test(r.err?.message || r.body?.message || ''), 'should be refused'); };

(async () => {
  let [H, E] = await withLeft(0);
  await refused(() => mark(H, E, DAY, 'full_paid')); await refused(() => mark(H, E, DAY, 'half_paid'));
  assert.strictEqual(await used(E), 20); assert.ok(!(await row(E)));
  ok('0 left: HR cannot mark Full or Half Paid; nothing is written');
  for (const s of ['full_unpaid', 'present', 'absent']) await mark(H, E, DAY, s);
  assert.strictEqual(await used(E), 20); ok('0 left: Unpaid / Present / Absent marks still work');

  for (const type of ['paid', 'casual', 'sick', 'other']) {
    [H, E] = await withLeft(0); const lv = await one(E, { leaveType: type });
    await refused(() => approve(H, lv));
    assert.deepStrictEqual([await st(lv), await used(E)], ['pending', 20]);
  }
  ok('0 left: paid / casual / sick / other leave cannot be approved and stays pending');
  [H, E] = await withLeft(0); let lv = await one(E, { leaveType: 'unpaid', paid: false }); await approve(H, lv);
  assert.strictEqual(await st(lv), 'approved'); ok('0 left: unpaid leave can be approved');
  await refused(() => run(lc.edit, { leaveType: 'casual' }, lv._id, H));
  assert.deepStrictEqual([(await Leave.findById(lv._id)).leaveType, await used(E)], ['unpaid', 20]);
  ok('0 left: an approved unpaid leave cannot be changed to casual');

  [H, E] = await withLeft(0.5);
  await refused(() => mark(H, E, DAY, 'full_paid')); await mark(H, E, DAY, 'half_paid');
  assert.strictEqual(await used(E), 20); ok('half a day left: Half Paid allowed, Full Paid refused');

  [H, E] = await withLeft(1); await mark(H, E, DAY); lv = await one(E); await approve(H, lv);
  assert.deepStrictEqual([await st(lv), await used(E)], ['approved', 20]);
  ok('last day already marked Paid: approving its leave is allowed (charged once)');

  [H, E] = await withLeft(1); lv = await one(E); await approve(H, lv);
  await mark(H, E, DAY, 'present'); await mark(H, E, '2026-12-16');
  await refused(() => run(ac.clearStatus, {}, E._id, H, { date: DAY }));
  assert.strictEqual(await used(E), 20); ok('a given-back leave day spent elsewhere cannot be charged again');

  [H, E] = await withLeft(-2); await mark(H, E, DAY, 'full_unpaid');
  [H, E] = await withLeft(1); await mark(H, E, DAY);
  await User.updateOne({ _id: E._id }, { $set: { leaveBalance: { yearlyAllowance: 20, used: 22 } } });
  await mark(H, E, DAY, 'present'); assert.strictEqual(await used(E), 21);
  ok('a negative balance can still be reduced');

  [H, E] = await withLeft(0);
  const res = await run(ac.bulkSetStatus, { employeeIds: [String(E._id)], date: DAY, status: 'full_paid' }, E._id, H);
  assert.strictEqual(res.body.failedCount, 1); assert.strictEqual(await used(E), 20);
  ok('bulk marking reports the employee as failed');

  [H, E] = await withLeft(1);
  for (const [who, type] of [[E, 'casual']]) {
    const me = await User.findById(who._id);
    const res2 = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await refused(() => new Promise((resolve, reject) => {
      lc.apply({ body: { leaveType: type, fromDate: '2026-12-15', toDate: '2026-12-17', dayType: 'full', reason: 'x' }, params: {}, user: me, ip: '1', get: () => '', headers: {}, query: {} }, res2, (e) => (e ? reject(e) : resolve(res2)));
    }));
  }
  assert.strictEqual(await Leave.countDocuments({ employee: E._id }), 0);
  ok('applying for more days than are left is refused; no request is created');

  [H, E] = await withLeft(1);
  let r3; try { r3 = await run(lc.setBalance, { used: 25 }, E._id, H); } catch (e) { r3 = { err: e }; }
  assert.ok(/cannot go below 0/.test(r3.err?.message || r3.body?.message || ''), 'should be refused');
  assert.strictEqual(await used(E), 19); ok('Used cannot be edited past the allowance');

  console.log(`\n  ${n} balance-lock checks passed`); process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
