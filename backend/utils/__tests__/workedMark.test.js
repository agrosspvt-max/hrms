// An approved full-day leave must not block today's form once HR marks the
// employee as worked.  Run: node utils/__tests__/workedMark.test.js
const assert = require('assert');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

(async () => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const User = require('../../models/User');
  const Leave = require('../../models/Leave');
  const Attendance = require('../../models/Attendance');
  const Template = require('../../models/Template');
  const Assignment = require('../../models/Assignment');
  const Submission = require('../../models/Submission');
  const { syncEmployeeDay } = require('../../services/businessStateSync');
  const { ensureDailySubmissions } = require('../../services/dailyEngine');
  const { startOfDay } = require('../dateHelpers');

  const day = startOfDay(new Date('2026-12-30'));
  const id = new mongoose.Types.ObjectId();
  await User.collection.insertOne({ _id: id, name: 'T', status: 'active', weeklyOff: [0] });
  const tpl = new mongoose.Types.ObjectId();
  await Template.collection.insertOne({ _id: tpl, title: 'DR', type: 'task', tasks: [{ _id: new mongoose.Types.ObjectId(), title: 'a', points: 1 }] });
  await Assignment.collection.insertOne({
    template: tpl, targetType: 'employee', targetRef: id, active: true,
    frequency: 'daily', startDate: new Date('2026-06-01'),
  });
  await Leave.collection.insertOne({ employee: id, status: 'approved', dayType: 'full', paid: true, fromDate: day, toDate: day });
  const employee = await User.findById(id);
  const live = () => Submission.countDocuments({ employee: id, date: day, hidden: { $ne: true } });

  await ensureDailySubmissions(employee, day);
  assert.strictEqual(await live(), 0, 'on leave: no form');

  await Attendance.create({ employee: id, date: day, status: 'present', source: 'manual', setBy: id });
  await syncEmployeeDay({ employeeId: id, date: day });
  assert.strictEqual(await live(), 1, 'marked present: form created');

  await Attendance.deleteMany({});
  await syncEmployeeDay({ employeeId: id, date: day });
  assert.strictEqual(await live(), 0, 'mark cleared: untouched form hidden');

  await Attendance.deleteMany({});
  await Attendance.create({ employee: id, date: day, status: 'present', source: 'manual', setBy: id });
  await syncEmployeeDay({ employeeId: id, date: day });
  assert.strictEqual(await live(), 1, 'marked again: same form returns');
  assert.strictEqual(await Submission.countDocuments({ employee: id }), 1, 'no duplicate');

  console.log('PASS workedMark (5 checks)');
  await mongoose.disconnect();
  await mongo.stop();
})().catch((e) => { console.error(e); process.exit(1); });
