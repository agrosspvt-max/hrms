/**
 * leaveHolidayAttendance.test.js -- an approved leave that spans a holiday
 * must not write an "approved leave" attendance row on the holiday.
 *
 * Regression for: a holiday created as an Event (festival / "work stops")
 * was excluded from the leave's day count (correctly, no balance charged),
 * but the attendance sync only checked the Holiday list, so it wrote a
 * full_paid leave row there and Attendance showed the day as leave.
 *
 *   cd backend && node services/compliance/__tests__/leaveHolidayAttendance.test.js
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
const [User, Leave, , Attendance, Holiday] = models;
const Event = models[names.indexOf('Event')];
models.forEach((m, i) => (names[i] === 'ComplianceIncident'
  ? _stub.install(m, { uniqueBy: [{ keys: ['naturalKey'], filter: { source: 'automatic' } }] })
  : _stub.install(m)));

const lc = require('../../../controllers/leaveController');
const la = require('../../leaveAttendance');
const D = (s) => new Date(`${s}T00:00:00Z`);
let n = 0; const ok = (m) => { n += 1; console.log(`  ok  ${n}: ${m}`); };

const mkRes = () => { const r = { statusCode: 200 }; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
const run = async (h, body, id, user) => {
  const res = mkRes();
  await h({ body, params: { id: String(id) }, user, ip: '1', get: () => '', headers: {}, query: {} }, res, (e) => { if (e) throw e; });
  return res;
};
const hr = () => User.create({ _id: oid(), name: 'HR', employeeId: `HR${oid()}`.slice(0, 10), email: `h${oid()}@x`, password: 'p', role: 'hr', status: 'active' });
const emp = () => User.create({ _id: oid(), name: 'Emp', employeeId: `E${oid()}`.slice(0, 10), email: `e${oid()}@x`, password: 'p', role: 'employee',
  status: 'active', weeklyOff: [0], leaveBalance: { yearlyAllowance: 20, monthlyAllowance: 2, used: 0 } });
// Thu 27 - Sat 29 Aug 2026; the 28th is a holiday.
const leave = (e) => Leave.create({ _id: oid(), employee: e._id, leaveType: 'paid', dayType: 'full',
  fromDate: D('2026-08-27'), toDate: D('2026-08-29'), days: 2, status: 'pending', paid: true }); // as apply() counts it
const daysWithRows = (e) => _stub.rows(Attendance).filter((r) => String(r.employee) === String(e._id))
  .map((r) => r.date.toISOString().slice(0, 10)).sort();
const used = async (e) => (await User.findById(e._id)).leaveBalance.used;

(async () => {
  /* 1: holiday created as an Event */
  _stub.reset(); let H = await hr(); let E = await emp();
  await Event.create({ type: 'festival', title: 'Festival', startDate: D('2026-08-28'), endDate: D('2026-08-28'), isHoliday: true });
  let lv = await leave(E); await run(lc.decide, { decision: 'approved' }, lv._id, H);
  assert.strictEqual((await Leave.findById(lv._id)).days, 2);
  assert.strictEqual(await used(E), 2);
  assert.deepStrictEqual(daysWithRows(E), ['2026-08-27', '2026-08-29']);
  ok('1  leave over an EVENT holiday: 2 days charged and no leave row on the holiday (was a full_paid row)');

  /* 2: yearly holiday Event (stored in an earlier year) */
  _stub.reset(); H = await hr(); E = await emp();
  await Event.create({ type: 'festival', title: 'Yearly', startDate: D('2020-08-28'), endDate: D('2020-08-28'), isHoliday: true, repeatYearly: true });
  lv = await leave(E); await run(lc.decide, { decision: 'approved' }, lv._id, H);
  assert.deepStrictEqual([await used(E), daysWithRows(E)], [2, ['2026-08-27', '2026-08-29']]);
  ok('2  leave over a YEARLY holiday Event: same result');

  /* 3: Holiday-list holiday still works */
  _stub.reset(); H = await hr(); E = await emp();
  await Holiday.create({ name: 'List holiday', date: D('2026-08-28') });
  lv = await leave(E); await run(lc.decide, { decision: 'approved' }, lv._id, H);
  assert.deepStrictEqual([await used(E), daysWithRows(E)], [2, ['2026-08-27', '2026-08-29']]);
  ok('3  leave over a Holiday-list holiday: unchanged behaviour');

  /* 4: cleanup of rows written by the old code */
  _stub.reset(); H = await hr(); E = await emp();
  await Event.create({ type: 'festival', title: 'Festival', startDate: D('2026-08-28'), endDate: D('2026-08-28'), isHoliday: true });
  const old = await Leave.create({ _id: oid(), employee: E._id, leaveType: 'paid', dayType: 'full', fromDate: D('2026-08-27'), toDate: D('2026-08-29'),
    days: 2, status: 'approved', paid: true, decidedAt: new Date() });
  for (const d of ['2026-08-27', '2026-08-28', '2026-08-29']) {
    await Attendance.create({ employee: E._id, date: D(d), status: 'full_paid', source: 'leave', leaveId: old._id, leaveDelta: 1 });
  }
  await Attendance.create({ employee: E._id, date: D('2026-08-30'), status: 'full_paid', source: 'leave', leaveId: old._id, leaveDelta: 1 }); // a Sunday
  await User.updateOne({ _id: E._id }, { $set: { 'leaveBalance.used': 2 } });
  const preview = await la.releaseLeaveRowsOnNonWorkingDays();
  assert.deepStrictEqual(preview.map((f) => [f.date, f.reason]), [['2026-08-28', 'holiday'], ['2026-08-30', 'weekly_off']]);
  assert.strictEqual(daysWithRows(E).length, 4, 'preview writes nothing');
  await la.releaseLeaveRowsOnNonWorkingDays({ apply: true });
  assert.deepStrictEqual([daysWithRows(E), await used(E)], [['2026-08-27', '2026-08-29'], 2]);
  assert.strictEqual((await la.releaseLeaveRowsOnNonWorkingDays()).length, 0);
  ok('4  cleanup finds the holiday + Sunday rows, preview writes nothing, apply removes them, balance untouched, re-run finds none');

  /* 5: a released row that had replaced a manual mark gives the mark back */
  _stub.reset(); E = await emp();
  await Event.create({ type: 'festival', title: 'Festival', startDate: D('2026-08-28'), endDate: D('2026-08-28'), isHoliday: true });
  await Attendance.create({ employee: E._id, date: D('2026-08-28'), status: 'full_paid', source: 'leave', leaveId: oid(), leaveDelta: 1,
    supersededManual: { status: 'present', note: 'came in', leaveDelta: 0 } });
  await la.releaseLeaveRowsOnNonWorkingDays({ apply: true });
  const back = _stub.rows(Attendance).find((r) => String(r.employee) === String(E._id));
  assert.deepStrictEqual([back.status, back.source], ['present', 'manual']);
  ok('5  a leave row that had replaced a manual mark restores that mark instead of deleting it');

  /* 6: display guard -- a leftover leave row never hides a holiday or weekly off */
  _stub.reset(); E = await emp();
  await Event.create({ type: 'festival', title: 'Festival', startDate: D('2026-08-28'), endDate: D('2026-08-28'), isHoliday: true });
  for (const d of ['2026-08-27', '2026-08-28', '2026-08-30']) {
    await Attendance.create({ employee: E._id, date: D(d), status: 'full_paid', source: 'leave', leaveId: oid(), leaveDelta: 1 });
  }
  const { deriveAttendance } = require('../../dailyEngine');
  let att = await deriveAttendance(await User.findById(E._id), D('2026-08-27'), D('2026-08-31'));
  const st = (a, day) => a.perDay.find((p) => new Date(p.date).toISOString().slice(0, 10) === day)?.status;
  assert.deepStrictEqual([st(att, '2026-08-27'), st(att, '2026-08-28'), st(att, '2026-08-30')], ['full_paid', 'holiday', 'weekly_off']);
  ok('6  a leftover leave row on a holiday / Sunday is shown as Holiday / Weekly Off; a working day keeps its leave');

  /* 7: HR's own mark on a holiday still shows (deliberate, e.g. worked the holiday) */
  await Attendance.deleteMany({ employee: E._id, date: D('2026-08-28') });
  await Attendance.create({ employee: E._id, date: D('2026-08-28'), status: 'present', source: 'manual', leaveDelta: 0 });
  att = await deriveAttendance(await User.findById(E._id), D('2026-08-27'), D('2026-08-31'));
  assert.strictEqual(st(att, '2026-08-28'), 'present');
  ok('7  a manual HR mark on a holiday still wins (unchanged)');

  /* 8: bulk attendance marking treats a holiday Event as a holiday */
  H = await hr();
  const ac = require('../../../controllers/attendanceController');
  const res = await run(ac.bulkRangePreview, { employeeIds: [String(E._id)], fromDate: '2026-08-27', toDate: '2026-08-29', status: 'full_paid' }, E._id, H);
  const reasonOn = (day) => res.body.rows.find((r) => String(r.date).slice(0, 10) === day || new Date(r.date).toISOString().slice(0, 10) === day)?.reason;
  assert.strictEqual(reasonOn('2026-08-28'), 'Holiday');
  ok('8  bulk marking flags the holiday Event as a Holiday conflict (it used to only know the Holiday list)');

  console.log(`\n  ${n} leave-holiday attendance checks passed`);
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
