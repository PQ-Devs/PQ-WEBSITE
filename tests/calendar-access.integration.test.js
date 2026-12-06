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
  try { data = await response.json(); } catch { /* HTTP status assertions report a useful failure. */ }
  return { response, data, cookie:response.headers.get('set-cookie')?.split(';',1)[0] || '' };
}

async function waitForServer(base, child) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('The isolated test server exited before becoming ready.');
    try { const result = await request(base, '/api/setup-status'); if (result.response.ok) return; } catch { /* The server is still starting. */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('The isolated test server did not become ready in time.');
}

function sastDateAfter(days) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone:'Africa/Johannesburg', year:'numeric', month:'2-digit', day:'2-digit' }).formatToParts(new Date());
  const values = Object.fromEntries(parts.filter(p => p.type !== 'literal').map(p => [p.type,p.value]));
  const date = new Date(`${values.year}-${values.month}-${values.day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate()+days);
  return date.toISOString().slice(0,10);
}

test('calendar routes enforce approval, grade, subject, ownership and dry-run email rules', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-calendar-access-'));
  const dbPath = path.join(directory, 'isolated.sqlite');
  const port = await unusedPort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--no-warnings','server.js'], {
    cwd:root,
    env:{ ...process.env, PQ_DATABASE_DRIVER:'sqlite', PQ_DATABASE_PATH:dbPath, PQ_PORT:String(port), PQ_HOST:'127.0.0.1', PQ_EMAIL_PROVIDER:'disabled', PQ_CALENDAR_REMINDER_SCHEDULER:'0', PQ_OPPORTUNITY_SCHEDULER:'0', FIRECRAWL_API_KEY:'' },
    stdio:['ignore','ignore','ignore']
  });

  try {
    await waitForServer(base, child);
    const calendarScript = await fetch(`${base}/calendar.js?v=calendar-test`);
    assert.equal(calendarScript.status,200,'calendar client script must be on the public asset allowlist');
    assert.match(await calendarScript.text(),/function loadAdminCalendar\(/);
    const calendarStyle = await fetch(`${base}/calendar.css?v=calendar-test`);
    assert.equal(calendarStyle.status,200,'calendar styles must be on the public asset allowlist');
    const admin = await request(base, '/api/initial-admin', { method:'POST', body:{ name:'Sample Tutor', email:'tutor@example.test', password } });
    assert.equal(admin.response.status, 201, JSON.stringify(admin.data));
    const adminCookie = admin.cookie;

    const learners = [
      { key:'pending', name:'Pending Learner', email:'pending@example.test', grade:10, subjects:['Mathematics'], approved:false, consent:true },
      { key:'math', name:'Math Learner', email:'math10@example.test', grade:10, subjects:['Mathematics'], approved:true, consent:true },
      { key:'physics', name:'Physics Learner', email:'physics10@example.test', grade:10, subjects:['Physical Sciences'], approved:true, consent:false },
      { key:'grade8', name:'Grade Eight Learner', email:'grade8@example.test', grade:8, subjects:['Mathematics'], approved:true, consent:false },
      { key:'no-subjects', name:'No Subjects Learner', email:'nosubjects@example.test', grade:10, subjects:['Mathematics'], approved:true, consent:false }
    ];
    for (const learner of learners) {
      const registered = await request(base, '/api/register', { method:'POST', body:{
        name:learner.name,email:learner.email,password,grade:learner.grade,subjects:learner.subjects,
        enrollmentType:'Part-time',guardianName:'Sample Guardian',guardianRelationship:'Parent',guardianPhone:'0712345678',
        guardianEmail:`guardian-${learner.key}@example.test`,guardianEmailConsent:learner.consent
      } });
      assert.equal(registered.response.status, 201, `registration failed for ${learner.key}`);
    }

    const approvals = await request(base, '/api/admin/learners', { cookie:adminCookie });
    assert.equal(approvals.response.status, 200);
    for (const learner of learners.filter(item => item.approved)) {
      const record = approvals.data.learners.find(item => item.email === learner.email);
      assert.ok(record, `missing test learner ${learner.key}`);
      const result = await request(base, `/api/admin/learners/${record.id}`, { method:'PATCH', cookie:adminCookie, body:{ action:'approve', grade:learner.grade, accessEndDate:'2099-12-31' } });
      assert.equal(result.response.status, 200, `approval failed for ${learner.key}`);
      learner.id = record.id;
    }
    const noSubjectDb = new DatabaseSync(dbPath);
    noSubjectDb.prepare("UPDATE users SET requested_subjects='[]' WHERE id=?").run(learners.find(item => item.key === 'no-subjects').id);
    noSubjectDb.close();

    assert.equal((await request(base, '/api/admin/calendar')).response.status, 401, 'logged-out visitor must not read staff calendar');
    assert.equal((await request(base, '/api/learner/calendar')).response.status, 401, 'logged-out visitor must not read learner calendar API');
    const publicCalendar = await request(base, '/api/public/calendar');
    assert.notEqual(publicCalendar.response.status, 200, 'there must be no public shared-event API');

    const eventDate = sastDateAfter(2);
    const event = (title, audience, grades=[], subjects=[], overrides={}) => ({
      title,description:'Sample calendar entry',category:'Test',audience,grades,subjects,date:eventDate,startTime:'15:00',endTime:'16:00',
      emailReminder:'none',emailLearners:false,emailGuardians:false,...overrides
    });
    const createShared = async payload => {
      const result = await request(base, '/api/admin/calendar/events', { method:'POST',cookie:adminCookie,body:payload });
      assert.equal(result.response.status,201,`could not create ${payload.title}: ${JSON.stringify(result.data)}`);
      return result.data.event;
    };
    const shared = [
      await createShared(event('All grade review','all')),
      await createShared(event('Grade 10 Mathematics test','grades',[10],['Mathematics'])),
      await createShared(event('Grade 10 Physics review','grades',[10],['Physical Sciences'])),
      await createShared(event('Grade 8 study session','grades',[8]))
    ];
    const mathOnly = event('Private to matching learners','grades',[10],['Mathematics'],{emailReminder:'1_day',emailLearners:true,emailGuardians:true});
    const preview = await request(base,'/api/admin/calendar/preview',{method:'POST',cookie:adminCookie,body:mathOnly});
    assert.equal(preview.response.status,200);
    assert.deepEqual(preview.data.learners.map(item=>item.name),['Math Learner']);
    assert.equal(preview.data.guardianEmailCount,1);
    assert.ok(!JSON.stringify(preview.data).includes('guardian-math@example.test'));
    assert.ok(!JSON.stringify(preview.data).includes('math10@example.test'));

    const calendarEvent = await createShared(mathOnly);
    const privatePlanResponse = await request(base,'/api/learner/calendar/events',{method:'POST',cookie:'',body:event('Unauthorized private plan','private')});
    assert.notEqual(privatePlanResponse.response.status,201);

    const login = async learner => {
      const result = await request(base,'/api/login',{method:'POST',body:{email:learner.email,password}});
      assert.equal(result.response.status,200,`login failed for ${learner.key}`);
      return result.cookie;
    };
    const pending = learners.find(item=>item.key==='pending');
    const pendingCookie = await login(pending);
    assert.equal((await request(base,`/api/learner/calendar?from=${eventDate}&to=${sastDateAfter(3)}`,{cookie:pendingCookie})).response.status,403);

    const getCalendar = async key => {
      const learner=learners.find(item=>item.key===key),cookie=await login(learner);
      const result=await request(base,`/api/learner/calendar?from=${eventDate}&to=${sastDateAfter(3)}`,{cookie});
      assert.equal(result.response.status,200,`learner calendar unavailable for ${key}`);
      return {learner,cookie,events:result.data.events};
    };
    const mathLearner=await getCalendar('math');
    const mathTitles=mathLearner.events.map(item=>item.title);
    assert.ok(mathTitles.includes('All grade review'));
    assert.ok(mathTitles.includes('Grade 10 Mathematics test'));
    assert.ok(mathTitles.includes('Private to matching learners'));
    assert.ok(!mathTitles.includes('Grade 10 Physics review'));
    assert.ok(!mathTitles.includes('Grade 8 study session'));
    const personal=await request(base,'/api/learner/calendar/events',{method:'POST',cookie:mathLearner.cookie,body:{...event('My private study plan','private'),date:eventDate,startTime:'18:00',endTime:''}});
    assert.equal(personal.response.status,201,JSON.stringify(personal.data));
    const personalId=personal.data.event.id;
    const other=await getCalendar('physics');
    assert.ok(other.events.some(item=>item.title==='Grade 10 Physics review'));
    assert.ok(!other.events.some(item=>item.title==='Grade 10 Mathematics test'));
    assert.ok(!other.events.some(item=>item.title==='Private to matching learners'));
    assert.ok(!other.events.some(item=>item.title==='My private study plan'));
    const crossEdit=await request(base,`/api/learner/calendar/events/${personalId}`,{method:'PATCH',cookie:other.cookie,body:{...event('Take over','private')}});
    assert.equal(crossEdit.response.status,404,'a learner cannot edit someone else’s private plan');
    assert.equal((await request(base,'/api/admin/calendar',{cookie:mathLearner.cookie})).response.status,403,'learner cannot read staff calendar');
    const grade8=await getCalendar('grade8');
    assert.ok(grade8.events.some(item=>item.title==='Grade 8 study session'));
    assert.ok(!grade8.events.some(item=>item.title==='Grade 10 Mathematics test'));
    const noSubjects=await getCalendar('no-subjects');
    assert.ok(!noSubjects.events.some(item=>item.title==='Grade 10 Mathematics test'));
    assert.ok(!noSubjects.events.some(item=>item.title==='Private to matching learners'));

    const staffCalendar=await request(base,`/api/admin/calendar?from=${eventDate}&to=${sastDateAfter(3)}`,{cookie:adminCookie});
    assert.equal(staffCalendar.response.status,200);
    assert.equal(staffCalendar.data.events.length,shared.length+1);
    assert.ok(!staffCalendar.data.events.some(item=>item.title==='My private study plan'));
    const dryRun=await request(base,'/api/admin/calendar/reminder-preview',{method:'POST',cookie:adminCookie,body:{eventId:calendarEvent.id}});
    assert.equal(dryRun.response.status,200);
    assert.equal(dryRun.data.dryRun,true);
    assert.equal(dryRun.data.externalEmailsSent,false);
    assert.equal(dryRun.data.events.length,1);
    assert.deepEqual(dryRun.data.events[0].recipients.map(item=>item.type).sort(),['guardian','learner']);
    assert.ok(!JSON.stringify(dryRun.data).includes('guardian-math@example.test'));
    assert.ok(!JSON.stringify(dryRun.data).includes('math10@example.test'));
    const db = new DatabaseSync(dbPath);
    const deliveryRows = db.prepare('SELECT COUNT(*) AS count FROM calendar_reminder_deliveries').get().count;
    db.close();
    assert.equal(deliveryRows,0,'dry run must not write reminder delivery state');
  } finally {
    child.kill();
    await new Promise(resolve=>setTimeout(resolve,150));
    fs.rmSync(directory,{recursive:true,force:true});
  }
});
