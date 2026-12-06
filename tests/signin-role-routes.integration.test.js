'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const password = 'LocalSamplePass123!';

async function unusedPort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => listener.listen(0, '127.0.0.1', error => error ? reject(error) : resolve()));
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function request(base, endpoint, { method='GET', body, cookie }={}) {
  const response = await fetch(`${base}${endpoint}`, {
    method,
    headers: { ...(method !== 'GET' ? { origin:new URL(base).origin } : {}), ...(body ? { 'content-type':'application/json' } : {}), ...(cookie ? { cookie } : {}) },
    ...(body ? { body:JSON.stringify(body) } : {})
  });
  let data = {};
  try { data = await response.json(); } catch { /* Status assertions provide the useful failure. */ }
  return { response, data, cookie:response.headers.get('set-cookie')?.split(';',1)[0] || '' };
}

async function waitForServer(base, child) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('The isolated test server exited before becoming ready.');
    try { const result = await request(base, '/api/setup-status'); if (result.response.ok) return; } catch { /* Wait for server startup. */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('The isolated test server did not become ready in time.');
}

test('learner and tutor/admin sign-in routes enforce account roles', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-signin-roles-'));
  const dbPath = path.join(directory, 'isolated.sqlite');
  const port = await unusedPort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--no-warnings','server.js'], {
    cwd:root,
    env:{ ...process.env, PQ_DATABASE_DRIVER:'sqlite', PQ_DATABASE_PATH:dbPath, PQ_PORT:String(port), PQ_HOST:'127.0.0.1', PQ_EMAIL_PROVIDER:'disabled', PQ_OPPORTUNITY_SCHEDULER:'0', FIRECRAWL_API_KEY:'' },
    stdio:['ignore','ignore','ignore']
  });

  try {
    await waitForServer(base, child);
    const staffSetup = await request(base, '/api/initial-admin', { method:'POST', body:{ name:'Sample Tutor', email:'tutor@example.test', password } });
    assert.equal(staffSetup.response.status, 201, JSON.stringify(staffSetup.data));
    const staffCookie = staffSetup.cookie;

    const staffOnLearnerRoute = await request(base, '/api/login/learner', { method:'POST', body:{ email:'tutor@example.test', password } });
    assert.equal(staffOnLearnerRoute.response.status, 403);
    assert.equal(staffOnLearnerRoute.data.error, 'wrong_signin_route');
    assert.equal(staffOnLearnerRoute.cookie, '');
    assert.match(staffOnLearnerRoute.data.message, /learner sign-in page/i);

    const registered = await request(base, '/api/register', { method:'POST', body:{
      name:'Approved Sample',email:'learner@example.test',password,grade:10,subjects:['Mathematics'],enrollmentType:'Part-time',
      guardianName:'Sample Guardian',guardianRelationship:'Parent',guardianPhone:'0712345678',guardianEmail:''
    } });
    assert.equal(registered.response.status, 201, JSON.stringify(registered.data));

    const learners = await request(base, '/api/admin/learners', { cookie:staffCookie });
    assert.equal(learners.response.status, 200);
    const learner = learners.data.learners.find(row => row.email === 'learner@example.test');
    assert.ok(learner);
    const approved = await request(base, `/api/admin/learners/${learner.id}`, { method:'PATCH', cookie:staffCookie, body:{ action:'approve', grade:10, accessEndDate:'2099-12-31' } });
    assert.equal(approved.response.status, 200, JSON.stringify(approved.data));

    const learnerOnStaffRoute = await request(base, '/api/login/staff', { method:'POST', body:{ email:'learner@example.test', password } });
    assert.equal(learnerOnStaffRoute.response.status, 403);
    assert.equal(learnerOnStaffRoute.data.error, 'wrong_signin_route');
    assert.equal(learnerOnStaffRoute.cookie, '');
    assert.match(learnerOnStaffRoute.data.message, /Tutor\/Admin sign-in page/i);

    const learnerLogin = await request(base, '/api/login/learner', { method:'POST', body:{ email:'learner@example.test', password } });
    assert.equal(learnerLogin.response.status, 200, JSON.stringify(learnerLogin.data));
    assert.equal(learnerLogin.data.user.role, 'learner');
    assert.equal(learnerLogin.data.user.status, 'approved');
    const learnerData = await request(base, '/api/learner/data', { cookie:learnerLogin.cookie });
    assert.equal(learnerData.response.status, 200);
    const learnerOnAdminApi = await request(base, '/api/admin/learners', { cookie:learnerLogin.cookie });
    assert.equal(learnerOnAdminApi.response.status, 403);

    const pendingRegistration = await request(base, '/api/register', { method:'POST', body:{
      name:'Pending Sample',email:'pending@example.test',password,grade:10,subjects:['Mathematics'],enrollmentType:'Part-time',
      guardianName:'Sample Guardian',guardianRelationship:'Parent',guardianPhone:'0712345678',guardianEmail:''
    } });
    assert.equal(pendingRegistration.response.status, 201);
    const pendingLogin = await request(base, '/api/login/learner', { method:'POST', body:{ email:'pending@example.test', password } });
    assert.equal(pendingLogin.response.status, 200);
    assert.equal(pendingLogin.data.user.status, 'pending');
    const pendingLearnerData = await request(base, '/api/learner/data', { cookie:pendingLogin.cookie });
    assert.equal(pendingLearnerData.response.status, 403);

    const staffLogin = await request(base, '/api/login/staff', { method:'POST', body:{ email:'tutor@example.test', password } });
    assert.equal(staffLogin.response.status, 200, JSON.stringify(staffLogin.data));
    assert.equal(staffLogin.data.user.role, 'admin');
    const adminLearners = await request(base, '/api/admin/learners', { cookie:staffLogin.cookie });
    assert.equal(adminLearners.response.status, 200);
    const staffOnLearnerApi = await request(base, '/api/learner/data', { cookie:staffLogin.cookie });
    assert.equal(staffOnLearnerApi.response.status, 403);

    const index = await fetch(`${base}/`);
    const html = await index.text();
    assert.equal(index.status, 200);
    assert.match(html, /data-page="learner-signin"/);
    assert.match(html, /data-page="staff-signin"/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise(resolve => child.once('close', resolve));
      child.kill('SIGTERM');
      await closed;
    }
    fs.rmSync(directory, { recursive:true, force:true });
  }
});
