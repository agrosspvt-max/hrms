/**
 * Emergency contacts and Aadhaar: saved from the HR profile, returned there,
 * and never by the directory list or ordinary queries.
 *
 *   cd backend && node controllers/__tests__/employeePrivateFields.test.js
 */
process.env.NODE_ENV = 'test';
const assert = require('assert');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const User = require('../../models/User');
const c = require('../employeeController');

const run = (handler, { params = {}, body = {}, query = {}, user }) => new Promise((resolve, reject) => {
  const res = { statusCode: 200, status(s) { this.statusCode = s; return this; }, json(b) { resolve({ status: this.statusCode, body: JSON.parse(JSON.stringify(b)) }); } };
  handler({ params, body, query, user, headers: {}, get: () => '', ip: '1' }, res, (e) => (e ? reject(e) : resolve({ status: res.statusCode })));
});
const PRIVATE = ['emergencyContact1', 'emergencyContact2', 'aadhaarNumber'];

(async () => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const admin = await User.create({ name: 'Admin', employeeId: 'A1', email: 'a@x.test', password: 'password123', role: 'super_admin' });
  const made = await User.create({ name: 'Emp', employeeId: 'E1', email: 'e@x.test', password: 'password123', role: 'employee' });
  const id = String(made._id);
  const put = (body) => run(c.updateEmployee, { params: { id }, body, user: admin });
  const get = () => run(c.getEmployee, { params: { id }, user: admin });

  await put({ emergencyContact1: 'Contact One', emergencyContact2: 'Contact Two', aadhaarNumber: '1234 5678-9012' });
  let { body } = await get();
  assert.deepStrictEqual(PRIVATE.map((k) => body[k]), ['Contact One', 'Contact Two', '123456789012']);
  console.log('  ok  1: saved and shown on the HR profile, spaces and dashes removed');

  const list = await run(c.listEmployees, { user: admin });
  const plain = JSON.parse(JSON.stringify(await User.findById(id)));
  for (const k of PRIVATE) {
    assert.ok(list.body.every((u) => !(k in u)), `list leaks ${k}`);
    assert.ok(!(k in plain), `plain query leaks ${k}`);
  }
  console.log('  ok  2: not in the directory list or ordinary queries');

  await assert.rejects(put({ aadhaarNumber: '12345' }), /12 digits/);
  assert.strictEqual((await get()).body.aadhaarNumber, '123456789012');
  console.log('  ok  3: a wrong Aadhaar number is refused');

  await put({ name: 'Renamed' });
  const doc = await User.findById(id); doc.phone = '1'; await doc.save();
  assert.strictEqual((await get()).body.aadhaarNumber, '123456789012');
  console.log('  ok  4: other edits keep the values');

  await put({ aadhaarNumber: '' });
  assert.strictEqual((await get()).body.aadhaarNumber, '');
  console.log('  ok  5: the number can be cleared');

  await mongoose.disconnect(); await mongo.stop(); process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
