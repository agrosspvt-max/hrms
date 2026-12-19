/**
 * callPendingFigures.test.js -- pending calls are never summed across days.
 *
 * Regression for: Kalash Mahale (AMI0052) showed 18 Total Pending Calls while
 * having none.  9 calls were left on 3 Dec, still open on 4 Dec, cleared 5 Dec;
 * summing each day's running backlog gave 9 + 9 + 0 = 18.
 *
 *   cd backend && node controllers/__tests__/callPendingFigures.test.js
 */
process.env.NODE_ENV = 'test';
const assert = require('assert');
const { _callPendingFigures: figures } = require('../analyticsController');

const sub = (employee, date, v) => ({
  employee, date: new Date(`${date}T00:00:00Z`),
  customResponses: Object.entries(v).map(([key, value]) => ({ key, value })),
});
const kalash = [
  sub('K', '2026-12-03', { yesterdayPending: 0, assignedCalls: 40, todayCallsCompleted: 31, todaysPending: 9, totalPending: 9 }),
  sub('K', '2026-12-04', { yesterdayPending: 9, assignedCalls: 0, todayCallsCompleted: 0, todaysPending: 0, totalPending: 9 }),
  sub('K', '2026-12-05', { yesterdayPending: 9, assignedCalls: 0, todayCallsCompleted: 0, todaysPending: 0, totalPending: 0 }),
];

let f = figures(kalash);
assert.strictEqual(f.pendingNow, 0, 'all cleared by 5 Dec');
assert.strictEqual(f.pendingInPeriod, 9, 'the 9 calls counted once');
console.log('  ok  1: AMI0052 3-5 Dec -> pending now 0, left pending 9 (was 18)');

f = figures(kalash.slice(0, 2));
assert.deepStrictEqual([f.pendingNow, f.pendingInPeriod], [9, 9]);
console.log('  ok  2: range ending 4 Dec -> pending now 9, not 18');

f = figures([...kalash, sub('B', '2026-12-04', { assignedCalls: 10, todayCallsCompleted: 6, todaysPending: 4, totalPending: 4 })]);
assert.deepStrictEqual([f.pendingNow, f.pendingInPeriod], [4, 13]);
console.log('  ok  3: two employees -> each latest backlog added once');

f = figures([sub('C', '2026-12-04', { assignedCalls: 10, todayCallsCompleted: 7, totalPending: 3 })]);
assert.strictEqual(f.pendingInPeriod, 3, 'older reports without todaysPending fall back to assigned - completed');
console.log('  ok  4: report without todaysPending -> assigned minus completed');

f = figures([sub('K', '2026-12-05', { totalPending: 0 }), sub('K', '2026-12-03', { todaysPending: 9, totalPending: 9 })]);
assert.strictEqual(f.pendingNow, 0, 'latest by date, whatever the order');
console.log('  ok  5: unordered input -> backlog taken from the latest date');
console.log('\n5 passed');
