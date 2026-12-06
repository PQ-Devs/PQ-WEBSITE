'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');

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
  try { data = await response.json(); } catch { /* Assertions report the HTTP status. */ }
  return { response, data, cookie:response.headers.get('set-cookie')?.split(';',1)[0] || '' };
}

async function waitForServer(base, child) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('The isolated test server exited before becoming ready.');
    try {
      const result = await request(base, '/api/setup-status');
      if (result.response.ok) return;
    } catch { /* The server is still starting. */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('The isolated test server did not become ready in time.');
}

test('updates migration preserves audience and routes only matching updates', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-updates-audience-'));
  const dbPath = path.join(directory, 'isolated.sqlite');
  const port = await unusedPort();
  const base = `http://127.0.0.1:${port}`;
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`CREATE TABLE notices (
    id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL,
    grade INTEGER, created_at TEXT NOT NULL,
    audience TEXT NOT NULL DEFAULT 'learners_parents',
    status TEXT NOT NULL DEFAULT 'published', is_sample INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT
  )`);
  const addLegacy = legacy.prepare('INSERT INTO notices(id,title,body,grade,created_at,audience,status,is_sample,updated_at) VALUES(?,?,?,?,?,?,?,?,?)');
  const stamp = '2026-01-10T10:00:00.000Z';
  addLegacy.run(1,'Legacy general','Public legacy notice.',null,stamp,'learners_parents','published',1,stamp);
  addLegacy.run(2,'Legacy Grade 10','Private Grade 10 legacy notice.',10,stamp,'learners_parents','published',1,stamp);
  addLegacy.run(3,'Unclear legacy','Must remain private for review.',null,stamp,'unknown_audience','published',0,stamp);
  legacy.close();

  const child = spawn(process.execPath, ['--no-warnings','server.js'], {
    cwd:root,
    env:{ ...process.env, PQ_DATABASE_DRIVER:'sqlite', PQ_DATABASE_PATH:dbPath, PQ_PORT:String(port), PQ_HOST:'127.0.0.1', PQ_EMAIL_PROVIDER:'disabled', PQ_OPPORTUNITY_SCHEDULER:'0', FIRECRAWL_API_KEY:'' },
    stdio:['ignore','ignore','ignore']
  });

  try {
    await waitForServer(base, child);
    const publicBefore = await request(base, '/api/public/updates');
    assert.deepEqual(publicBefore.data.updates.map(update => update.title), ['Legacy general']);

    const initialAdmin = await request(base, '/api/initial-admin', { method:'POST', body:{ name:'Test Tutor', email:'tutor@example.test', password:'LocalSamplePass123!' } });
    assert.equal(initialAdmin.response.status, 201, JSON.stringify(initialAdmin.data));
    const adminCookie = initialAdmin.cookie;
    assert.ok(adminCookie.startsWith('pq_session='));

    const learners = [
      { key:'pending', name:'Pending Sample', email:'pending@example.test', grade:10, subjects:['Mathematics'], approve:false },
      { key:'math', name:'Math Sample', email:'math10@example.test', grade:10, subjects:['Mathematics'], approve:true },
      { key:'physics', name:'Science Sample', email:'physics10@example.test', grade:10, subjects:['Physical Sciences'], approve:true },
      { key:'grade8', name:'Grade Eight Sample', email:'grade8@example.test', grade:8, subjects:['Mathematics'], approve:true },
      { key:'no-subjects', name:'No Subjects Sample', email:'nosubjects@example.test', grade:10, subjects:['Mathematics'], approve:true }
    ];
    for (const learner of learners) {
      const registered = await request(base, '/api/register', { method:'POST', body:{
        name:learner.name,email:learner.email,password:'LocalSamplePass123!',grade:learner.grade,
        subjects:learner.subjects,enrollmentType:'Part-time',guardianName:'Sample Guardian',
        guardianRelationship:'Parent',guardianPhone:'0712345678',guardianEmail:''
      } });
      assert.equal(registered.response.status, 201, `registration failed for ${learner.key}`);
    }
    const listed = await request(base, '/api/admin/learners', { cookie:adminCookie });
    assert.equal(listed.response.status, 200);
    for (const learner of learners.filter(item=>item.approve)) {
      const record = listed.data.learners.find(item=>item.email===learner.email);
      assert.ok(record, `missing test learner ${learner.key}`);
      const approved = await request(base, `/api/admin/learners/${record.id}`, { method:'PATCH', cookie:adminCookie, body:{ action:'approve', grade:learner.grade, accessEndDate:'2099-12-31' } });
      assert.equal(approved.response.status, 200, `approval failed for ${learner.key}`);
      learner.id = record.id;
    }
    const noSubjectDb = new DatabaseSync(dbPath);
    noSubjectDb.prepare("UPDATE users SET requested_subjects='[]' WHERE id=?").run(learners.find(item=>item.key==='no-subjects').id);
    noSubjectDb.close();

    const adminCreate = async update => {
      const result = await request(base, '/api/admin/updates', { method:'POST', cookie:adminCookie, body:{ status:'published', isSample:true, ...update } });
      assert.equal(result.response.status, 201, `could not create ${update.title}`);
      return result.data.update;
    };
    await adminCreate({ title:'General sample update', body:'For everyone.', updateType:'general', grades:[], subjects:[] });
    await adminCreate({ title:'Grade 10 Mathematics update', body:'For Grade 10 Mathematics learners.', updateType:'grade', grades:[10], subjects:['Mathematics'] });
    await adminCreate({ title:'Grade 10 Physical Sciences update', body:'For Grade 10 Physical Sciences learners.', updateType:'grade', grades:[10], subjects:['Physical Sciences'] });
    await adminCreate({ title:'Grade 8 all-subject update', body:'For all learners in Grade 8.', updateType:'grade', grades:[8], subjects:[] });
    const draft = await request(base, '/api/admin/updates', { method:'POST', cookie:adminCookie, body:{ title:'Draft must stay private', body:'Not published.', updateType:'grade', grades:[10], subjects:['Mathematics'], status:'draft' } });
    assert.equal(draft.response.status, 201);

    const publicFeed = await request(base, '/api/public/updates');
    const publicTitles = publicFeed.data.updates.map(update=>update.title);
    assert.ok(publicTitles.includes('Legacy general'));
    assert.ok(publicTitles.includes('General sample update'));
    for (const privateTitle of ['Legacy Grade 10','Unclear legacy','Grade 10 Mathematics update','Grade 10 Physical Sciences update','Grade 8 all-subject update','Draft must stay private']) {
      assert.ok(!publicTitles.includes(privateTitle), `public feed exposed ${privateTitle}`);
    }

    const adminUpdates = await request(base, '/api/admin/updates', { cookie:adminCookie });
    assert.equal(adminUpdates.response.status, 200);
    const uncertain = adminUpdates.data.updates.find(update=>update.title==='Unclear legacy');
    assert.equal(uncertain.status,'draft');
    assert.equal(uncertain.reviewRequired,true);

    const login = async learner => {
      const result = await request(base, '/api/login', { method:'POST', body:{ email:learner.email, password:'LocalSamplePass123!' } });
      assert.equal(result.response.status,200,`login failed for ${learner.key}`);
      return result.cookie;
    };
    const pendingCookie = await login(learners.find(item=>item.key==='pending'));
    const pendingData = await request(base, '/api/learner/data', { cookie:pendingCookie });
    assert.equal(pendingData.response.status,403);

    const verifyLearner = async key => {
      const learner = learners.find(item=>item.key===key), cookie=await login(learner);
      const result=await request(base,'/api/learner/data',{cookie});
      assert.equal(result.response.status,200,`learner data unavailable for ${key}`);
      return { learner, cookie, titles:result.data.notices.map(update=>update.title), updates:result.data.notices };
    };
    const math = await verifyLearner('math');
    assert.ok(math.titles.includes('General sample update'));
    assert.ok(math.titles.includes('Legacy Grade 10'));
    assert.ok(math.titles.includes('Grade 10 Mathematics update'));
    assert.ok(!math.titles.includes('Grade 10 Physical Sciences update'));
    assert.ok(!math.titles.includes('Grade 8 all-subject update'));

    const physics = await verifyLearner('physics');
    assert.ok(physics.titles.includes('Grade 10 Physical Sciences update'));
    assert.ok(!physics.titles.includes('Grade 10 Mathematics update'));

    const grade8 = await verifyLearner('grade8');
    assert.ok(grade8.titles.includes('Grade 8 all-subject update'));
    assert.ok(!grade8.titles.includes('Legacy Grade 10'));
    assert.ok(!grade8.titles.includes('Grade 10 Mathematics update'));

    const noSubjects = await verifyLearner('no-subjects');
    assert.ok(noSubjects.titles.includes('Legacy Grade 10'));
    assert.ok(!noSubjects.titles.includes('Grade 10 Mathematics update'));
    assert.ok(!noSubjects.titles.includes('Grade 10 Physical Sciences update'));
    assert.ok(!noSubjects.titles.includes('Unclear legacy'));
    assert.ok(!noSubjects.titles.includes('Draft must stay private'));

    const learnerAdmin = await request(base, '/api/admin/updates', { cookie:math.cookie });
    assert.equal(learnerAdmin.response.status,403);
  } finally {
    child.kill();
    await new Promise(resolve=>setTimeout(resolve,150));
    fs.rmSync(directory,{recursive:true,force:true});
  }
});
