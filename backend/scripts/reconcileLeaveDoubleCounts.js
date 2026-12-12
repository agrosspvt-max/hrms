/**
 * reconcileLeaveDoubleCounts.js -- find (and optionally fix) leave days that
 * were charged to `leaveBalance.used` twice, or not at all.
 *
 * Before the fix in utils/leaveAccounting.reconcileManualLeaveDeltas, the
 * balance depended on the order of events:
 *   - HR marked a day Full/Half Paid in attendance, THEN the leave covering
 *     that day was approved            -> the day was charged twice.
 *   - the leave was approved, HR marked the day, THEN the leave was revoked
 *                                       -> the still-marked day was charged 0.
 *   - the leave was approved, THEN HR marked the day Present / Unpaid / Absent
 *                                       -> the leave kept charging a day the
 *                                          employee worked (or was not paid for).
 * This applies the same rule the live code now uses to every manual
 * attendance mark: a mark carries units(status) minus what approved paid
 * leave covers for that day (negative = the day goes back to the balance).
 *
 *   node scripts/reconcileLeaveDoubleCounts.js                  # preview, all employees
 *   node scripts/reconcileLeaveDoubleCounts.js --employee AMI0073
 *   node scripts/reconcileLeaveDoubleCounts.js --apply          # write the corrections
 *
 * Preview is the default and never writes.  --apply writes each correction
 * (attendance mark + balance) and an audit-log entry per employee.
 */
require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');
const Attendance = require('../models/Attendance');
const AuditLog = require('../models/AuditLog');
const { reconcileManualLeaveDeltas, round2 } = require('../utils/leaveAccounting');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const empIdx = args.indexOf('--employee');
const ONLY = empIdx >= 0 ? args[empIdx + 1] : null;
const ymd = (d) => new Date(d).toISOString().slice(0, 10);

(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  const filter = ONLY ? { employeeId: ONLY } : {};
  const users = await User.find(filter).select('name employeeId leaveBalance').sort({ employeeId: 1 });
  console.log(`${APPLY ? 'APPLYING' : 'PREVIEW (no writes)'} -- ${users.length} employee(s)\n`);

  let affected = 0; let totalDown = 0; let totalUp = 0;
  for (const u of users) {
    // Only employees with manual marks can be affected.
    const span = await Attendance.aggregate([
      { $match: { employee: u._id, source: 'manual' } },
      { $group: { _id: null, from: { $min: '$date' }, to: { $max: '$date' } } },
    ]);
    if (!span.length) continue;

    const r = await reconcileManualLeaveDeltas(u._id, span[0].from, span[0].to, { apply: APPLY });
    if (!r.rows.length) continue;
    affected += 1;
    if (r.change < 0) totalDown = round2(totalDown - r.change); else totalUp = round2(totalUp + r.change);

    const before = Number(u.leaveBalance?.used) || 0;
    const allowance = Number(u.leaveBalance?.yearlyAllowance) || 0;
    const after = Math.max(0, round2(before + r.change));
    console.log(`${u.employeeId}  ${u.name}`);
    console.log(`  used ${before} -> ${after}   remaining ${round2(allowance - before)} -> ${round2(allowance - after)}`);
    for (const x of r.rows) {
      const kind = x.to < x.from ? 'refund' : 'charge';
      console.log(`    ${ymd(x.date)} ${x.status.padEnd(11)} ${x.from} -> ${x.to}  (${kind} ${Math.abs(round2(x.to - x.from))})`);
    }
    if (APPLY) {
      await AuditLog.create({
        actor: new mongoose.Types.ObjectId('000000000000000000000000'), actorRole: 'system',
        action: 'leave.balance.reconcile', targetType: 'User', targetId: u._id,
        targetLabel: `${u.name} (${u.employeeId}): used ${before} -> ${after}`,
        meta: { via: 'scripts/reconcileLeaveDoubleCounts', change: r.change, before, after,
          rows: r.rows.map((x) => ({ date: ymd(x.date), status: x.status, from: x.from, to: x.to })) },
      });
    }
  }

  console.log(`\n${affected} employee(s) affected; ${totalDown} day(s) to refund, ${totalUp} day(s) to charge.`);
  if (!APPLY && affected) console.log('Nothing was written. Re-run with --apply to make these corrections.');
  await mongoose.disconnect();
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
