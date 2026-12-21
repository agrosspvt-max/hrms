/**
 * clearPenaltiesOnApprovedLeave.js -- cancel automatic penalties still open on
 * days that a full-day approved leave covers (leaves decided after the day,
 * before services/leavePenalties existed).
 *
 *   node scripts/clearPenaltiesOnApprovedLeave.js           # preview, no writes
 *   node scripts/clearPenaltiesOnApprovedLeave.js --apply   # write
 */
require('dotenv').config();
const mongoose = require('mongoose');
const Leave = require('../models/Leave');
const Penalty = require('../models/Penalty');
const User = require('../models/User');
const { syncPenaltiesForLeaveDay } = require('../services/leavePenalties');
const { formatYMD } = require('../utils/dateHelpers');

const APPLY = process.argv.includes('--apply');

(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  console.log(APPLY ? 'APPLYING\n' : 'PREVIEW (no writes)\n');
  const leaves = await Leave.find({ status: 'approved', dayType: { $ne: 'half' } }).lean();
  const open = await Penalty.find({ source: 'automatic', status: { $in: ['active', 'pending', 'scheduled'] } })
    .select('employee targetDate').lean();
  const days = new Map();
  for (const p of open) {
    if (!p.targetDate) continue;
    const lv = leaves.find((l) => String(l.employee) === String(p.employee) && l.fromDate <= p.targetDate && l.toDate >= p.targetDate);
    if (lv) days.set(`${p.employee}|${formatYMD(p.targetDate)}`, { lv, day: p.targetDate });
  }
  let total = 0;
  for (const { lv, day } of days.values()) {
    const r = await syncPenaltiesForLeaveDay({ employeeId: lv.employee, day, leave: lv, dryRun: !APPLY });
    if (!r.cleared.length) continue;
    const u = await User.findById(lv.employee).select('employeeId').lean();
    console.log(`${u?.employeeId || '(deleted)'}  ${formatYMD(day)}  ${lv.paid ? 'paid' : 'unpaid'} leave  -> ${r.cleared.map((p) => p.category).join(', ')}`);
    total += r.cleared.length;
  }
  console.log(`\n${total} penalt${total === 1 ? 'y' : 'ies'} ${APPLY ? 'cancelled' : 'to cancel'}.`);
  await mongoose.disconnect();
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
