/**
 * releaseLeaveRowsOnHolidays.js -- remove "approved leave" attendance rows
 * that sit on a holiday or a weekly off.
 *
 * The leave's day count already skipped those days (no balance was charged),
 * but the attendance sync only checked the Holiday list, not holiday Events,
 * so it still wrote a leave row there and Attendance showed the day as leave
 * instead of the holiday.  Releasing a row restores a manual mark it had
 * replaced, otherwise deletes it so the day shows as the holiday again.
 * Balances are not touched.
 *
 *   node scripts/releaseLeaveRowsOnHolidays.js            # preview (no writes)
 *   node scripts/releaseLeaveRowsOnHolidays.js --apply
 */
require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');
const { releaseLeaveRowsOnNonWorkingDays } = require('../services/leaveAttendance');

const APPLY = process.argv.includes('--apply');

(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  const found = await releaseLeaveRowsOnNonWorkingDays({ apply: APPLY });
  const ids = [...new Set(found.map((f) => f.employee))];
  const users = new Map((await User.find({ _id: { $in: ids } }).select('name employeeId').lean())
    .map((u) => [String(u._id), `${u.employeeId}  ${u.name}`]));
  console.log(`${APPLY ? 'APPLIED' : 'PREVIEW (no writes)'} -- ${found.length} leave row(s) on a holiday / weekly off\n`);
  for (const f of found) {
    console.log(`  ${users.get(f.employee) || f.employee}  ${f.date}  ${f.status}  (${f.reason})${f.result ? `  -> ${f.result}` : ''}`);
  }
  if (!APPLY && found.length) console.log('\nNothing was written. Re-run with --apply to release these rows.');
  await mongoose.disconnect();
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
