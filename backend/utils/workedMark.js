// An approved full-day leave stops counting for a day once HR marks that day
// as worked: the employee owes that day's forms again.
const Attendance = require('../models/Attendance');
const { startOfDay } = require('./dateHelpers');

const WORKED_MARKS = ['present', 'half_paid', 'half_unpaid'];

const isWorkedMark = (record) =>
  !!record && record.source === 'manual' && WORKED_MARKS.includes(record.status);

const markedAsWorked = async (employeeId, day) =>
  isWorkedMark(await Attendance.findOne({ employee: employeeId, date: startOfDay(day) }).lean());

module.exports = { WORKED_MARKS, isWorkedMark, markedAsWorked };
