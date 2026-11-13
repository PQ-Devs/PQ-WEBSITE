'use strict';

// PQ Tutor local application server. SQLite is the default; PostgreSQL is opt-in.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const { isIP } = require('node:net');
const { promisify } = require('node:util');
const { DatabaseSync } = require('node:sqlite');
const { PostgresSyncDatabase } = require('./lib/postgres-sync-database');

const scrypt = promisify(crypto.scrypt);
const ROOT = __dirname;
const DATABASE_DRIVER = String(process.env.PQ_DATABASE_DRIVER || 'sqlite').trim().toLowerCase();
if (!['sqlite','postgres'].includes(DATABASE_DRIVER)) throw new Error('PQ_DATABASE_DRIVER must be sqlite or postgres.');
const DB_FILE = path.resolve(process.env.PQ_DATABASE_PATH || path.join(ROOT, 'data', 'pq-tutor.sqlite'));
const PORT = Number(process.env.PQ_PORT || process.env.PORT || 3000);
const HOST = process.env.PQ_HOST || '127.0.0.1';
const SESSION_HOURS = 12;
const MAX_BODY_BYTES = 128 * 1024;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const COOKIE_NAME = 'pq_session';
const COOKIE_SECURE = process.env.PQ_COOKIE_SECURE === '1';
const EMAIL_PROVIDER = process.env.PQ_EMAIL_PROVIDER || 'disabled';
const RESET_PREVIEW_AVAILABLE = EMAIL_PROVIDER === 'preview' && process.env.NODE_ENV !== 'production' && ['127.0.0.1','::1','localhost'].includes(HOST);
const RESEND_API_KEY = process.env.PQ_RESEND_API_KEY || '';
const EMAIL_FROM = process.env.PQ_EMAIL_FROM || '';
const UPLOAD_DIR = path.join(path.dirname(DB_FILE), 'uploads');
const db = DATABASE_DRIVER === 'sqlite' ? (() => {
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  const connection = new DatabaseSync(DB_FILE);
  connection.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  return connection;
})() : new PostgresSyncDatabase(process.env.DATABASE_URL);

if (DATABASE_DRIVER === 'sqlite') db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    display_name TEXT NOT NULL CHECK(length(display_name) BETWEEN 1 AND 80),
    email TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('learner','admin')),
    status TEXT NOT NULL CHECK(status IN ('pending','approved','suspended','ended')),
    grade INTEGER CHECK(grade IS NULL OR grade BETWEEN 8 AND 12),
    access_end_date TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK(role = 'learner' OR (role = 'admin' AND status = 'approved' AND grade IS NULL))
  );
  CREATE INDEX IF NOT EXISTS users_status_role ON users(role,status);
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
  CREATE TABLE IF NOT EXISTS password_reset_codes (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    used_at TEXT
  );
  CREATE TABLE IF NOT EXISTS resources (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    subject TEXT NOT NULL,
    summary TEXT NOT NULL,
    grade INTEGER CHECK(grade IS NULL OR grade BETWEEN 8 AND 12),
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notices (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    grade INTEGER CHECK(grade IS NULL OR grade BETWEEN 8 AND 12),
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS schedules (
    id INTEGER PRIMARY KEY,
    day TEXT NOT NULL,
    time TEXT NOT NULL,
    focus TEXT NOT NULL,
    format TEXT NOT NULL,
    grade_min INTEGER NOT NULL CHECK(grade_min BETWEEN 8 AND 12),
    grade_max INTEGER NOT NULL CHECK(grade_max BETWEEN grade_min AND 12)
  );
  CREATE TABLE IF NOT EXISTS quizzes (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    subject TEXT NOT NULL,
    grade INTEGER CHECK(grade IS NULL OR grade BETWEEN 8 AND 12),
    questions_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS account_events (
    id INTEGER PRIMARY KEY,
    actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    target_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS account_events_target ON account_events(target_id,created_at);
  CREATE TABLE IF NOT EXISTS opportunities (
    id INTEGER PRIMARY KEY,
    category TEXT NOT NULL CHECK(category IN ('Bursary','University','College','Learnership','Apprenticeship','Internship','Certification')),
    title TEXT NOT NULL,
    provider TEXT NOT NULL,
    eligibility TEXT NOT NULL,
    opening_date TEXT,
    deadline TEXT,
    deadline_time TEXT,
    study_level TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK(status IN ('draft','pending_review','published','closed','expired')),
    official_url TEXT NOT NULL,
    source_url TEXT,
    last_checked TEXT NOT NULL,
    discovered_at TEXT,
    description TEXT NOT NULL,
    is_sample INTEGER NOT NULL DEFAULT 0,
    origin TEXT NOT NULL DEFAULT 'manual' CHECK(origin IN ('manual','automatic')),
    review_reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS opportunity_sources (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT '',
    source_type TEXT NOT NULL CHECK(source_type IN ('rss','atom','json','website','firecrawl')),
    source_url TEXT NOT NULL UNIQUE,
    category TEXT NOT NULL CHECK(category IN ('Bursary','University','College','Learnership','Apprenticeship','Internship','Certification')),
    enabled INTEGER NOT NULL DEFAULT 1,
    terms_confirmed INTEGER NOT NULL DEFAULT 0,
    direct_provider INTEGER NOT NULL DEFAULT 1,
    last_attempted_at TEXT,
    last_success_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS opportunity_discovery_state (
    id INTEGER PRIMARY KEY CHECK(id=1),
    last_scheduled_slot TEXT
  );
  INSERT OR IGNORE INTO opportunity_discovery_state(id,last_scheduled_slot) VALUES(1,NULL);
  CREATE TABLE IF NOT EXISTS opportunity_discovery_runs (
    id INTEGER PRIMARY KEY, started_at TEXT NOT NULL, finished_at TEXT,
    source_count INTEGER NOT NULL DEFAULT 0, imported_count INTEGER NOT NULL DEFAULT 0,
    error_count INTEGER NOT NULL DEFAULT 0, trigger TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS email_previews (
    id INTEGER PRIMARY KEY,
    notice_id INTEGER REFERENCES notices(id) ON DELETE SET NULL,
    actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    preview_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS app_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS online_quizzes (
    id INTEGER PRIMARY KEY, title TEXT NOT NULL, grade INTEGER NOT NULL CHECK(grade BETWEEN 8 AND 12),
    subject TEXT NOT NULL, topic TEXT NOT NULL, duration_minutes INTEGER NOT NULL CHECK(duration_minutes BETWEEN 1 AND 180),
    release_at TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('draft','published')),
    questions_json TEXT NOT NULL, is_sample INTEGER NOT NULL DEFAULT 1, created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS quiz_attempts (
    id INTEGER PRIMARY KEY, quiz_id INTEGER NOT NULL REFERENCES online_quizzes(id) ON DELETE CASCADE,
    learner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, answers_json TEXT NOT NULL DEFAULT '[]',
    score INTEGER, total INTEGER NOT NULL, started_at TEXT NOT NULL, submitted_at TEXT,
    UNIQUE(quiz_id, learner_id)
  );
  CREATE TABLE IF NOT EXISTS physical_marks (
    id INTEGER PRIMARY KEY, learner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    grade INTEGER NOT NULL CHECK(grade BETWEEN 8 AND 12), subject TEXT NOT NULL,
    test_date TEXT NOT NULL, score REAL NOT NULL CHECK(score >= 0), maximum REAL NOT NULL CHECK(maximum > 0),
    note TEXT NOT NULL DEFAULT '', is_sample INTEGER NOT NULL DEFAULT 0,
    entered_by INTEGER REFERENCES users(id) ON DELETE SET NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    CHECK(score <= maximum)
  );
  CREATE INDEX IF NOT EXISTS physical_marks_learner_date ON physical_marks(learner_id,test_date);
  CREATE TABLE IF NOT EXISTS anonymous_feedback (
    id INTEGER PRIMARY KEY, category TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new',
    created_at TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS approved_learners_require_grade_and_end
  BEFORE UPDATE OF status, grade, access_end_date ON users
  WHEN NEW.role = 'learner' AND NEW.status = 'approved'
       AND (NEW.grade IS NULL OR NEW.access_end_date IS NULL OR length(NEW.access_end_date) != 10)
  BEGIN SELECT RAISE(ABORT, 'approved learner requires grade and access end date'); END;
`);

function tableColumns(table) { return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(x=>x.name)); }
function addColumn(table,name,definition) { if(!tableColumns(table).has(name))db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`); }
function migrateSchema() {
  addColumn('resources','topic',"TEXT NOT NULL DEFAULT 'General'");
  addColumn('resources','kind',"TEXT NOT NULL DEFAULT 'text'");
  addColumn('resources','status',"TEXT NOT NULL DEFAULT 'published'");
  addColumn('resources','is_sample','INTEGER NOT NULL DEFAULT 1');
  addColumn('resources','external_url','TEXT');
  addColumn('resources','file_name','TEXT');
  addColumn('resources','storage_name','TEXT');
  addColumn('resources','mime_type','TEXT');
  addColumn('resources','file_size','INTEGER');
  addColumn('resources','updated_at','TEXT');
  addColumn('notices','audience',"TEXT NOT NULL DEFAULT 'learners_parents'");
  addColumn('notices','status',"TEXT NOT NULL DEFAULT 'published'");
  addColumn('notices','is_sample','INTEGER NOT NULL DEFAULT 1');
  addColumn('notices','updated_at','TEXT');
  addColumn('schedules','is_sample','INTEGER NOT NULL DEFAULT 1');
  const opportunitySql=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='opportunities'").get()?.sql||'';
  if(!opportunitySql.includes("'College'")||!opportunitySql.includes("'pending_review'")){
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE opportunities_new (
        id INTEGER PRIMARY KEY,
        category TEXT NOT NULL CHECK(category IN ('Bursary','University','College','Learnership','Apprenticeship','Internship','Certification')),
        title TEXT NOT NULL, provider TEXT NOT NULL, eligibility TEXT NOT NULL,
        opening_date TEXT, deadline TEXT, deadline_time TEXT, study_level TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN ('draft','pending_review','published','closed','expired')),
        official_url TEXT NOT NULL, source_url TEXT, last_checked TEXT NOT NULL, discovered_at TEXT,
        description TEXT NOT NULL, is_sample INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO opportunities_new(id,category,title,provider,eligibility,opening_date,deadline,status,official_url,source_url,last_checked,description,is_sample,created_at,updated_at)
      SELECT id,category,title,provider,eligibility,opening_date,NULLIF(deadline,''),
        CASE WHEN lower(status) IN ('draft','pending_review','published','closed','expired') THEN lower(status)
             WHEN is_sample=1 THEN 'published' ELSE 'pending_review' END,
        official_url,official_url,last_checked,description,is_sample,created_at,updated_at FROM opportunities;
      DROP TABLE opportunities;
      ALTER TABLE opportunities_new RENAME TO opportunities;
      COMMIT;`);
  }
  addColumn('opportunities','deadline_time','TEXT');
  addColumn('opportunities','study_level',"TEXT NOT NULL DEFAULT ''");
  addColumn('opportunities','source_url','TEXT');
  addColumn('opportunities','discovered_at','TEXT');
  addColumn('opportunities','duplicate_of','INTEGER REFERENCES opportunities(id) ON DELETE SET NULL');
  addColumn('opportunities','origin',"TEXT NOT NULL DEFAULT 'manual'");
  addColumn('opportunities','review_reason',"TEXT NOT NULL DEFAULT ''");
  addColumn('opportunity_sources','terms_confirmed','INTEGER NOT NULL DEFAULT 0');
  addColumn('opportunity_sources','direct_provider','INTEGER NOT NULL DEFAULT 1');
  const sourceSql=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='opportunity_sources'").get()?.sql||'';
  if(!sourceSql.includes("'firecrawl'"))db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE opportunity_sources_new (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL DEFAULT '',
      source_type TEXT NOT NULL CHECK(source_type IN ('rss','atom','json','website','firecrawl')),
      source_url TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL CHECK(category IN ('Bursary','University','College','Learnership','Apprenticeship','Internship','Certification')),
      enabled INTEGER NOT NULL DEFAULT 1, terms_confirmed INTEGER NOT NULL DEFAULT 0, direct_provider INTEGER NOT NULL DEFAULT 1,
      last_attempted_at TEXT, last_success_at TEXT, last_error TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO opportunity_sources_new SELECT id,name,provider,source_type,source_url,category,enabled,terms_confirmed,direct_provider,last_attempted_at,last_success_at,last_error,created_at,updated_at FROM opportunity_sources;
    DROP TABLE opportunity_sources;
    ALTER TABLE opportunity_sources_new RENAME TO opportunity_sources;
    COMMIT;`);
  const applied=db.prepare('SELECT 1 FROM app_migrations WHERE version=1').get();
  if(!applied){
    db.exec("DELETE FROM resources WHERE grade IS NULL OR NOT ((grade BETWEEN 8 AND 9 AND subject='Mathematics') OR (grade BETWEEN 10 AND 12 AND subject IN ('Mathematics','Physical Sciences')))");
    db.exec("UPDATE resources SET topic=CASE WHEN grade=8 THEN 'Graphs' WHEN grade=10 THEN 'Algebra' ELSE 'Foundations' END,kind='textbook',updated_at=created_at,is_sample=1 WHERE kind='text'");
    db.exec("DELETE FROM schedules WHERE lower(focus) LIKE '%study skills%' OR lower(focus) LIKE '%natural sciences%' OR lower(focus) LIKE '%english%'");
    db.exec("UPDATE schedules SET focus=CASE WHEN lower(focus) LIKE '%physical science%' THEN 'Physical Sciences' ELSE 'Mathematics' END,is_sample=1");
    db.exec("UPDATE schedules SET grade_min=10,grade_max=12 WHERE day='Wednesday' AND focus='Physical Sciences' AND time='15:30–16:30' AND grade_min=12 AND grade_max=12");
    db.prepare('INSERT INTO app_migrations(version,applied_at) VALUES(1,?)').run(nowIso());
  }
}

const nowIso = () => new Date().toISOString();
const todayIso = () => new Date().toISOString().slice(0, 10);
if (DATABASE_DRIVER === 'sqlite') migrateSchema();
function seedSampleContent() {
  if(db.prepare('SELECT 1 FROM app_migrations WHERE version=2').get())return;
  const insertResource = db.prepare('INSERT INTO resources(title,subject,summary,grade,content,created_at,topic,kind,status,is_sample,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  const resources = [
    ['Number patterns: a first look','Mathematics','A sample textbook note on spotting and describing number patterns.',8,'Sample Grade 8 resource: compare terms, describe the change, and check your rule against another example.','Number patterns','textbook'],
    ['Graphs and relationships','Mathematics','A sample past-paper practice item about reading a line graph.',9,'Sample Grade 9 resource: identify the axes and units, then describe the relationship shown.','Graphs','past_paper'],
    ['Linear equations practice','Mathematics','A sample worksheet for solving and checking linear equations.',10,'Sample Grade 10 resource: use inverse operations to isolate the unknown, then substitute to check.','Algebra','past_paper'],
    ['Forces and motion: key ideas','Physical Sciences','A sample revision note introducing motion and resultant force.',10,'Sample Grade 10 resource: draw a simple diagram, identify forces, and describe how the resultant changes motion.','Mechanics','textbook'],
    ['Functions: interpreting graphs','Mathematics','A sample practice sheet on function notation and graphs.',11,'Sample Grade 11 resource: connect an input value to its output and explain the graph features.','Functions','past_paper'],
    ['Waves and sound: revision','Physical Sciences','A sample revision note on wave features and sound.',11,'Sample Grade 11 resource: label amplitude and wavelength, then describe how the medium affects sound.','Waves','textbook'],
    ['Calculus warm-up','Mathematics','A sample worksheet on gradients and introductory differentiation.',12,'Sample Grade 12 resource: connect the derivative to gradient and check your working step by step.','Calculus','past_paper'],
    ['Electric circuits: revision','Physical Sciences','A sample practice sheet on circuit symbols and basic relationships.',12,'Sample Grade 12 resource: label each component and use the stated values to reason through the circuit.','Electricity','past_paper']
  ];
  for (const r of resources) {
    if(!db.prepare('SELECT 1 FROM resources WHERE grade=? AND subject=? AND is_sample=1 LIMIT 1').get(r[3],r[1])) {
      const stamp=nowIso();insertResource.run(r[0],r[1],r[2],r[3],r[4],stamp,r[5],r[6],'published',1,stamp);
    }
  }
  if(!db.prepare('SELECT 1 FROM notices LIMIT 1').get()){
    const insertNotice = db.prepare("INSERT INTO notices(title,body,grade,created_at,audience,status,is_sample) VALUES(?,?,?,?,'learners_parents','published',1)");
    insertNotice.run('Bring one question to your next session','A question you are curious about is a great place to begin.',null,nowIso());
    for (let grade = 8; grade <= 12; grade++) insertNotice.run(`Grade ${grade} study reminder`,'Take a short pause between study blocks and ask for help when a topic feels stuck.',grade,nowIso());
  }
  const insertSchedule = db.prepare('INSERT INTO schedules(day,time,focus,format,grade_min,grade_max,is_sample) VALUES(?,?,?,?,?,?,1)');
  const scheduleRows=[
    ['Monday','15:30–16:30','Mathematics','Online',8,9],
    ['Tuesday','16:00–17:00','Mathematics','In person',10,11],
    ['Wednesday','15:30–16:30','Physical Sciences','Online',10,12],
    ['Thursday','15:30–16:30','Mathematics','Online',8,9],
    ['Thursday','16:30–17:30','Physical Sciences','Online',10,11],
    ['Friday','15:00–16:00','Mathematics','In person',12,12],
    ['Saturday','11:00–12:00','Physical Sciences','Online',12,12]
  ];
  for(const row of scheduleRows){
    if(!db.prepare('SELECT 1 FROM schedules WHERE day=? AND time=? AND grade_min=? AND grade_max=? AND focus=? LIMIT 1').get(row[0],row[1],row[4],row[5],row[2]))insertSchedule.run(...row);
  }
  const insertQuiz = db.prepare('INSERT INTO quizzes(title,subject,grade,questions_json) VALUES(?,?,?,?)');
  const quiz = {question:'Which expression is equivalent to 3(x + 2)?',options:['3x + 2','3x + 6','x + 6'],answer:1,explanation:'Multiply 3 by both terms inside the brackets.'};
  if(!db.prepare('SELECT 1 FROM quizzes WHERE subject=? AND grade=? LIMIT 1').get('Mathematics',10))insertQuiz.run('Algebra warm-up','Mathematics',10,JSON.stringify([quiz]));
  if(!db.prepare('SELECT 1 FROM quizzes WHERE subject=? AND grade IS NULL LIMIT 1').get('Mathematics'))insertQuiz.run('Algebra warm-up','Mathematics',null,JSON.stringify([quiz]));
  if(!db.prepare('SELECT 1 FROM opportunities LIMIT 1').get()){
    const op=db.prepare('INSERT INTO opportunities(category,title,provider,eligibility,opening_date,deadline,status,official_url,last_checked,description,is_sample,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,1,?,?)');
    const examples=[
      ['Bursary','Example study fund listing','Example provider','Grades 10–12 · Example eligibility','Example only — no real opening date','Example only — no real deadline','published','https://example.org/bursary','Example only','Illustrative example showing the fields learners may want to check.'],
      ['University','Example university open day','Example university','Grades 11–12 · Example eligibility','Example only — no real opening date','Example only — no real deadline','published','https://example.org/open-day','Example only','Illustrative university information listing; verify real dates with the institution.'],
      ['Learnership','Example digital learnership','Example training provider','Grade 12 · Example eligibility','Example only — no real opening date','Example only — no real deadline','published','https://example.org/learnership','Example only','Illustrative learnership listing; eligibility and dates are not real.'],
      ['Certification','Example Grade 12 certificate programme','Example programme provider','Grade 12 · Example eligibility','Example only — no real opening date','Example only — no real deadline','published','https://example.org/certificate','Example only','Illustrative certification programme; verify details with the official provider.']
    ];
    for(const row of examples){const stamp=nowIso();op.run(...row,stamp,stamp);}
  }
  db.prepare('INSERT INTO app_migrations(version,applied_at) VALUES(2,?)').run(nowIso());
}
if (DATABASE_DRIVER === 'sqlite') seedSampleContent();
function seedAssessmentContent(){
  if(db.prepare('SELECT 1 FROM app_migrations WHERE version=3').get())return;
  const stamp=nowIso(),releaseAt=new Date(Date.now()+24*60*60*1000).toISOString();
  const questions=[
    {question:'Solve 2x + 5 = 13.',options:['x = 4','x = 6','x = 9'],correctIndex:0},
    {question:'Which value is the gradient in y = 3x + 2?',options:['2','3','5'],correctIndex:1}
  ];
  db.prepare("INSERT INTO online_quizzes(title,grade,subject,topic,duration_minutes,release_at,status,questions_json,is_sample,created_at,updated_at) VALUES('Example timed algebra check',10,'Mathematics','Linear equations',10,?,'published',?,1,?,?)").run(releaseAt,JSON.stringify(questions),stamp,stamp);
  db.prepare('INSERT INTO app_migrations(version,applied_at) VALUES(3,?)').run(stamp);
}
if (DATABASE_DRIVER === 'sqlite') seedAssessmentContent();

if (DATABASE_DRIVER === 'postgres') {
  const requiredTables=['users','sessions','password_reset_codes','resources','notices','schedules','quizzes','account_events','opportunities','opportunity_sources','opportunity_discovery_state','opportunity_discovery_runs','email_previews','app_migrations','online_quizzes','quiz_attempts','physical_marks','anonymous_feedback'];
  try {
    for (const table of requiredTables) db.prepare(`SELECT * FROM public."${table}" LIMIT 0`).all();
  } catch {
    db.close();
    throw new Error('PostgreSQL is selected, but its prepared PQ Tutor schema is unavailable or incomplete. Apply the documented schema first; the website does not apply database migrations automatically.');
  }
}

const dummySalt = crypto.randomBytes(16).toString('hex');
let dummyHash = '';
async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$16384$8$1$${salt}$${Buffer.from(derived).toString('hex')}`;
}
async function verifyPassword(password, encoded) {
  const [algorithm, n, r, p, salt, expected] = encoded.split('$');
  if (algorithm !== 'scrypt' || !n || !salt || !expected) return false;
  const derived = await scrypt(password, salt, 64, { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
  const a = Buffer.from(expected, 'hex'), b = Buffer.from(derived);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
async function deliverPasswordResetCode(email, code) {
  if (RESET_PREVIEW_AVAILABLE) return 'preview';
  if (EMAIL_PROVIDER === 'disabled') return 'disabled';
  if (EMAIL_PROVIDER !== 'resend' || !RESEND_API_KEY || !EMAIL_FROM) throw new Error('Email provider configuration is incomplete.');
  const response=await fetch('https://api.resend.com/emails',{
    method:'POST',
    headers:{Authorization:`Bearer ${RESEND_API_KEY}`,'Content-Type':'application/json'},
    body:JSON.stringify({
      from:EMAIL_FROM,
      to:[email],
      subject:'Your PQ Tutor password reset code',
      text:`Your PQ Tutor password reset code is ${code}. It expires in 10 minutes. If you did not request this code, you can ignore this email.`,
      html:`<p>Your PQ Tutor password reset code is:</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">${code}</p><p>This code expires in 10 minutes. If you did not request it, you can ignore this email.</p>`
    }),
    signal:AbortSignal.timeout(12000)
  });
  if(!response.ok) throw new Error(`Email provider returned ${response.status}.`);
  return 'sent';
}
function validEmail(email) { return typeof email === 'string' && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email); }
function validDate(value) { return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0,10) === value; }
function cleanUser(row) {
  return { id: row.id, name: row.display_name, email: row.email, role: row.role, status: row.status, grade: row.grade, accessEndDate: row.access_end_date, createdAt: row.created_at };
}
function recordEvent(actorId, targetId, action, detail = {}) {
  db.prepare('INSERT INTO account_events(actor_id,target_id,action,detail,created_at) VALUES(?,?,?,?,?)').run(actorId || null, targetId, action, JSON.stringify(detail), nowIso());
}

const loginAttempts = new Map();
let anonymousFeedbackWindow = { count: 0, resetsAt: 0 };
function rateLimit(req, key, max, windowMs) {
  const bucketKey = `${req.socket.remoteAddress || 'unknown'}:${key}`;
  const now = Date.now();
  let bucket = loginAttempts.get(bucketKey);
  if (!bucket || bucket.until < now) bucket = { count: 0, until: now + windowMs };
  bucket.count++;
  loginAttempts.set(bucketKey, bucket);
  if (loginAttempts.size > 5000) for (const [k,v] of loginAttempts) if (v.until < now) loginAttempts.delete(k);
  return bucket.count <= max;
}
function rateLimitAnonymousFeedback() {
  const now=Date.now();
  if(now>=anonymousFeedbackWindow.resetsAt)anonymousFeedbackWindow={count:0,resetsAt:now+60*1000};
  anonymousFeedbackWindow.count++;
  return anonymousFeedbackWindow.count<=30;
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' data:; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'self'; frame-ancestors 'none'; object-src 'none'");
}
function json(res, status, body, extra = {}) {
  res.writeHead(status, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store', ...extra });
  res.end(JSON.stringify(body));
}
function fail(res, status, code, message, extra = {}) { json(res,status,{error:code,message},extra); }
async function readBody(req) {
  let size=0, chunks=[];
  for await (const chunk of req) { size+=chunk.length; if(size>MAX_BODY_BYTES) throw Object.assign(new Error('Request body too large'),{status:413,code:'body_too_large'}); chunks.push(chunk); }
  if (!chunks.length) return {};
  const contentType=(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();
  if(contentType!=='application/json') throw Object.assign(new Error('Send JSON data.'),{status:415,code:'json_required'});
  try { const body=JSON.parse(Buffer.concat(chunks).toString('utf8')); if(!body||Array.isArray(body)||typeof body!=='object')throw new Error(); return body; }
  catch { throw Object.assign(new Error('Invalid JSON.'),{status:400,code:'invalid_json'}); }
}
async function readRawBody(req,maxBytes) {
  let size=0;const chunks=[];
  for await(const chunk of req){size+=chunk.length;if(size>maxBytes)throw Object.assign(new Error('The uploaded content is too large.'),{status:413,code:'upload_too_large'});chunks.push(chunk);}
  return Buffer.concat(chunks);
}
async function readMultipart(req) {
  const type=req.headers['content-type']||'';
  const match=type.match(/^multipart\/form-data\s*;\s*boundary=(?:"([^"]+)"|([^;]+))/i);
  if(!match)throw Object.assign(new Error('Send multipart form data.'),{status:415,code:'multipart_required'});
  const boundary=(match[1]||match[2]).trim();
  if(boundary.length>200)throw Object.assign(new Error('Invalid form boundary.'),{status:400,code:'invalid_multipart'});
  const raw=await readRawBody(req,MAX_UPLOAD_BYTES+1024*1024), delimiter=Buffer.from(`--${boundary}`), separator=Buffer.from('\r\n--'+boundary);
  const fields={},files={};let position=raw.indexOf(delimiter);
  if(position<0)throw Object.assign(new Error('Invalid multipart data.'),{status:400,code:'invalid_multipart'});
  while(position>=0){
    position+=delimiter.length;
    if(raw.subarray(position,position+2).toString()==='--')break;
    if(raw.subarray(position,position+2).toString()==='\r\n')position+=2;
    const headerEnd=raw.indexOf(Buffer.from('\r\n\r\n'),position);
    if(headerEnd<0)throw Object.assign(new Error('Invalid multipart headers.'),{status:400,code:'invalid_multipart'});
    const headers=raw.subarray(position,headerEnd).toString('utf8'),dataStart=headerEnd+4,next=raw.indexOf(separator,dataStart);
    if(next<0)throw Object.assign(new Error('Invalid multipart body.'),{status:400,code:'invalid_multipart'});
    const disposition=headers.match(/content-disposition:\s*form-data;([^\r\n]+)/i)?.[1]||'';
    const name=disposition.match(/(?:^|;)\s*name="([^"]*)"/i)?.[1];
    const filenameMatch=disposition.match(/(?:^|;)\s*filename="([^"]*)"/i);
    if(name){
      const part=raw.subarray(dataStart,next);
      if(filenameMatch){
        if(filenameMatch[1]){
          if(files[name])throw Object.assign(new Error('Only one file can be uploaded at a time.'),{status:400,code:'multiple_files'});
          const original=path.basename(filenameMatch[1].replace(/\\/g,'/')).replace(/[\r\n\0]/g,'').slice(0,180);
          const mime=headers.match(/(?:^|\r\n)content-type:\s*([^\r\n]+)/i)?.[1]?.trim().toLowerCase()||'application/octet-stream';
          files[name]={name:original,mime,buffer:Buffer.from(part)};
        }
      }else fields[name]=part.toString('utf8');
    }
    position=next+2;
  }
  return {fields,files};
}
function parseGrade(value,allowAll=false){if(allowAll&&String(value)==='all')return null;const grade=Number(value);return Number.isInteger(grade)&&grade>=8&&grade<=12?grade:NaN;}
function subjectAllowed(grade,subject){return (grade===8||grade===9)?subject==='Mathematics':['Mathematics','Physical Sciences'].includes(subject);}
function validHttpsUrl(value){if(typeof value!=='string'||value.length>2048)return false;try{const u=new URL(value);return u.protocol==='https:'&&!u.username&&!u.password&&Boolean(u.hostname);}catch{return false;}}
function resourceRecord(row){return {id:row.id,title:row.title,subject:row.subject,summary:row.summary,grade:row.grade,topic:row.topic,kind:row.kind,status:row.status,isSample:Boolean(row.is_sample),externalUrl:row.external_url||'',fileName:row.file_name||'',fileSize:row.file_size||0,mimeType:row.mime_type||'',hasFile:Boolean(row.storage_name),content:row.content||''};}
function scheduleRecord(row){return {id:row.id,day:row.day,time:row.time,focus:row.focus,format:row.format,gradeMin:row.grade_min,gradeMax:row.grade_max,isSample:Boolean(row.is_sample)};}
function noticeRecord(row){return {id:row.id,title:row.title,body:row.body,grade:row.grade,audience:row.audience,status:row.status,isSample:Boolean(row.is_sample),createdAt:row.created_at,updatedAt:row.updated_at||row.created_at};}
function opportunityRecord(row){return {id:row.id,category:row.category,title:row.title,provider:row.provider,eligibility:row.eligibility,openingDate:row.opening_date||'',deadline:row.deadline||'',deadlineTime:row.deadline_time||'',studyLevel:row.study_level||'',status:row.status,officialLink:row.official_url,sourceLink:row.source_url||'',lastChecked:row.last_checked,discoveredAt:row.discovered_at||'',duplicateOf:row.duplicate_of||null,origin:row.origin||'manual',reviewReason:row.review_reason||'',description:row.description,isSample:Boolean(row.is_sample),createdAt:row.created_at,updatedAt:row.updated_at};}
function publicOpportunityRow(row){const o=opportunityRecord(row);delete o.duplicateOf;return o;}
function field(body,name,max=3000){return typeof body[name]==='string'?body[name].trim().slice(0,max):'';}
function isTrue(value){return value===true||value==='true'||value==='on'||value==='1';}
function validKind(kind){return ['textbook','past_paper','video'].includes(kind);}
function validateResource(body,file){
  const title=field(body,'title',180),summary=field(body,'summary',1000),content=field(body,'content',12000),topic=field(body,'topic',120),subject=field(body,'subject',40),kind=field(body,'kind',30),grade=parseGrade(body.grade);
  if(!title||!summary||!topic||!Number.isInteger(grade)||!validKind(kind)||!subjectAllowed(grade,subject))return {error:'Enter a title, summary, topic, grade, valid resource type, and a subject allowed for that grade.'};
  if(file){
    if(file.buffer.length<1)return {error:'The uploaded file is empty.'};
    if(file.buffer.length>MAX_UPLOAD_BYTES)return {error:'The uploaded file exceeds the 50 MB limit.'};
    const ext=path.extname(file.name).toLowerCase(),pdf=ext==='.pdf'&&file.mime==='application/pdf',video=['.mp4','.webm'].includes(ext)&&['video/mp4','video/webm','application/octet-stream'].includes(file.mime);
    if((kind==='video'&&!video)||(kind!=='video'&&!pdf))return {error:kind==='video'?'Upload an MP4 or WebM video.':'Upload a PDF for textbook and past-paper resources.'};
  }
  const externalUrl=field(body,'externalUrl',2048);
  if(!file&&!validHttpsUrl(externalUrl))return {error:'Attach a supported file or enter a secure HTTPS resource link.'};
  if(externalUrl&&!validHttpsUrl(externalUrl))return {error:'Resource links must use HTTPS.'};
  return {value:{title,summary,content,topic,subject,kind,grade,externalUrl,status:body.status==='draft'?'draft':'published',isSample:isTrue(body.isSample)}};
}
function validateSchedule(body){
  const days=['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
  const day=field(body,'day',16),time=field(body,'time',40),focus=field(body,'focus',120),format=field(body,'format',80),gradeMin=parseGrade(body.gradeMin),gradeMax=parseGrade(body.gradeMax);
  if(!days.includes(day)||!/^\d{1,2}:\d{2}\s*[–-]\s*\d{1,2}:\d{2}$/.test(time)||!focus||!format||!Number.isInteger(gradeMin)||!Number.isInteger(gradeMax)||gradeMax<gradeMin)return {error:'Choose a day, time range, subject, format, and valid grade range.'};
  for(let grade=gradeMin;grade<=gradeMax;grade++)if(!subjectAllowed(grade,focus))return {error:'The selected subject is not offered for every grade in that range. Use separate schedule entries for different subjects or grade ranges.'};
  return {value:{day,time,focus,format,gradeMin,gradeMax,isSample:isTrue(body.isSample)}};
}
function validateNotice(body){
  const title=field(body,'title',180),text=field(body,'body',4000),grade=parseGrade(body.grade,true),status=body.status==='draft'?'draft':'published';
  if(!title||!text||Number.isNaN(grade))return {error:'Enter a title, message, and choose all grades or one grade from 8 to 12.'};
  return {value:{title,body:text,grade,audience:'learners_parents',status,isSample:isTrue(body.isSample)}};
}
function validateOpportunity(body){
  const category=field(body,'category',40),title=field(body,'title',180),provider=field(body,'provider',180),eligibility=field(body,'eligibility',1200),openingDate=field(body,'openingDate',10),deadline=field(body,'deadline',10),deadlineTime=field(body,'deadlineTime',5),studyLevel=field(body,'studyLevel',180),status=field(body,'status',30),officialLink=field(body,'officialLink',2048),sourceLink=field(body,'sourceLink',2048),lastChecked=field(body,'lastChecked',40),description=field(body,'description',2000),isSample=isTrue(body.isSample);
  const categories=['Bursary','University','College','Learnership','Apprenticeship','Internship','Certification'],statuses=['draft','pending_review','published','closed','expired'];
  if(!categories.includes(category)||!title||!provider||!eligibility||!description||!validHttpsUrl(officialLink)||!statuses.includes(status))return {error:'Enter a title, category, provider, description, eligibility, valid HTTPS application link, and valid status.'};
  if(openingDate&&!validDate(openingDate))return {error:'Opening date must be a valid YYYY-MM-DD date.'};
  if(deadline&&!validDate(deadline))return {error:'Closing date must be a valid YYYY-MM-DD date, or leave it blank if no deadline is listed.'};
  if(openingDate&&deadline&&deadline<openingDate)return {error:'Closing date cannot be before the opening date.'};
  if(deadlineTime&&(!deadline||!/^([01]\d|2[0-3]):[0-5]\d$/.test(deadlineTime)))return {error:'Closing time must use 24-hour HH:MM and requires a closing date.'};
  if(!lastChecked||!validDate(lastChecked))return {error:'Last checked must be a valid YYYY-MM-DD date.'};
  if(lastChecked>sastDate())return {error:'Last checked cannot be a future date.'};
  if(sourceLink&&!validHttpsUrl(sourceLink))return {error:'Source link must use HTTPS.'};
  return {value:{category,title,provider,eligibility,openingDate:openingDate||null,deadline:deadline||null,deadlineTime:deadlineTime||null,studyLevel,status,officialLink,sourceLink:sourceLink||null,lastChecked,description,isSample}};
}
const OPPORTUNITY_CATEGORIES=['Bursary','University','College','Learnership','Apprenticeship','Internship','Certification'];
const OFFICIAL_OPPORTUNITY_SOURCE_PACK=[
  {name:'National Student Financial Aid Scheme (NSFAS)',provider:'NSFAS',sourceUrl:'https://nsfas.org.za/',category:'Bursary',enabled:false,termsConfirmed:false},
  {name:'Funza Lushaka Bursary Programme',provider:'Department of Basic Education',sourceUrl:'https://www.funzalushaka.doe.gov.za/',category:'Bursary',enabled:true,termsConfirmed:true},
  {name:'North West Provincial Government Bursary',provider:'North West Provincial Government',sourceUrl:'https://bursaries.nwpg.gov.za/',category:'Bursary',enabled:true,termsConfirmed:true},
  {name:'Free State Health Bursary Portal',provider:'Free State Department of Health',sourceUrl:'https://fsh-careinfo.fshealth.gov.za/',category:'Bursary',enabled:true,termsConfirmed:true},
  {name:'LH Marthinusen Careers',provider:'LH Marthinusen',sourceUrl:'https://www.lhm.co.za/',category:'Apprenticeship',enabled:true,termsConfirmed:true},
  {name:'Standard Bank Learnerships',provider:'Standard Bank',sourceUrl:'https://careers.standardbank.com/',category:'Learnership',enabled:true,termsConfirmed:true}
];
function sastParts(date=new Date()){
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Johannesburg',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(date);
  return Object.fromEntries(parts.filter(p=>p.type!=='literal').map(p=>[p.type,p.value]));
}
function sastDate(date=new Date()){const p=sastParts(date);return `${p.year}-${p.month}-${p.day}`;}
function normalizeOpportunityUrl(raw){try{const u=new URL(raw);u.hash='';u.hostname=u.hostname.toLowerCase();for(const k of [...u.searchParams.keys()])if(/^utm_/i.test(k)||['ref','source','fbclid','gclid'].includes(k.toLowerCase()))u.searchParams.delete(k);if(u.pathname.length>1)u.pathname=u.pathname.replace(/\/+$/,'');return u.toString().replace(/\/$/,'');}catch{return '';}}
function normalizedWords(s){return String(s||'').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g,' ').trim().split(/\s+/).filter(w=>w.length>2);}
function likelyDuplicate(title,provider,url){
  const normalizedUrl=normalizeOpportunityUrl(url);
  const rows=db.prepare('SELECT id,title,provider,official_url,origin FROM opportunities').all();
  for(const row of rows){
    if(normalizedUrl&&normalizeOpportunityUrl(row.official_url)===normalizedUrl)return row.id;
    const oldProvider=normalizedWords(row.provider).join(' '),newProvider=normalizedWords(provider).join(' ');
    if(!oldProvider||!newProvider||oldProvider!==newProvider)continue;
    const a=new Set(normalizedWords(title)),b=new Set(normalizedWords(row.title));
    const overlap=[...a].filter(x=>b.has(x)).length/Math.max(1,Math.min(a.size,b.size));
    if(overlap>=0.75)return row.id;
  }
  return null;
}
const robotsCache=new Map();
async function robotsAllowed(sourceUrl){
  const u=new URL(sourceUrl),origin=u.origin,now=Date.now();let cached=robotsCache.get(origin);
  if(!cached||cached.until<now){
    const robotsUrl=`${origin}/robots.txt`;let response;
    try{response=await fetch(robotsUrl,{redirect:'error',signal:AbortSignal.timeout(8000),headers:{'User-Agent':'PQ-Tutor-Opportunity-Discovery/1.0','Accept':'text/plain'}});}catch{throw new Error('Could not verify robots.txt; source check skipped.');}
    let text='';if(response.status===404)text='';else if(!response.ok)throw new Error(`Could not verify robots.txt (HTTP ${response.status}); source check skipped.`);else{if(Number(response.headers.get('content-length'))>262144)throw new Error('robots.txt exceeded the 256 KB check limit; source check skipped.');text=await response.text();if(text.length>262144)throw new Error('robots.txt exceeded the 256 KB check limit; source check skipped.');}
    cached={until:now+60*60*1000,groups:[]};let group=null;
    for(const raw of text.split(/\r?\n/)){const line=raw.replace(/\s*#.*$/,'').trim();if(!line)continue;const i=line.indexOf(':');if(i<0)continue;const key=line.slice(0,i).trim().toLowerCase(),value=line.slice(i+1).trim();if(key==='user-agent'){if(!group||group.rules.length)cached.groups.push(group={agents:[],rules:[]});group.agents.push(value.toLowerCase());}else if(['allow','disallow'].includes(key)&&group&&value)group.rules.push({allow:key==='allow',path:value});}
    robotsCache.set(origin,cached);
  }
  const pathAndQuery=u.pathname+u.search,groups=cached.groups,bot='pq-tutor-opportunity-discovery/1.0',matchedGroups=groups.filter(g=>g.agents.some(a=>a!=='*'&&bot.includes(a))),bestAgentLength=matchedGroups.reduce((n,g)=>Math.max(n,...g.agents.filter(a=>a!=='*').map(a=>a.length)),0),matching=matchedGroups.filter(g=>g.agents.some(a=>a!=='*'&&a.length===bestAgentLength&&bot.includes(a)));
  const applicable=matching.length?matching:groups.filter(g=>g.agents.includes('*')),rules=applicable.flatMap(g=>g.rules).filter(r=>{const escaped=r.path.replace(/[.+?^${}()|[\]\\]/g,'\\$&').replace(/\*/g,'.*').replace(/\$$/,'$');return new RegExp(`^${escaped}`).test(pathAndQuery)}).sort((a,b)=>b.path.replace(/[\*$]/g,'').length-a.path.replace(/[\*$]/g,'').length||(a.allow===b.allow?0:a.allow?-1:1));
  if(rules[0]&&!rules[0].allow)throw new Error('robots.txt disallows this source path; source check skipped.');
}
function xmlDecode(value){return String(value||'').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'").replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Number(n))).replace(/&#x([\da-f]+);/gi,(_,n)=>String.fromCodePoint(parseInt(n,16))).trim();}
function tagValue(block,names){for(const name of names){const re=new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}\\s*>`,'i'),m=block.match(re);if(m)return xmlDecode(m[1].replace(/<[^>]+>/g,' '));}return '';}
function linkValue(block,names=['link','application_url','applicationUrl','applyUrl']){for(const name of names){const re=new RegExp(`<${name}\\b([^>]*)>([\\s\\S]*?)<\\/${name}\\s*>|<${name}\\b([^>]*)\\/>`,'i'),m=block.match(re);if(m){const attrs=m[1]||m[3]||'',href=attrs.match(/href=["']([^"']+)/i)?.[1];return href||xmlDecode((m[2]||'').replace(/<[^>]+>/g,''));}}return '';}
function feedItems(text,type){
  if(type==='website'){
    const entities=[];
    for(const match of text.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)){
      try{const parsed=JSON.parse(match[1].trim());const visit=(value,listed=false)=>{if(Array.isArray(value)){for(const item of value)visit(item,listed);return;}if(!value||typeof value!=='object')return;if(value['@graph'])visit(value['@graph']);if(value.itemListElement){for(const entry of value.itemListElement)visit(entry.item||entry,true);}const types=Array.isArray(value['@type'])?value['@type']:[value['@type']];if(types.some(t=>typeof t==='string'&&(['JobPosting','EducationalOccupationalProgram'].includes(t)||t.endsWith('/JobPosting')||t.endsWith('/EducationalOccupationalProgram')))||listed&&(value.name||value.title))entities.push(value);};visit(parsed);}catch{}
    }
    return entities.map(x=>{const organization=x.hiringOrganization||x.provider||x.organization||{},name=typeof organization==='string'?organization:organization.name||'';const app=typeof x.url==='string'?x.url:(x.applicationUrl||x.applyUrl||'');const asText=value=>typeof value==='string'?value:typeof value?.name==='string'?value.name:'';return {title:asText(x.title||x.name),provider:asText(name),description:asText(x.description),eligibility:asText(x.eligibility||x.qualifications),studyLevel:asText(x.studyLevel),sourceUrl:asText(x.url),officialUrl:asText(x.applicationUrl||x.applyUrl||app),openingDate:asText(x.openingDate),deadline:asText(x.validThrough||x.deadline||x.closingDate),deadlineTime:asText(x.deadlineTime)};});
  }
  if(type==='json'){
    const data=JSON.parse(text),items=Array.isArray(data)?data:(data.items||data.opportunities||data.results||[]);
    return items.filter(x=>x&&typeof x==='object').map(x=>({title:String(x.title||''),provider:String(x.provider||x.organization||x.author||''),description:String(x.description||x.summary||''),eligibility:String(x.eligibility||''),studyLevel:String(x.studyLevel||x.gradeLevel||''),sourceUrl:String(x.source_url||x.sourceUrl||x.url||x.link||''),officialUrl:String(x.application_url||x.applicationUrl||x.applyUrl||x.application_link||x.source_url||x.sourceUrl||x.url||x.link||''),category:String(x.category||''),openingDate:String(x.opening_date||x.openingDate||''),deadline:String(x.deadline||x.closing_date||x.closingDate||x.applicationDeadline||''),deadlineTime:String(x.deadline_time||x.deadlineTime||'')}));
  }
  const blocks=text.match(type==='atom'?/<entry\b[\s\S]*?<\/entry>/gi:/<item\b[\s\S]*?<\/item>/gi)||[];
  return blocks.map(b=>{const sourceUrl=linkValue(b,type==='atom'?['link']:['link'])||b.match(/<link\b[^>]*href=["']([^"']+)/i)?.[1]||'';return {title:tagValue(b,['title']),provider:tagValue(b,['provider','author','dc:creator']),description:tagValue(b,['description','summary','content:encoded','content']),eligibility:tagValue(b,['eligibility']),studyLevel:tagValue(b,['studyLevel','gradeLevel']),category:tagValue(b,['category']),sourceUrl,officialUrl:linkValue(b,['application_url','applicationUrl','applyUrl'])||sourceUrl,openingDate:tagValue(b,['opening_date','openingDate']),deadline:tagValue(b,['deadline','closing_date','closingDate','applicationDeadline']),deadlineTime:tagValue(b,['deadline_time','deadlineTime'])};});
}
function discoveredCategory(value,fallback){const text=String(value||'').toLowerCase();if(/bursar|scholarship|education grant/.test(text))return 'Bursary';if(/university/.test(text))return 'University';if(/college|tvet/.test(text))return 'College';if(/learnership/.test(text))return 'Learnership';if(/apprentice|artisan/.test(text))return 'Apprenticeship';if(/internship|intern\b/.test(text))return 'Internship';if(/certification|certificate|skills programme|skills program/.test(text))return 'Certification';if(text)return null;return fallback;}
function feedDate(value){if(!value)return null;const raw=String(value).trim(),iso=raw.match(/^(20\d{2}-\d{2}-\d{2})(?:$|T)/);if(iso&&validDate(iso[1])){if(raw===iso[1])return iso[1];const d=new Date(raw);return Number.isNaN(d.getTime())?null:sastDate(d);}if(!/^[A-Za-z]{3},?\s+\d{1,2}\s+[A-Za-z]{3}\s+20\d{2}\b/.test(raw))return null;const d=new Date(raw);return Number.isNaN(d.getTime())?null:sastDate(d);}
async function publicSourceUrl(raw){
  if(!validHttpsUrl(raw))throw new Error('Only HTTPS source URLs are allowed.');
  const u=new URL(raw);if(u.username||u.password||['localhost','127.0.0.1','::1'].includes(u.hostname.toLowerCase())||u.hostname.endsWith('.local'))throw new Error('Local or credentialed source URLs are not allowed.');
  const privateAddress=value=>{let address=value.toLowerCase();if(address.includes('::ffff:'))address=address.slice(address.lastIndexOf(':')+1);if(isIP(address)===4){const [a,b]=address.split('.').map(Number);return a===0||a===10||a===127||a>=224||a===169&&b===254||a===172&&b>=16&&b<=31||a===192&&b===168||a===100&&b>=64&&b<=127||a===198&&(b===18||b===19);}return address==='::'||address==='::1'||address.startsWith('fc')||address.startsWith('fd')||address.startsWith('fe8')||address.startsWith('fe9')||address.startsWith('fea')||address.startsWith('feb')||address.startsWith('ff')||address.startsWith('2001:db8:');};
  if(isIP(u.hostname.replace(/^\[|\]$/g,''))){if(privateAddress(u.hostname.replace(/^\[|\]$/g,'')))throw new Error('Private network source URLs are not allowed.');}
  else {const addresses=await dns.lookup(u.hostname,{all:true}).catch(()=>[]);if(!addresses.length)throw new Error('Source hostname could not be resolved.');for(const {address} of addresses)if(privateAddress(address))throw new Error('Private network source URLs are not allowed.');}
  return u.toString();
}
async function fetchOpportunitySource(source){
  if(!source.terms_confirmed)throw new Error('Confirm source terms and automated-access permission before enabling discovery.');
  if(source.source_type==='firecrawl')return fetchFirecrawlOpportunities(source);
  const sourceUrl=await publicSourceUrl(source.source_url);await robotsAllowed(sourceUrl);const response=await fetch(sourceUrl,{redirect:'error',signal:AbortSignal.timeout(12000),headers:{'User-Agent':'PQ-Tutor-Opportunity-Discovery/1.0','Accept':source.source_type==='json'?'application/json, application/feed+json':source.source_type==='website'?'text/html, application/xhtml+xml':'application/atom+xml, application/rss+xml, application/xml, text/xml'}});
  if(!response.ok)throw new Error(`Source returned HTTP ${response.status}.`);
  if(Number(response.headers.get('content-length'))>1_500_000)throw new Error('Source response exceeded the 1.5 MB limit.');
  const reader=response.body.getReader(),chunks=[];let size=0;while(true){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>1_500_000){await reader.cancel();throw new Error('Source response exceeded the 1.5 MB limit.');}chunks.push(part.value);}const text=new TextDecoder().decode(Buffer.concat(chunks.map(c=>Buffer.from(c))));
  const items=feedItems(text,source.source_type);if(!items.length)throw new Error('No feed items were found in the configured source.');
  const stamp=nowIso(),checked=sastDate();
  const insert=db.prepare(`INSERT INTO opportunities(category,title,provider,eligibility,opening_date,deadline,deadline_time,study_level,status,official_url,source_url,last_checked,discovered_at,description,is_sample,created_at,updated_at,duplicate_of,origin,review_reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,'automatic',?)`);
  const update=db.prepare(`UPDATE opportunities SET category=?,title=?,provider=?,eligibility=?,opening_date=?,deadline=?,deadline_time=?,study_level=?,status=CASE WHEN status IN ('closed','expired','draft') THEN status ELSE ? END,official_url=?,source_url=?,last_checked=?,discovered_at=COALESCE(discovered_at,?),description=?,updated_at=?,review_reason=? WHERE id=? AND origin='automatic'`);
  let imported=0,updated=0,duplicates=0;
  for(const item of items.slice(0,150)){
    const title=String(item.title||'').trim().slice(0,180),provider=String(item.provider||source.provider||'').trim().slice(0,180),appRaw=String(item.officialUrl||'').trim(),sourceRaw=String(item.sourceUrl||'').trim();let appUrl='',itemSource='';try{appUrl=new URL(appRaw||source.source_url,source.source_url).toString();itemSource=new URL(sourceRaw||source.source_url,source.source_url).toString();}catch{}
    if(!title||!validHttpsUrl(appUrl)||!validHttpsUrl(itemSource))continue;
    const category=discoveredCategory(item.category,source.category);if(!category)continue;
    const openingDate=feedDate(item.openingDate),deadline=feedDate(item.deadline),time=/^([01]\d|2[0-3]):[0-5]\d$/.test(item.deadlineTime)?item.deadlineTime:null;
    if((item.openingDate&&!openingDate)||(item.deadline&&!deadline))continue;
    if(openingDate&&deadline&&deadline<openingDate)continue;
    const eligibility=String(item.eligibility||'').replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim().slice(0,1200),studyLevel=String(item.studyLevel||'').trim().slice(0,180),description=String(item.description||'').replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim().slice(0,1800),reviewReason=[];
    if(!provider)reviewReason.push('Provider is not stated in the feed; verify it from the source.');
    if(!appRaw)reviewReason.push('No direct application URL is stated in the feed; verify the official application page.');
    if(!eligibility)reviewReason.push('Eligibility is not stated in the feed; verify it from the original provider.');
    if(!description)reviewReason.push('Description is not stated in the feed; verify details from the original provider.');
    if(!source.direct_provider)reviewReason.push('This is an aggregator feed; verify the original provider and direct application link before publishing.');
    const reviewText=reviewReason.join(' '),status=reviewText?'pending_review':'published';
    const duplicate=likelyDuplicate(title,provider,appUrl);
    if(duplicate){
      const matched=db.prepare('SELECT id,official_url,origin FROM opportunities WHERE id=?').get(duplicate);
      if(matched&&normalizeOpportunityUrl(matched.official_url)===normalizeOpportunityUrl(appUrl)&&matched.origin==='automatic'){
        update.run(category,title,provider,eligibility,openingDate,deadline,time,studyLevel,status,appUrl,itemSource,checked,stamp,description,stamp,reviewText,duplicate);updated++;continue;
      }
      duplicates++;continue;
    }
    insert.run(category,title,provider,eligibility,openingDate,deadline,time,studyLevel,status,appUrl,itemSource,checked,stamp,description,stamp,stamp,null,reviewText);imported++;
  }
  return {imported,updated,duplicates};
}
function firecrawlDomainAllowed(candidateUrl,allowedHost){
  try{const u=new URL(candidateUrl),host=u.hostname.toLowerCase().replace(/\.$/,''),allowedHosts=Array.isArray(allowedHost)?allowedHost:[allowedHost];return u.protocol==='https:'&&allowedHosts.some(root=>root&&(host===root||host.endsWith(`.${root}`)));}catch{return false;}
}
function firecrawlFailure(status,payload){
  const code=String(payload?.code||'').toLowerCase();
  if(status===401||status===403)return new Error('Firecrawl rejected FIRECRAWL_API_KEY. Check that the server key is valid and has API access.');
  if(status===402||code.includes('insufficient_credits')||/credit/i.test(String(payload?.error||'')))return new Error('Firecrawl credits are exhausted. Add credits or change the Firecrawl plan, then retry.');
  if(status===429)return new Error('Firecrawl rate limit reached. Wait before retrying.');
  return new Error(`Firecrawl API request failed (HTTP ${status}${code?`, ${code}`:''}).`);
}
async function firecrawlRequest(endpoint,payload){
  const key=String(process.env.FIRECRAWL_API_KEY||'').trim();
  if(!key)return Promise.reject(new Error('FIRECRAWL_API_KEY is not configured in the server environment.'));
  let response;try{response=await fetch(`https://api.firecrawl.dev/v2/${endpoint}`,{method:'POST',redirect:'error',signal:AbortSignal.timeout(45000),headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:JSON.stringify(payload)});}catch(error){throw new Error(`Could not reach Firecrawl: ${String(error.message||'network error').slice(0,180)}.`);}
  let data={};try{data=await response.json();}catch{}
  if(!response.ok||data.success===false)throw firecrawlFailure(response.status||500,data);
  return data.data||data;
}
const FIRECRAWL_FIELDS_SCHEMA={type:'object',properties:{title:{type:'string',description:'Title as stated on this page; otherwise empty string.'},provider:{type:'string',description:'Provider name stated on this page; otherwise empty string.'},eligibility:{type:'string',description:'Eligibility copied from this page; do not infer; otherwise empty string.'},category:{type:'string',description:'Opportunity category stated or clearly supported by this page; otherwise empty string.'},description:{type:'string',description:'Brief factual description from this page; do not add claims; otherwise empty string.'},studyLevel:{type:'string',description:'Grade or study level stated on this page; otherwise empty string.'},openingDate:{type:'string',description:'Opening date only if explicitly stated on this page, preferably YYYY-MM-DD; never infer; otherwise empty string.'},closingDate:{type:'string',description:'Closing/deadline date only if explicitly stated on this page, preferably YYYY-MM-DD; never infer; otherwise empty string.'},closingTime:{type:'string',description:'Closing time only if explicitly stated; otherwise empty string.'},applicationLink:{type:'string',description:'Official application link explicitly linked from this page; otherwise empty string.'}},required:['title','provider','eligibility','category','description','studyLevel','openingDate','closingDate','closingTime','applicationLink'],additionalProperties:false};
function firecrawlSearchTerms(category){return ({Bursary:'bursary scholarship funding applications',University:'university applications admissions',College:'college TVET applications',Learnership:'learnership applications',Apprenticeship:'apprenticeship applications',Internship:'internship applications',Certification:'Grade 12 certification skills programme applications'})[category]||'student opportunity applications';}
async function fetchFirecrawlOpportunities(source){
  if(!String(process.env.FIRECRAWL_API_KEY||'').trim())throw new Error('FIRECRAWL_API_KEY is not configured in the server environment.');
  const configured=await publicSourceUrl(source.source_url),root=new URL(configured),allowedHost=root.hostname.toLowerCase().replace(/\.$/,'');
  if(root.pathname!=='/'||root.search||root.hash)throw new Error('Firecrawl source must be an official HTTPS domain root, such as https://university.example/.');
  if(!source.direct_provider)throw new Error('Firecrawl discovery is limited to admin-approved direct provider domains; aggregator domains are not accepted.');
  // Firecrawl Search is restricted to this admin-managed provider-domain allowlist entry.
  const search=await firecrawlRequest('search',{query:`South Africa ${firecrawlSearchTerms(source.category)} current opening closing deadline`,limit:8,sources:[{type:'web'}],includeDomains:[allowedHost],country:'ZA'});
  const candidates=Array.isArray(search.web)?search.web:[],applicationDomains=db.prepare("SELECT source_url FROM opportunity_sources WHERE source_type='firecrawl' AND enabled=1 AND direct_provider=1").all().map(row=>{try{return new URL(row.source_url).hostname.toLowerCase().replace(/\.$/,'');}catch{return '';}});let imported=0,updated=0,duplicates=0,processed=0;
  const insert=db.prepare(`INSERT INTO opportunities(category,title,provider,eligibility,opening_date,deadline,deadline_time,study_level,status,official_url,source_url,last_checked,discovered_at,description,is_sample,created_at,updated_at,duplicate_of,origin,review_reason) VALUES(?,?,?,?,?,?,?,?, 'pending_review',?,?,?,?,?,0,?,?,?,'automatic',?)`);
  const update=db.prepare(`UPDATE opportunities SET category=?,title=?,provider=?,eligibility=?,opening_date=?,deadline=?,deadline_time=?,study_level=?,status=CASE WHEN status IN ('closed','expired','draft') THEN status ELSE 'pending_review' END,official_url=?,source_url=?,last_checked=?,discovered_at=COALESCE(discovered_at,?),description=?,updated_at=?,review_reason=? WHERE id=? AND origin='automatic'`);
  for(const candidate of candidates.slice(0,8)){
    const candidateUrl=String(candidate.url||'').trim();if(!firecrawlDomainAllowed(candidateUrl,allowedHost))continue;
    try{const verified=await publicSourceUrl(candidateUrl);await robotsAllowed(verified);}catch{continue;}
    const extracted=await firecrawlRequest('scrape',{url:candidateUrl,onlyMainContent:true,formats:[{type:'json',schema:FIRECRAWL_FIELDS_SCHEMA}]});
    let raw=extracted.json;if(typeof raw==='string'){try{raw=JSON.parse(raw);}catch{raw={};}}if(!raw||typeof raw!=='object')raw={};
    const sourceLink=String(extracted.metadata?.url||extracted.metadata?.sourceURL||candidateUrl).trim();
    if(!firecrawlDomainAllowed(sourceLink,allowedHost))continue;
    const title=String(raw.title||candidate.title||'').trim().slice(0,180),provider=String(raw.provider||source.provider||'').trim().slice(0,180);
    if(!title)continue;
    const classifiedCategory=discoveredCategory(raw.category,null),category=classifiedCategory||source.category;
    const appRaw=String(raw.applicationLink||'').trim();let appUrl='';if(appRaw){try{const parsed=new URL(appRaw,candidateUrl);if(firecrawlDomainAllowed(parsed.toString(),applicationDomains))appUrl=parsed.toString();}catch{}}
    const openingRaw=String(raw.openingDate||'').trim(),deadlineRaw=String(raw.closingDate||'').trim(),openingDate=feedDate(openingRaw),deadline=feedDate(deadlineRaw),deadlineTime=/^([01]\d|2[0-3]):[0-5]\d$/.test(String(raw.closingTime||''))?String(raw.closingTime):null;
    const eligibility=String(raw.eligibility||'').trim().slice(0,1200),description=String(raw.description||candidate.description||'').trim().slice(0,1800),studyLevel=String(raw.studyLevel||'').trim().slice(0,180),review=[];
    if(!provider)review.push('Provider name was not extracted; verify it from the official source.');
    if(!eligibility)review.push('Eligibility was not stated or extracted; verify it from the official source.');
    if(!description)review.push('Description was not stated or extracted; verify it from the official source.');
    if(!classifiedCategory)review.push('Category was not confidently identified; confirm the configured source category.');
    if(!appRaw)review.push('Application link was not stated; locate and verify the official application page.');else if(!appUrl)review.push('Extracted application link is outside the approved official-domain allowlist and was omitted; verify and add its official domain before use.');
    if(openingRaw&&!openingDate)review.push('Opening date could not be verified in an accepted date format.');
    if(deadlineRaw&&!deadline)review.push('Closing date could not be verified in an accepted date format.');
    if(!deadline)review.push('Deadline not listed or not confidently extracted; verify before publishing.');
    if(openingDate&&deadline&&deadline<openingDate)review.push('Closing date precedes opening date; verify both dates.');
    const reviewText=review.join(' '),checked=sastDate(),stamp=nowIso(),duplicate=likelyDuplicate(title,provider,appUrl);
    if(duplicate){const matched=db.prepare('SELECT id,official_url,origin FROM opportunities WHERE id=?').get(duplicate);if(matched&&appUrl&&normalizeOpportunityUrl(matched.official_url)===normalizeOpportunityUrl(appUrl)&&matched.origin==='automatic'){update.run(category,title,provider,eligibility,openingDate,deadline,deadlineTime,studyLevel,appUrl,sourceLink,checked,stamp,description,stamp,reviewText,duplicate);updated++;}else duplicates++;continue;}
    insert.run(category,title,provider,eligibility,openingDate,deadline,deadlineTime,studyLevel,appUrl,sourceLink,checked,stamp,description,stamp,stamp,null,reviewText);imported++;processed++;
  }
  if(!candidates.length)return {imported,updated,duplicates};
  if(processed===0&&imported===0&&updated===0&&duplicates===0)throw new Error('Firecrawl search returned no candidate pages that passed the official-domain and robots checks.');
  return {imported,updated,duplicates};
}
async function runOpportunityDiscovery(trigger='manual'){
  refreshOpportunityStatuses();
  const started=nowIso(),result=db.prepare('INSERT INTO opportunity_discovery_runs(started_at,trigger) VALUES(?,?)').run(started,trigger),runId=Number(result.lastInsertRowid),sources=db.prepare('SELECT * FROM opportunity_sources WHERE enabled=1 ORDER BY id').all();let imported=0,updated=0,duplicates=0,errors=0;
  for(const source of sources){const attempted=nowIso();try{const counts=await fetchOpportunitySource(source);imported+=counts.imported;updated+=counts.updated;duplicates+=counts.duplicates;db.prepare('UPDATE opportunity_sources SET last_attempted_at=?,last_success_at=?,last_error=NULL,updated_at=? WHERE id=?').run(attempted,nowIso(),nowIso(),source.id);}catch(error){errors++;db.prepare('UPDATE opportunity_sources SET last_attempted_at=?,last_error=?,updated_at=? WHERE id=?').run(attempted,String(error.message||'Source check failed.').slice(0,500),nowIso(),source.id);}}
  db.prepare('UPDATE opportunity_discovery_runs SET finished_at=?,source_count=?,imported_count=?,error_count=? WHERE id=?').run(nowIso(),sources.length,imported,errors,runId);
  return {runId,sourceCount:sources.length,importedCount:imported,updatedCount:updated,duplicateCount:duplicates,errorCount:errors,finishedAt:nowIso()};
}
function runScheduledOpportunityDiscovery(){
  const p=sastParts(),day=new Date(`${p.year}-${p.month}-${p.day}T12:00:00+02:00`).getDay(),days=(process.env.PQ_OPPORTUNITY_RUN_DAYS||'1,4').split(',').map(Number),at=(process.env.PQ_OPPORTUNITY_RUN_TIME||'06:00').split(':'),slot=`${p.year}-${p.month}-${p.day}`;
  if(!days.includes(day)||Number(p.hour)!==Number(at[0])||Number(p.minute)<Number(at[1]))return;
  const state=db.prepare('SELECT last_scheduled_slot FROM opportunity_discovery_state WHERE id=1').get();if(state?.last_scheduled_slot===slot)return;
  db.prepare('UPDATE opportunity_discovery_state SET last_scheduled_slot=? WHERE id=1').run(slot);
  runOpportunityDiscovery('scheduled').catch(error=>console.error('Scheduled opportunity discovery failed:',error.message));
}
function validateOpportunitySource(body){
  const name=field(body,'name',120),provider=field(body,'provider',180),type=field(body,'sourceType',10),sourceUrl=field(body,'sourceUrl',2048),category=field(body,'category',40),termsConfirmed=isTrue(body.termsConfirmed),directProvider=body.directProvider!==false&&body.directProvider!=='false';
  if(!name||!['rss','atom','json','website','firecrawl'].includes(type)||!validHttpsUrl(sourceUrl)||!OPPORTUNITY_CATEGORIES.includes(category)||!termsConfirmed)return {error:'Enter the source details and confirm that the provider permits this automated access.'};
  const host=new URL(sourceUrl).hostname.toLowerCase();if(['localhost','127.0.0.1','::1'].includes(host)||host.endsWith('.local'))return {error:'Local source URLs are not allowed.'};
  if(type==='firecrawl'&&(!directProvider||new URL(sourceUrl).pathname!=='/'||new URL(sourceUrl).search||new URL(sourceUrl).hash))return {error:'Firecrawl requires a direct provider and an official HTTPS domain root without a path or query.'};
  return {value:{name,provider,sourceType:type,sourceUrl,category,enabled:body.enabled!==false&&body.enabled!=='false',termsConfirmed,directProvider}};
}
function opportunitySourceRecord(row){return {id:row.id,name:row.name,provider:row.provider,sourceType:row.source_type,sourceUrl:row.source_url,category:row.category,enabled:Boolean(row.enabled),termsConfirmed:Boolean(row.terms_confirmed),directProvider:Boolean(row.direct_provider),lastAttemptedAt:row.last_attempted_at||'',lastSuccessAt:row.last_success_at||'',lastError:row.last_error||''};}
function opportunityDeadlineInfo(row){
  if(!row.deadline||!validDate(row.deadline))return null;
  const at=Date.parse(`${row.deadline}T${row.deadline_time||'23:59'}:00+02:00`),remaining=at-Date.now();return {at,days:Math.ceil(remaining/86400000)};
}
function refreshOpportunityStatuses(){
  const now=sastParts(),today=`${now.year}-${now.month}-${now.day}`,minute=`${now.hour}:${now.minute}`;
  db.prepare("UPDATE opportunities SET status='expired',updated_at=? WHERE status='published' AND deadline IS NOT NULL AND (deadline<? OR (deadline=? AND COALESCE(deadline_time,'23:59')<=?))").run(nowIso(),today,today,minute);
}
function opportunityReminderWindows(){const parsed=(process.env.PQ_OPPORTUNITY_REMINDER_DAYS||'7,30').split(',').map(Number).filter(n=>Number.isInteger(n)&&n>0&&n<=90);return [...new Set(parsed)].sort((a,b)=>a-b).slice(0,5);}
function parseQuizQuestions(value){
  let questions;try{questions=typeof value==='string'?JSON.parse(value):value;}catch{return null;}
  if(!Array.isArray(questions)||questions.length<1||questions.length>30)return null;
  for(const q of questions){if(!q||typeof q.question!=='string'||q.question.trim().length<3||q.question.length>600||!Array.isArray(q.options)||q.options.length<2||q.options.length>6||q.options.some(x=>typeof x!=='string'||!x.trim()||x.length>240)||!Number.isInteger(q.correctIndex)||q.correctIndex<0||q.correctIndex>=q.options.length)return null;}
  return questions.map(q=>({question:q.question.trim(),options:q.options.map(x=>x.trim()),correctIndex:q.correctIndex}));
}
function validateOnlineQuiz(body){
  const title=field(body,'title',180),topic=field(body,'topic',120),subject=field(body,'subject',40),grade=parseGrade(body.grade),duration=Number(body.durationMinutes),releaseAt=field(body,'releaseAt',40),questions=parseQuizQuestions(body.questions);
  if(!title||!topic||!Number.isInteger(grade)||!subjectAllowed(grade,subject)||!Number.isInteger(duration)||duration<1||duration>180||!releaseAt||Number.isNaN(Date.parse(releaseAt))||!questions)return {error:'Enter a title, topic, valid grade/subject, duration, result release time, and valid multiple-choice questions.'};
  return {value:{title,topic,subject,grade,duration,releaseAt:new Date(releaseAt).toISOString(),questions,status:body.status==='draft'?'draft':'published',isSample:isTrue(body.isSample)}};
}
function quizRecord(row,includeQuestions=true){return {id:row.id,title:row.title,grade:row.grade,subject:row.subject,topic:row.topic,durationMinutes:row.duration_minutes,releaseAt:row.release_at,status:row.status,isSample:Boolean(row.is_sample),questions:includeQuestions?JSON.parse(row.questions_json):undefined};}
function publicLearnerQuiz(row,attempt){const released=Date.parse(row.release_at)<=Date.now();return {...quizRecord(row,false),attempt:attempt?{id:attempt.id,quizId:row.id,startedAt:attempt.started_at,submittedAt:attempt.submitted_at,submitted:Boolean(attempt.submitted_at),resultReleased:Boolean(attempt.submitted_at)&&released,score:Boolean(attempt.submitted_at)&&released?attempt.score:null,total:attempt.total}:null};}
function validMark(body){const learnerId=Number(body.learnerId),grade=parseGrade(body.grade),subject=field(body,'subject',40),testDate=field(body,'testDate',10),score=Number(body.score),maximum=Number(body.maximum),note=field(body,'note',500);if(!Number.isInteger(learnerId)||!Number.isInteger(grade)||!subjectAllowed(grade,subject)||!validDate(testDate)||!Number.isFinite(score)||!Number.isFinite(maximum)||score<0||maximum<=0||score>maximum)return {error:'Enter a learner, grade-appropriate subject, test date, and a score within the maximum.'};return {value:{learnerId,grade,subject,testDate,score,maximum,note}};}
function cookies(req) {
  const result={};
  for(const part of (req.headers.cookie||'').split(';')) { const i=part.indexOf('='); if(i>0)result[part.slice(0,i).trim()]=decodeURIComponent(part.slice(i+1).trim()); }
  return result;
}
function sessionCookie(token,maxAge=SESSION_HOURS*3600) {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${COOKIE_SECURE?'; Secure':''}`;
}
function clearSessionCookie() { return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${COOKIE_SECURE?'; Secure':''}`; }
function ensureSameOrigin(req) {
  const origin=req.headers.origin;
  if(!origin) return false;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}
function expireLearnerIfNeeded(user) {
  if(user.role==='learner' && user.status==='approved' && user.access_end_date && user.access_end_date < todayIso()) {
    db.prepare("UPDATE users SET status='ended',updated_at=? WHERE id=? AND status='approved'").run(nowIso(),user.id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
    recordEvent(null,user.id,'automatic_end_date_reached',{accessEndDate:user.access_end_date});
    user.status='ended';
  }
  return user;
}
function getSessionUser(req) {
  const raw=cookies(req)[COOKIE_NAME];
  if(!raw || raw.length<40) return null;
  const tokenHash=crypto.createHash('sha256').update(raw).digest('hex');
  const row=db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?').get(tokenHash,nowIso());
  return row ? expireLearnerIfNeeded(row) : null;
}
function requireUser(req,res) { const user=getSessionUser(req); if(!user){fail(res,401,'authentication_required','Sign in to continue.');return null;}return user; }
function requireAdmin(req,res) { const user=requireUser(req,res);if(!user)return null;if(user.role!=='admin'){fail(res,403,'forbidden','This area is only available to tutor/admin accounts.');return null;}return user; }
function requireApprovedLearner(req,res) { const user=requireUser(req,res);if(!user)return null;if(user.role!=='learner'){fail(res,403,'forbidden','This area is only available to approved learner accounts.');return null;}if(user.status==='pending'){fail(res,403,'approval_required','Your account is pending tutor approval. Learning materials are not available yet.');return null;}if(user.status==='suspended'){fail(res,403,'account_suspended','Your learner access is suspended. Contact PQ Tutor staff.');return null;}if(user.status==='ended'){fail(res,403,'access_ended','Your learner access has ended. Contact PQ Tutor staff if you think this is a mistake.');return null;}if(user.status!=='approved'||!user.grade||!user.access_end_date){fail(res,403,'approval_required','Your account is not approved for learner access.');return null;}return user; }
function samplePublicPaths(pathname) { return {'/':'index.html','/index.html':'index.html','/styles.css':'styles.css','/app.js':'app.js','/assessments.js':'assessments.js','/pq-tutor-logo.png':'pq-tutor-logo.png'}[pathname]; }
function serveStatic(req,res,url) {
  const name=samplePublicPaths(url.pathname);
  if(!name){res.writeHead(404,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'});res.end('Not found');return;}
  const ext=path.extname(name);
  const type=ext==='.html'?'text/html; charset=utf-8':ext==='.css'?'text/css; charset=utf-8':ext==='.js'?'text/javascript; charset=utf-8':'image/png';
  res.writeHead(200,{'Content-Type':type,'Cache-Control':name==='index.html'?'no-cache':'public, max-age=3600'});
  fs.createReadStream(path.join(ROOT,name)).pipe(res);
}
function storedFilePath(storageName){
  if(typeof storageName!=='string'||!/^[-a-f0-9]{36}\.(pdf|mp4|webm)$/.test(storageName))return null;
  const resolved=path.resolve(UPLOAD_DIR,storageName);
  return resolved.startsWith(path.resolve(UPLOAD_DIR)+path.sep)?resolved:null;
}
function removeStoredFile(storageName){const target=storedFilePath(storageName);if(target)try{fs.unlinkSync(target);}catch(error){if(error.code!=='ENOENT')throw error;}}
function saveUploadedFile(file){
  fs.mkdirSync(UPLOAD_DIR,{recursive:true});
  const ext=path.extname(file.name).toLowerCase(),storageName=`${crypto.randomUUID()}${ext}`,target=storedFilePath(storageName);
  fs.writeFileSync(target,file.buffer,{flag:'wx'});return storageName;
}
function sendProtectedFile(req,res,url,row){
  if(!row||!row.storage_name)return fail(res,404,'file_not_found','This resource has no uploaded file.');
  const filePath=storedFilePath(row.storage_name);
  if(!filePath||!fs.existsSync(filePath))return fail(res,404,'file_not_found','The resource file is unavailable.');
  const stat=fs.statSync(filePath),range=req.headers.range;
  const ascii=(row.file_name||'resource').replace(/[^\x20-\x7E]/g,'_').replace(/["\\]/g,'_');
  const disposition=url.searchParams.get('download')==='1'?'attachment':'inline';
  const headers={'Content-Type':row.mime_type||'application/octet-stream','Content-Disposition':`${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(row.file_name||'resource')}`,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Accept-Ranges':'bytes'};
  let start=0,end=stat.size-1,status=200;
  if(range){
    const match=range.match(/^bytes=(\d*)-(\d*)$/);
    if(!match||(!match[1]&&!match[2]))return fail(res,416,'invalid_range','Only one byte range can be requested.',{'Content-Range':`bytes */${stat.size}`});
    if(!match[1]){const suffix=Number(match[2]);start=Math.max(0,stat.size-suffix);}else start=Number(match[1]);
    if(match[2]&&match[1])end=Number(match[2]);
    if(start>=stat.size||end<start)return fail(res,416,'invalid_range','The requested range is unavailable.',{'Content-Range':`bytes */${stat.size}`});
    end=Math.min(end,stat.size-1);status=206;headers['Content-Range']=`bytes ${start}-${end}/${stat.size}`;
  }
  headers['Content-Length']=String(end-start+1);res.writeHead(status,headers);
  if(req.method==='HEAD'){res.end();return;}
  fs.createReadStream(filePath,{start,end}).pipe(res);
}

async function handleApi(req,res,url) {
  const method=req.method;
  if(['POST','PATCH','PUT','DELETE'].includes(method) && !ensureSameOrigin(req)) return fail(res,403,'origin_rejected','This request origin is not allowed.');
  if(method==='GET'&&url.pathname==='/api/me'){
    const user=getSessionUser(req);
    if(!user)return json(res,200,{authenticated:false});
    return json(res,200,{authenticated:true,user:cleanUser(user)});
  }
  if(method==='GET'&&url.pathname==='/api/setup-status'){
    const available=db.prepare("SELECT 1 AS exists_flag FROM users WHERE role='admin' LIMIT 1").get()===undefined;
    return json(res,200,{initialAdminSetupAvailable:available});
  }
  if(method==='POST'&&url.pathname==='/api/initial-admin'){
    if(!rateLimit(req,'initial-admin',4,60*60*1000))return fail(res,429,'rate_limited','Too many setup attempts. Try again later.');
    const body=await readBody(req);
    const name=typeof body.name==='string'?body.name.trim():'';
    const email=typeof body.email==='string'?body.email.trim().toLowerCase():'';
    const password=body.password;
    if(!name||name.length>80)return fail(res,400,'invalid_name','Enter a name using 1 to 80 characters.');
    if(!validEmail(email))return fail(res,400,'invalid_email','Enter a valid email address.');
    if(typeof password!=='string'||password.length<14||password.length>128)return fail(res,400,'invalid_password','Use a password between 14 and 128 characters.');
    const encoded=await hashPassword(password);
    let user;
    try{
      db.exec('BEGIN IMMEDIATE');
      if(db.prepare("SELECT 1 FROM users WHERE role='admin' LIMIT 1").get()){
        db.exec('ROLLBACK');
        return fail(res,409,'admin_setup_closed','The initial admin account has already been created. Sign in instead.');
      }
      const stamp=nowIso();
      const result=db.prepare("INSERT INTO users(display_name,email,password_hash,role,status,grade,access_end_date,created_at,updated_at) VALUES(?,?,?,'admin','approved',NULL,NULL,?,?)").run(name,email,encoded,stamp,stamp);
      user=db.prepare('SELECT * FROM users WHERE id=?').get(Number(result.lastInsertRowid));
      recordEvent(user.id,user.id,'admin_account_created');
      db.exec('COMMIT');
    }catch(error){try{db.exec('ROLLBACK')}catch{}if(String(error.message).includes('UNIQUE'))return fail(res,409,'email_in_use','An account with that email already exists.');throw error;}
    const token=crypto.randomBytes(32).toString('base64url'),tokenHash=crypto.createHash('sha256').update(token).digest('hex');
    const expiresAt=new Date(Date.now()+SESSION_HOURS*3600*1000).toISOString();
    db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)').run(tokenHash,user.id,expiresAt,nowIso());
    return json(res,201,{created:true,authenticated:true,user:cleanUser(user)},{'Set-Cookie':sessionCookie(token),'Cache-Control':'no-store'});
  }
  if(method==='POST'&&url.pathname==='/api/password-reset/request'){
    if(!rateLimit(req,'password-reset-request',8,15*60*1000))return fail(res,429,'rate_limited','Too many reset requests. Please wait before trying again.');
    if(!RESET_PREVIEW_AVAILABLE&&EMAIL_PROVIDER!=='resend')return fail(res,503,'password_reset_unavailable','Email password recovery is not configured yet. Please contact your tutor/admin.');
    if(EMAIL_PROVIDER==='resend'&&(!RESEND_API_KEY||!EMAIL_FROM))return fail(res,503,'password_reset_unavailable','Email password recovery is not configured yet. Please contact your tutor/admin.');
    const body=await readBody(req),email=typeof body.email==='string'?body.email.trim().toLowerCase():'';
    if(!validEmail(email))return fail(res,400,'invalid_email','Enter the email address registered to your learner account.');
    const generic={accepted:true,message:'If a learner account matches that email, a reset code has been sent. The code expires in 10 minutes.'};
    const user=db.prepare("SELECT id,email FROM users WHERE email=? AND role='learner'").get(email);
    if(!user)return json(res,200,generic);
    const stamp=nowIso();
    const code=String(crypto.randomInt(0,1000000)).padStart(6,'0');
    const codeHash=await hashPassword(code),expiresAt=new Date(Date.now()+10*60*1000).toISOString();
    try{
      db.exec('BEGIN IMMEDIATE');
      const existing=db.prepare('SELECT created_at FROM password_reset_codes WHERE user_id=?').get(user.id);
      if(existing&&Date.now()-Date.parse(existing.created_at)<60*1000){db.exec('ROLLBACK');return json(res,200,generic);}
      db.prepare('INSERT INTO password_reset_codes(user_id,code_hash,expires_at,attempts,created_at,used_at) VALUES(?,?,?,0,?,NULL) ON CONFLICT(user_id) DO UPDATE SET code_hash=excluded.code_hash,expires_at=excluded.expires_at,attempts=0,created_at=excluded.created_at,used_at=NULL').run(user.id,codeHash,expiresAt,stamp);
      db.exec('COMMIT');
    }catch(error){try{db.exec('ROLLBACK')}catch{}throw error;}
    try{
      const delivery=await deliverPasswordResetCode(email,code);
      if(delivery==='preview')return json(res,200,{...generic,previewCode:code,previewOnly:true});
      return json(res,200,generic);
    }catch(error){
      db.prepare('DELETE FROM password_reset_codes WHERE user_id=? AND created_at=?').run(user.id,stamp);
      console.error('Password reset email delivery failed:',error.message);
      return json(res,200,generic);
    }
  }
  if(method==='POST'&&url.pathname==='/api/password-reset/confirm'){
    if(!rateLimit(req,'password-reset-confirm',20,15*60*1000))return fail(res,429,'rate_limited','Too many reset attempts. Request a new code later.');
    const body=await readBody(req),email=typeof body.email==='string'?body.email.trim().toLowerCase():'',code=typeof body.code==='string'?body.code.trim():'',password=body.password;
    if(!validEmail(email)||!/^\d{6}$/.test(code)||typeof password!=='string'||password.length<10||password.length>128)return fail(res,400,'invalid_reset','Check the email, six-digit code, and new password.');
    const user=db.prepare("SELECT id FROM users WHERE email=? AND role='learner'").get(email);
    const reset=user?db.prepare('SELECT * FROM password_reset_codes WHERE user_id=?').get(user.id):null;
    const valid=!!reset&&!reset.used_at&&reset.attempts<5&&reset.expires_at>nowIso()&&await verifyPassword(code,reset.code_hash);
    if(!valid){if(reset&&!reset.used_at&&reset.attempts<5)db.prepare('UPDATE password_reset_codes SET attempts=attempts+1 WHERE user_id=?').run(user.id);return fail(res,400,'invalid_reset','That reset code is invalid or expired. Request a new code and try again.');}
    const passwordHash=await hashPassword(password),stamp=nowIso();
    try{
      db.exec('BEGIN IMMEDIATE');
      const current=db.prepare('SELECT * FROM password_reset_codes WHERE user_id=?').get(user.id);
      if(!current||current.used_at||current.attempts>=5||current.expires_at<=stamp){db.exec('ROLLBACK');return fail(res,400,'invalid_reset','That reset code is invalid or expired. Request a new code and try again.');}
      if(current.code_hash!==reset.code_hash){db.exec('ROLLBACK');return fail(res,400,'invalid_reset','That reset code is invalid or expired. Request a new code and try again.');}
      db.prepare('UPDATE users SET password_hash=?,updated_at=? WHERE id=?').run(passwordHash,stamp,user.id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
      db.prepare('UPDATE password_reset_codes SET used_at=? WHERE user_id=?').run(stamp,user.id);
      recordEvent(null,user.id,'password_reset_by_learner');
      db.exec('COMMIT');
    }catch(error){try{db.exec('ROLLBACK')}catch{}throw error;}
    return json(res,200,{reset:true,message:'Your password has been changed. Sign in with your new password.'});
  }
  if(method==='POST'&&url.pathname==='/api/register'){
    if(!rateLimit(req,'register',8,60*60*1000))return fail(res,429,'rate_limited','Too many registration attempts. Try again later.');
    const body=await readBody(req);
    const name=typeof body.name==='string'?body.name.trim():'';
    const email=typeof body.email==='string'?body.email.trim().toLowerCase():'';
    const password=body.password;
    if(!name||name.length>80)return fail(res,400,'invalid_name','Enter a name using 1 to 80 characters.');
    if(!validEmail(email))return fail(res,400,'invalid_email','Enter a valid email address.');
    if(typeof password!=='string'||password.length<10||password.length>128)return fail(res,400,'invalid_password','Use a password between 10 and 128 characters.');
    const encoded=await hashPassword(password), stamp=nowIso();
    try {
      const result=db.prepare("INSERT INTO users(display_name,email,password_hash,role,status,grade,access_end_date,created_at,updated_at) VALUES(?,? ,?,'learner','pending',NULL,NULL,?,?)").run(name,email,encoded,stamp,stamp);
      recordEvent(null,Number(result.lastInsertRowid),'registered');
      return json(res,201,{created:true,status:'pending',message:'Your account is pending tutor approval. You cannot access learner materials yet.'});
    } catch(e) { if(String(e.message).includes('UNIQUE'))return fail(res,409,'email_in_use','An account with that email already exists.');throw e; }
  }
  if(method==='POST'&&url.pathname==='/api/login'){
    if(!rateLimit(req,'login',12,15*60*1000))return fail(res,429,'rate_limited','Too many sign-in attempts. Try again later.');
    const body=await readBody(req), email=typeof body.email==='string'?body.email.trim().toLowerCase():'';
    const password=typeof body.password==='string'?body.password:'';
    if(email.length>254||password.length>128)return fail(res,400,'invalid_credentials','Check the email and password and try again.');
    const user=db.prepare('SELECT * FROM users WHERE email=?').get(email);
    const ok=await verifyPassword(password,user?.password_hash||dummyHash);
    if(!user||!ok)return fail(res,401,'invalid_credentials','Check the email and password and try again.');
    expireLearnerIfNeeded(user);
    if(user.status==='suspended')return fail(res,403,'account_suspended','This account is suspended. Contact PQ Tutor staff.');
    if(user.status==='ended')return fail(res,403,'access_ended','Learner access has ended. Contact PQ Tutor staff if you think this is a mistake.');
    const token=crypto.randomBytes(32).toString('base64url'), tokenHash=crypto.createHash('sha256').update(token).digest('hex');
    const expiresAt=new Date(Date.now()+SESSION_HOURS*3600*1000).toISOString();
    db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)').run(tokenHash,user.id,expiresAt,nowIso());
    json(res,200,{authenticated:true,user:cleanUser(user)},{'Set-Cookie':sessionCookie(token),'Cache-Control':'no-store'});
    return;
  }
  if(method==='POST'&&url.pathname==='/api/logout'){
    const token=cookies(req)[COOKIE_NAME];if(token)db.prepare('DELETE FROM sessions WHERE token_hash=?').run(crypto.createHash('sha256').update(token).digest('hex'));
    return json(res,200,{loggedOut:true},{'Set-Cookie':clearSessionCookie()});
  }
  if(method==='GET'&&url.pathname==='/api/public/schedules'){
    const rows=db.prepare('SELECT id,day,time,focus,format,grade_min,grade_max,is_sample FROM schedules ORDER BY CASE day WHEN \'Monday\' THEN 1 WHEN \'Tuesday\' THEN 2 WHEN \'Wednesday\' THEN 3 WHEN \'Thursday\' THEN 4 WHEN \'Friday\' THEN 5 WHEN \'Saturday\' THEN 6 ELSE 7 END,time,grade_min').all();
    return json(res,200,{schedules:rows.map(scheduleRecord)});
  }
  if(method==='GET'&&url.pathname==='/api/public/updates'){
    const rows=db.prepare("SELECT id,title,body,grade,audience,status,is_sample,created_at,updated_at FROM notices WHERE status='published' ORDER BY created_at DESC").all();
    return json(res,200,{updates:rows.map(noticeRecord)});
  }
  if(method==='GET'&&url.pathname==='/api/public/opportunities'){
    refreshOpportunityStatuses();
    const rows=db.prepare("SELECT * FROM opportunities WHERE status='published' ORDER BY category,title").all().filter(row=>{const d=opportunityDeadlineInfo(row);return !d||d.at>=Date.now();});
    return json(res,200,{opportunities:rows.map(publicOpportunityRow)});
  }
  if(method==='GET'&&url.pathname==='/api/public/opportunities/closing-soon'){
    refreshOpportunityStatuses();
    const windows=opportunityReminderWindows(),max=windows.at(-1)||30;
    const rows=db.prepare("SELECT * FROM opportunities WHERE status='published' AND deadline IS NOT NULL AND deadline<>'' ORDER BY deadline,deadline_time,title").all().map(row=>({row,deadlineInfo:opportunityDeadlineInfo(row)})).filter(x=>x.deadlineInfo&&x.deadlineInfo.at>=Date.now()&&x.deadlineInfo.days<=max).map(x=>({...publicOpportunityRow(x.row),daysRemaining:x.deadlineInfo.days,reminderWindow:windows.find(w=>x.deadlineInfo.days<=w)||max}));
    return json(res,200,{opportunities:rows,reminderWindows:windows,timeZone:'Africa/Johannesburg'});
  }
  if(method==='POST'&&url.pathname==='/api/public/parent-feedback'){
    if(!rateLimitAnonymousFeedback())return fail(res,429,'feedback_rate_limited','The anonymous feedback form has reached its short-term submission limit. Please try again later.');
    const body=await readBody(req),category=field(body,'category',40),message=field(body,'message',3000);
    if(!['Request','Complaint','Other'].includes(category)||message.length<10)return fail(res,400,'invalid_feedback','Choose a category and write at least 10 characters.');
    db.prepare("INSERT INTO anonymous_feedback(category,message,status,created_at) VALUES(?,?,'new',?)").run(category,message,nowIso());
    return json(res,201,{submitted:true,message:'Your anonymous message was received. It contains no sender details.'});
  }
  if(method==='GET'&&url.pathname==='/api/learner/data'){
    const user=requireApprovedLearner(req,res);if(!user)return;
    const resourceRows=db.prepare("SELECT * FROM resources WHERE status='published' AND grade=? AND subject IN ('Mathematics','Physical Sciences') ORDER BY subject,topic,title").all(user.grade);
    const resources=resourceRows.map(resourceRecord);
    const noticeRows=db.prepare("SELECT id,title,body,grade,audience,status,is_sample,created_at,updated_at FROM notices WHERE status='published' AND (grade IS NULL OR grade=?) ORDER BY created_at DESC").all(user.grade);
    const notices=noticeRows.map(noticeRecord);
    const schedules=db.prepare('SELECT id,day,time,focus,format,grade_min,grade_max,is_sample FROM schedules WHERE grade_min<=? AND grade_max>=? ORDER BY CASE day WHEN \'Monday\' THEN 1 WHEN \'Tuesday\' THEN 2 WHEN \'Wednesday\' THEN 3 WHEN \'Thursday\' THEN 4 WHEN \'Friday\' THEN 5 WHEN \'Saturday\' THEN 6 ELSE 7 END,time').all(user.grade,user.grade).map(scheduleRecord);
    const rows=db.prepare('SELECT id,title,subject,questions_json FROM quizzes WHERE grade IS NULL OR grade=? ORDER BY id').all(user.grade);
    const quizzes=rows.map(q=>({id:q.id,title:q.title,subject:q.subject,questions:JSON.parse(q.questions_json).map(({question,options})=>({question,options}))}));
    const assessments=db.prepare("SELECT q.*,a.id AS attempt_id,a.started_at AS attempt_started_at,a.submitted_at AS attempt_submitted_at,a.score AS attempt_score,a.total AS attempt_total FROM online_quizzes q LEFT JOIN quiz_attempts a ON a.quiz_id=q.id AND a.learner_id=? WHERE q.status='published' AND q.grade=? ORDER BY q.created_at DESC").all(user.id,user.grade).map(row=>publicLearnerQuiz(row,row.attempt_id?{id:row.attempt_id,started_at:row.attempt_started_at,submitted_at:row.attempt_submitted_at,score:row.attempt_score,total:row.attempt_total}:null));
    return json(res,200,{user:{name:user.display_name,grade:user.grade,accessEndDate:user.access_end_date},resources,notices,schedules,quizzes,assessments});
  }
  if(method==='POST'&&url.pathname==='/api/learner/quizzes'){
    const user=requireApprovedLearner(req,res);if(!user)return;const body=await readBody(req),quizId=Number(body.quizId);
    const quiz=db.prepare("SELECT * FROM online_quizzes WHERE id=? AND status='published' AND grade=?").get(quizId,user.grade);if(!quiz)return fail(res,404,'quiz_not_found','That quiz is not available for your grade.');
    const previous=db.prepare('SELECT id,submitted_at FROM quiz_attempts WHERE quiz_id=? AND learner_id=?').get(quizId,user.id);if(previous)return fail(res,409,'attempt_exists','This quiz attempt has already been started.');
    const result=db.prepare('INSERT INTO quiz_attempts(quiz_id,learner_id,total,started_at) VALUES(?,?,?,?)').run(quiz.id,user.id,JSON.parse(quiz.questions_json).length,nowIso());
    return json(res,201,{attempt:{id:Number(result.lastInsertRowid),quizId:quiz.id,title:quiz.title,durationMinutes:quiz.duration_minutes,startedAt:nowIso(),questions:JSON.parse(quiz.questions_json).map(({question,options})=>({question,options}))}});
  }
  const learnerAttemptMatch=url.pathname.match(/^\/api\/learner\/quiz-attempts\/(\d+)$/);
  if(learnerAttemptMatch&&method==='GET'){
    const user=requireApprovedLearner(req,res);if(!user)return;const attemptId=Number(learnerAttemptMatch[1]),attempt=db.prepare('SELECT a.*,q.questions_json,q.duration_minutes,q.title FROM quiz_attempts a JOIN online_quizzes q ON q.id=a.quiz_id WHERE a.id=? AND a.learner_id=?').get(attemptId,user.id);
    if(!attempt)return fail(res,404,'attempt_not_found','Quiz attempt not found.');if(attempt.submitted_at)return fail(res,409,'attempt_submitted','This quiz has already been submitted.');
    const remaining=Math.max(0,Math.ceil((Date.parse(attempt.started_at)+attempt.duration_minutes*60*1000-Date.now())/1000));if(!remaining){const questions=JSON.parse(attempt.questions_json),answers=JSON.parse(attempt.answers_json);const score=answers.reduce((sum,a,i)=>sum+(a!==null&&a===questions[i]?.correctIndex?1:0),0);db.prepare('UPDATE quiz_attempts SET score=?,submitted_at=? WHERE id=?').run(score,nowIso(),attemptId);return fail(res,410,'attempt_expired','The timed attempt has expired and was closed.');}
    return json(res,200,{attempt:{id:attempt.id,quizId:attempt.quiz_id,title:attempt.title,durationMinutes:attempt.duration_minutes,remainingSeconds:remaining,answers:JSON.parse(attempt.answers_json),questions:JSON.parse(attempt.questions_json).map(({question,options})=>({question,options}))}});
  }
  const learnerAttemptDraft=url.pathname.match(/^\/api\/learner\/quiz-attempts\/(\d+)\/draft$/);
  if(learnerAttemptDraft&&method==='PATCH'){
    const user=requireApprovedLearner(req,res);if(!user)return;const attemptId=Number(learnerAttemptDraft[1]),attempt=db.prepare('SELECT a.*,q.questions_json,q.duration_minutes FROM quiz_attempts a JOIN online_quizzes q ON q.id=a.quiz_id WHERE a.id=? AND a.learner_id=?').get(attemptId,user.id);
    if(!attempt)return fail(res,404,'attempt_not_found','Quiz attempt not found.');if(attempt.submitted_at)return fail(res,409,'attempt_submitted','This quiz has already been submitted.');
    if(Date.now()-Date.parse(attempt.started_at)>=attempt.duration_minutes*60*1000)return fail(res,409,'attempt_expired','Time is up. Submit the attempt to close it.');
    const questions=JSON.parse(attempt.questions_json),answers=(await readBody(req)).answers;if(!Array.isArray(answers)||answers.length!==questions.length||answers.some((a,i)=>a!==null&&(!Number.isInteger(a)||a<0||a>=questions[i].options.length)))return fail(res,400,'invalid_answers','Save one selected option per question, or leave it blank.');
    db.prepare('UPDATE quiz_attempts SET answers_json=? WHERE id=?').run(JSON.stringify(answers),attemptId);return json(res,200,{saved:true});
  }
  const learnerSubmitMatch=url.pathname.match(/^\/api\/learner\/quiz-attempts\/(\d+)\/submit$/);
  if(method==='POST'&&learnerSubmitMatch){
    const user=requireApprovedLearner(req,res);if(!user)return;const attemptId=Number(learnerSubmitMatch[1]),attempt=db.prepare('SELECT a.*,q.questions_json,q.duration_minutes,q.grade,q.status AS quiz_status FROM quiz_attempts a JOIN online_quizzes q ON q.id=a.quiz_id WHERE a.id=? AND a.learner_id=?').get(attemptId,user.id);
    if(!attempt)return fail(res,404,'attempt_not_found','Quiz attempt not found.');if(attempt.submitted_at)return fail(res,409,'attempt_submitted','This quiz has already been submitted.');
    const questions=JSON.parse(attempt.questions_json),answers=(await readBody(req)).answers;
    if(!Array.isArray(answers)||answers.length!==questions.length||answers.some((a,i)=>a!==null&&(!Number.isInteger(a)||a<0||a>=questions[i].options.length)))return fail(res,400,'invalid_answers','Submit one selected option for each question or leave it blank.');
    const submittedAt=nowIso();if(Date.now()-Date.parse(attempt.started_at)>attempt.duration_minutes*60*1000){const saved=JSON.parse(attempt.answers_json),expiredScore=saved.reduce((sum,a,i)=>sum+(a!==null&&a===questions[i]?.correctIndex?1:0),0);db.prepare('UPDATE quiz_attempts SET score=?,submitted_at=? WHERE id=?').run(expiredScore,submittedAt,attemptId);return fail(res,409,'attempt_expired','Time is up. The attempt was closed. Results appear after the teacher release time.');}
    const score=answers.reduce((sum,answer,i)=>sum+(answer===questions[i].correctIndex?1:0),0);
    db.prepare('UPDATE quiz_attempts SET answers_json=?,score=?,submitted_at=? WHERE id=?').run(JSON.stringify(answers),score,submittedAt,attemptId);
    return json(res,200,{submitted:true,scoreVisible:false,message:'Your attempt was submitted. Your result will appear after the teacher release time.'});
  }
  if(method==='GET'&&url.pathname==='/api/learner/quiz-results'){
    const user=requireApprovedLearner(req,res);if(!user)return;
    const rows=db.prepare('SELECT a.id,a.score,a.total,a.submitted_at,q.title,q.subject,q.topic,q.release_at FROM quiz_attempts a JOIN online_quizzes q ON q.id=a.quiz_id WHERE a.learner_id=? AND a.submitted_at IS NOT NULL ORDER BY a.submitted_at DESC').all(user.id);
    return json(res,200,{results:rows.filter(r=>Date.parse(r.release_at)<=Date.now()).map(r=>({id:r.id,title:r.title,subject:r.subject,topic:r.topic,score:r.score,total:r.total,submittedAt:r.submitted_at}))});
  }
  const learnerFileMatch=url.pathname.match(/^\/api\/learner\/resources\/(\d+)\/file$/);
  if(method==='GET'&&learnerFileMatch){
    const user=requireApprovedLearner(req,res);if(!user)return;
    const resource=db.prepare("SELECT * FROM resources WHERE id=? AND status='published' AND grade=? AND subject IN ('Mathematics','Physical Sciences')").get(Number(learnerFileMatch[1]),user.grade);
    if(!resource)return fail(res,404,'resource_not_found','That resource is not available for your grade.');
    return sendProtectedFile(req,res,url,resource);
  }
  const adminResourceFileMatch=url.pathname.match(/^\/api\/admin\/resources\/(\d+)\/file$/);
  if(method==='GET'&&adminResourceFileMatch){
    const admin=requireAdmin(req,res);if(!admin)return;
    const resource=db.prepare('SELECT * FROM resources WHERE id=?').get(Number(adminResourceFileMatch[1]));
    if(!resource)return fail(res,404,'resource_not_found','Resource not found.');
    return sendProtectedFile(req,res,url,resource);
  }
  if(method==='GET'&&url.pathname==='/api/admin/resources'){
    const admin=requireAdmin(req,res);if(!admin)return;
    return json(res,200,{resources:db.prepare('SELECT * FROM resources ORDER BY grade,subject,topic,title').all().map(resourceRecord)});
  }
  if(method==='POST'&&url.pathname==='/api/admin/resources'){
    const admin=requireAdmin(req,res);if(!admin)return;
    const {fields,files}=await readMultipart(req),file=files.file||null,validated=validateResource(fields,file);
    if(validated.error)return fail(res,400,'invalid_resource',validated.error);
    let storageName=null;try{
      if(file)storageName=saveUploadedFile(file);
      const v=validated.value,stamp=nowIso();
      const result=db.prepare('INSERT INTO resources(title,subject,summary,grade,content,created_at,topic,kind,status,is_sample,external_url,file_name,storage_name,mime_type,file_size,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(v.title,v.subject,v.summary,v.grade,v.content||v.summary,stamp,v.topic,v.kind,v.status,v.isSample?1:0,v.externalUrl||null,file?.name||null,storageName,file?.mime||null,file?.buffer.length||null,stamp);
      recordEvent(admin.id,admin.id,'resource_created',{resourceId:Number(result.lastInsertRowid),grade:v.grade,subject:v.subject});
      return json(res,201,{resource:resourceRecord(db.prepare('SELECT * FROM resources WHERE id=?').get(Number(result.lastInsertRowid)))});
    }catch(error){if(storageName)removeStoredFile(storageName);throw error;}
  }
  const adminResourceMatch=url.pathname.match(/^\/api\/admin\/resources\/(\d+)$/);
  if(adminResourceMatch&&['PATCH','DELETE'].includes(method)){
    const admin=requireAdmin(req,res);if(!admin)return;
    const id=Number(adminResourceMatch[1]),current=db.prepare('SELECT * FROM resources WHERE id=?').get(id);
    if(!current)return fail(res,404,'resource_not_found','Resource not found.');
    if(method==='DELETE'){
      db.prepare('DELETE FROM resources WHERE id=?').run(id);if(current.storage_name)removeStoredFile(current.storage_name);
      recordEvent(admin.id,admin.id,'resource_deleted',{resourceId:id});return json(res,200,{deleted:true});
    }
    const {fields,files}=await readMultipart(req),newFile=files.file||null,removeFile=fields.removeFile==='true'||fields.removeFile==='on';
    const retained=!newFile&&!removeFile&&Boolean(current.storage_name);
    const fileForValidation=newFile||(retained?{name:current.file_name,mime:current.mime_type,buffer:{length:current.file_size||0}}:null);
    const validated=validateResource(fields,fileForValidation);if(validated.error)return fail(res,400,'invalid_resource',validated.error);
    let newStorage=null;try{
      if(newFile)newStorage=saveUploadedFile(newFile);
      const v=validated.value,stamp=nowIso(),storage=newFile?newStorage:retained?current.storage_name:null;
      db.prepare('UPDATE resources SET title=?,subject=?,summary=?,grade=?,content=?,topic=?,kind=?,status=?,is_sample=?,external_url=?,file_name=?,storage_name=?,mime_type=?,file_size=?,updated_at=? WHERE id=?').run(v.title,v.subject,v.summary,v.grade,v.content||v.summary,v.topic,v.kind,v.status,v.isSample?1:0,v.externalUrl||null,newFile?newFile.name:retained?current.file_name:null,storage,newFile?newFile.mime:retained?current.mime_type:null,newFile?newFile.buffer.length:retained?current.file_size:null,stamp,id);
      if(current.storage_name&&current.storage_name!==storage)removeStoredFile(current.storage_name);
      recordEvent(admin.id,admin.id,'resource_updated',{resourceId:id,grade:v.grade,subject:v.subject});
      return json(res,200,{resource:resourceRecord(db.prepare('SELECT * FROM resources WHERE id=?').get(id))});
    }catch(error){if(newStorage)removeStoredFile(newStorage);throw error;}
  }
  if(method==='GET'&&url.pathname==='/api/admin/schedules'){
    const admin=requireAdmin(req,res);if(!admin)return;
    return json(res,200,{schedules:db.prepare('SELECT * FROM schedules ORDER BY id').all().map(scheduleRecord)});
  }
  if(method==='POST'&&url.pathname==='/api/admin/schedules'){
    const admin=requireAdmin(req,res);if(!admin)return;
    const body=await readBody(req),v=validateSchedule(body);if(v.error)return fail(res,400,'invalid_schedule',v.error);
    const s=v.value,result=db.prepare('INSERT INTO schedules(day,time,focus,format,grade_min,grade_max,is_sample) VALUES(?,?,?,?,?,?,?)').run(s.day,s.time,s.focus,s.format,s.gradeMin,s.gradeMax,s.isSample?1:0);
    recordEvent(admin.id,admin.id,'schedule_created',{scheduleId:Number(result.lastInsertRowid)});return json(res,201,{schedule:scheduleRecord(db.prepare('SELECT * FROM schedules WHERE id=?').get(Number(result.lastInsertRowid)))});
  }
  const adminScheduleMatch=url.pathname.match(/^\/api\/admin\/schedules\/(\d+)$/);
  if(adminScheduleMatch&&['PATCH','DELETE'].includes(method)){
    const admin=requireAdmin(req,res);if(!admin)return;
    const id=Number(adminScheduleMatch[1]),current=db.prepare('SELECT * FROM schedules WHERE id=?').get(id);if(!current)return fail(res,404,'schedule_not_found','Schedule not found.');
    if(method==='DELETE'){db.prepare('DELETE FROM schedules WHERE id=?').run(id);recordEvent(admin.id,admin.id,'schedule_deleted',{scheduleId:id});return json(res,200,{deleted:true});}
    const v=validateSchedule(await readBody(req));if(v.error)return fail(res,400,'invalid_schedule',v.error);const s=v.value;
    db.prepare('UPDATE schedules SET day=?,time=?,focus=?,format=?,grade_min=?,grade_max=?,is_sample=? WHERE id=?').run(s.day,s.time,s.focus,s.format,s.gradeMin,s.gradeMax,s.isSample?1:0,id);
    recordEvent(admin.id,admin.id,'schedule_updated',{scheduleId:id});return json(res,200,{schedule:scheduleRecord(db.prepare('SELECT * FROM schedules WHERE id=?').get(id))});
  }
  if(method==='GET'&&url.pathname==='/api/admin/updates'){
    const admin=requireAdmin(req,res);if(!admin)return;
    return json(res,200,{updates:db.prepare('SELECT id,title,body,grade,audience,status,is_sample,created_at,updated_at FROM notices ORDER BY created_at DESC').all().map(noticeRecord)});
  }
  if(method==='POST'&&url.pathname==='/api/admin/updates'){
    const admin=requireAdmin(req,res);if(!admin)return;
    const v=validateNotice(await readBody(req));if(v.error)return fail(res,400,'invalid_update',v.error);const n=v.value,stamp=nowIso();
    const result=db.prepare('INSERT INTO notices(title,body,grade,created_at,audience,status,is_sample,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(n.title,n.body,n.grade,stamp,n.audience,n.status,n.isSample?1:0,stamp);
    recordEvent(admin.id,admin.id,'update_created',{updateId:Number(result.lastInsertRowid)});return json(res,201,{update:noticeRecord(db.prepare('SELECT id,title,body,grade,audience,status,is_sample,created_at,updated_at FROM notices WHERE id=?').get(Number(result.lastInsertRowid)))});
  }
  const adminUpdateMatch=url.pathname.match(/^\/api\/admin\/updates\/(\d+)(?:\/(email-preview))?$/);
  if(adminUpdateMatch&&method==='POST'&&adminUpdateMatch[2]==='email-preview'){
    const admin=requireAdmin(req,res);if(!admin)return;
    const row=db.prepare('SELECT id,title,body,grade,status FROM notices WHERE id=?').get(Number(adminUpdateMatch[1]));if(!row)return fail(res,404,'update_not_found','Update not found.');
    const preview={mode:'preview_only',sent:false,recipientGroup:'Learners and parents',gradeTarget:row.grade?`Grade ${row.grade}`:'All grades',subject:`PQ Tutor update: ${row.title}`,body:row.body,note:'Preview generated locally. No email addresses were selected and no message was sent.'};
    db.prepare('INSERT INTO email_previews(notice_id,actor_id,preview_json,created_at) VALUES(?,?,?,?)').run(row.id,admin.id,JSON.stringify(preview),nowIso());
    return json(res,200,{preview});
  }
  if(adminUpdateMatch&&['PATCH','DELETE'].includes(method)&&!adminUpdateMatch[2]){
    const admin=requireAdmin(req,res);if(!admin)return;const id=Number(adminUpdateMatch[1]),current=db.prepare('SELECT id FROM notices WHERE id=?').get(id);if(!current)return fail(res,404,'update_not_found','Update not found.');
    if(method==='DELETE'){db.prepare('DELETE FROM notices WHERE id=?').run(id);recordEvent(admin.id,admin.id,'update_deleted',{updateId:id});return json(res,200,{deleted:true});}
    const v=validateNotice(await readBody(req));if(v.error)return fail(res,400,'invalid_update',v.error);const n=v.value;
    db.prepare('UPDATE notices SET title=?,body=?,grade=?,audience=?,status=?,is_sample=?,updated_at=? WHERE id=?').run(n.title,n.body,n.grade,n.audience,n.status,n.isSample?1:0,nowIso(),id);
    recordEvent(admin.id,admin.id,'update_updated',{updateId:id});return json(res,200,{update:noticeRecord(db.prepare('SELECT id,title,body,grade,audience,status,is_sample,created_at,updated_at FROM notices WHERE id=?').get(id))});
  }
  if(method==='GET'&&url.pathname==='/api/admin/opportunities'){
    const admin=requireAdmin(req,res);if(!admin)return;refreshOpportunityStatuses();
    return json(res,200,{opportunities:db.prepare("SELECT * FROM opportunities ORDER BY CASE status WHEN 'pending_review' THEN 0 WHEN 'draft' THEN 1 WHEN 'published' THEN 2 ELSE 3 END,deadline,title").all().map(opportunityRecord)});
  }
  if(method==='POST'&&url.pathname==='/api/admin/opportunities'){
    const admin=requireAdmin(req,res);if(!admin)return;const v=validateOpportunity(await readBody(req));if(v.error)return fail(res,400,'invalid_opportunity',v.error);const o=v.value,stamp=nowIso();
    const result=db.prepare('INSERT INTO opportunities(category,title,provider,eligibility,opening_date,deadline,deadline_time,study_level,status,official_url,source_url,last_checked,discovered_at,description,is_sample,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(o.category,o.title,o.provider,o.eligibility,o.openingDate,o.deadline,o.deadlineTime,o.studyLevel,o.status,o.officialLink,o.sourceLink,o.lastChecked,null,o.description,o.isSample?1:0,stamp,stamp);
    recordEvent(admin.id,admin.id,'opportunity_created',{opportunityId:Number(result.lastInsertRowid)});return json(res,201,{opportunity:opportunityRecord(db.prepare('SELECT * FROM opportunities WHERE id=?').get(Number(result.lastInsertRowid)))});
  }
  const adminOpportunityMatch=url.pathname.match(/^\/api\/admin\/opportunities\/(\d+)$/);
  if(adminOpportunityMatch&&['PATCH','DELETE'].includes(method)){
    const admin=requireAdmin(req,res);if(!admin)return;const id=Number(adminOpportunityMatch[1]),current=db.prepare('SELECT id FROM opportunities WHERE id=?').get(id);if(!current)return fail(res,404,'opportunity_not_found','Opportunity not found.');
    if(method==='DELETE'){db.prepare('DELETE FROM opportunities WHERE id=?').run(id);recordEvent(admin.id,admin.id,'opportunity_deleted',{opportunityId:id});return json(res,200,{deleted:true});}
    const v=validateOpportunity(await readBody(req));if(v.error)return fail(res,400,'invalid_opportunity',v.error);const o=v.value;
    db.prepare("UPDATE opportunities SET category=?,title=?,provider=?,eligibility=?,opening_date=?,deadline=?,deadline_time=?,study_level=?,status=?,official_url=?,source_url=?,last_checked=?,description=?,is_sample=?,review_reason=CASE WHEN ?='published' THEN '' ELSE review_reason END,updated_at=? WHERE id=?").run(o.category,o.title,o.provider,o.eligibility,o.openingDate,o.deadline,o.deadlineTime,o.studyLevel,o.status,o.officialLink,o.sourceLink,o.lastChecked,o.description,o.isSample?1:0,o.status,nowIso(),id);
    recordEvent(admin.id,admin.id,'opportunity_updated',{opportunityId:id});return json(res,200,{opportunity:opportunityRecord(db.prepare('SELECT * FROM opportunities WHERE id=?').get(id))});
  }
  if(method==='GET'&&url.pathname==='/api/admin/opportunity-sources'){
    const admin=requireAdmin(req,res);if(!admin)return;const runs=db.prepare('SELECT * FROM opportunity_discovery_runs ORDER BY id DESC LIMIT 10').all();
    return json(res,200,{sources:db.prepare('SELECT * FROM opportunity_sources ORDER BY id DESC').all().map(opportunitySourceRecord),runs,reminderWindows:opportunityReminderWindows()});
  }
  if(method==='POST'&&url.pathname==='/api/admin/opportunity-sources/add-official-pack'){
    const admin=requireAdmin(req,res);if(!admin)return;const body=await readBody(req);if(body.confirmAutomatedAccess!==true)return fail(res,400,'source_terms_confirmation_required','Confirm you reviewed the listed source terms before adding the official source pack.');
    const insert=db.prepare('INSERT OR IGNORE INTO opportunity_sources(name,provider,source_type,source_url,category,enabled,terms_confirmed,direct_provider,created_at,updated_at) VALUES(?,?,\'firecrawl\',?,?,?,?,1,?,?)');
    let added=0,paused=0,existing=0;const stamp=nowIso();
    for(const source of OFFICIAL_OPPORTUNITY_SOURCE_PACK){const result=insert.run(source.name,source.provider,source.sourceUrl,source.category,source.enabled?1:0,source.termsConfirmed?1:0,stamp,stamp);if(Number(result.changes)){added++;if(!source.enabled||!source.termsConfirmed)paused++;}else existing++;}
    recordEvent(admin.id,admin.id,'official_opportunity_source_pack_added',{added,paused,alreadyConfigured:existing});
    return json(res,200,{addedCount:added,pausedCount:paused,alreadyConfiguredCount:existing,sources:db.prepare('SELECT * FROM opportunity_sources WHERE source_type=\'firecrawl\' ORDER BY id DESC').all().map(opportunitySourceRecord)});
  }
  if(method==='POST'&&url.pathname==='/api/admin/opportunity-sources'){
    const admin=requireAdmin(req,res);if(!admin)return;const v=validateOpportunitySource(await readBody(req));if(v.error)return fail(res,400,'invalid_opportunity_source',v.error);const s=v.value,stamp=nowIso();
    try{const result=db.prepare('INSERT INTO opportunity_sources(name,provider,source_type,source_url,category,enabled,terms_confirmed,direct_provider,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(s.name,s.provider,s.sourceType,s.sourceUrl,s.category,s.enabled?1:0,s.termsConfirmed?1:0,s.directProvider?1:0,stamp,stamp);recordEvent(admin.id,admin.id,'opportunity_source_created',{sourceId:Number(result.lastInsertRowid)});return json(res,201,{source:opportunitySourceRecord(db.prepare('SELECT * FROM opportunity_sources WHERE id=?').get(Number(result.lastInsertRowid)))});}catch(error){if(String(error.message).includes('UNIQUE'))return fail(res,409,'duplicate_opportunity_source','That feed/API URL is already configured.');throw error;}
  }
  const sourceMatch=url.pathname.match(/^\/api\/admin\/opportunity-sources\/(\d+)$/);
  if(sourceMatch&&['PATCH','DELETE'].includes(method)){
    const admin=requireAdmin(req,res);if(!admin)return;const id=Number(sourceMatch[1]),current=db.prepare('SELECT * FROM opportunity_sources WHERE id=?').get(id);if(!current)return fail(res,404,'opportunity_source_not_found','Opportunity source not found.');
    if(method==='DELETE'){db.prepare('DELETE FROM opportunity_sources WHERE id=?').run(id);recordEvent(admin.id,admin.id,'opportunity_source_deleted',{sourceId:id});return json(res,200,{deleted:true});}
    const v=validateOpportunitySource(await readBody(req));if(v.error)return fail(res,400,'invalid_opportunity_source',v.error);const s=v.value;
    try{db.prepare('UPDATE opportunity_sources SET name=?,provider=?,source_type=?,source_url=?,category=?,enabled=?,terms_confirmed=?,direct_provider=?,updated_at=? WHERE id=?').run(s.name,s.provider,s.sourceType,s.sourceUrl,s.category,s.enabled?1:0,s.termsConfirmed?1:0,s.directProvider?1:0,nowIso(),id);recordEvent(admin.id,admin.id,'opportunity_source_updated',{sourceId:id});return json(res,200,{source:opportunitySourceRecord(db.prepare('SELECT * FROM opportunity_sources WHERE id=?').get(id))});}catch(error){if(String(error.message).includes('UNIQUE'))return fail(res,409,'duplicate_opportunity_source','That feed/API URL is already configured.');throw error;}
  }
  if(method==='POST'&&url.pathname==='/api/admin/opportunity-discovery/run'){
    const admin=requireAdmin(req,res);if(!admin)return;const summary=await runOpportunityDiscovery('manual');recordEvent(admin.id,admin.id,'opportunity_discovery_run',summary);return json(res,200,summary);
  }
  if(method==='GET'&&url.pathname==='/api/admin/quizzes'){
    const admin=requireAdmin(req,res);if(!admin)return;
    const rows=db.prepare('SELECT q.*,COUNT(a.id) AS attempt_count FROM online_quizzes q LEFT JOIN quiz_attempts a ON a.quiz_id=q.id GROUP BY q.id ORDER BY q.created_at DESC').all();
    return json(res,200,{quizzes:rows.map(q=>({...quizRecord(q),attemptCount:q.attempt_count}))});
  }
  if(method==='POST'&&url.pathname==='/api/admin/quizzes'){
    const admin=requireAdmin(req,res);if(!admin)return;const v=validateOnlineQuiz(await readBody(req));if(v.error)return fail(res,400,'invalid_quiz',v.error);const q=v.value,stamp=nowIso();
    const result=db.prepare('INSERT INTO online_quizzes(title,grade,subject,topic,duration_minutes,release_at,status,questions_json,is_sample,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(q.title,q.grade,q.subject,q.topic,q.duration,q.releaseAt,q.status,JSON.stringify(q.questions),q.isSample?1:0,admin.id,stamp,stamp);
    return json(res,201,{quiz:quizRecord(db.prepare('SELECT * FROM online_quizzes WHERE id=?').get(Number(result.lastInsertRowid)))});
  }
  const adminQuizMatch=url.pathname.match(/^\/api\/admin\/quizzes\/(\d+)$/);
  if(adminQuizMatch&&['PATCH','DELETE'].includes(method)){
    const admin=requireAdmin(req,res);if(!admin)return;const id=Number(adminQuizMatch[1]),current=db.prepare('SELECT * FROM online_quizzes WHERE id=?').get(id);if(!current)return fail(res,404,'quiz_not_found','Quiz not found.');
    if(method==='DELETE'){db.prepare('DELETE FROM online_quizzes WHERE id=?').run(id);return json(res,200,{deleted:true});}
    const v=validateOnlineQuiz(await readBody(req));if(v.error)return fail(res,400,'invalid_quiz',v.error);const q=v.value;
    if(db.prepare('SELECT 1 FROM quiz_attempts WHERE quiz_id=? LIMIT 1').get(id)&&(q.grade!==current.grade||q.duration!==current.duration_minutes||JSON.stringify(q.questions)!==current.questions_json))return fail(res,409,'quiz_has_attempts','Grade, duration, and questions cannot be changed after learners have started. Create a new quiz instead.');
    db.prepare('UPDATE online_quizzes SET title=?,grade=?,subject=?,topic=?,duration_minutes=?,release_at=?,status=?,questions_json=?,is_sample=?,updated_at=? WHERE id=?').run(q.title,q.grade,q.subject,q.topic,q.duration,q.releaseAt,q.status,JSON.stringify(q.questions),q.isSample?1:0,nowIso(),id);
    return json(res,200,{quiz:quizRecord(db.prepare('SELECT * FROM online_quizzes WHERE id=?').get(id))});
  }
  const adminQuizAttempts=url.pathname.match(/^\/api\/admin\/quizzes\/(\d+)\/attempts$/);
  if(method==='GET'&&adminQuizAttempts){
    const admin=requireAdmin(req,res);if(!admin)return;const quizId=Number(adminQuizAttempts[1]);
    return json(res,200,{attempts:db.prepare('SELECT a.id,a.score,a.total,a.started_at,a.submitted_at,u.id AS learner_id,u.display_name AS learner_name,u.grade FROM quiz_attempts a JOIN users u ON u.id=a.learner_id WHERE a.quiz_id=? ORDER BY a.started_at DESC').all(quizId).map(a=>({id:a.id,score:a.score,total:a.total,startedAt:a.started_at,submittedAt:a.submitted_at,learner:{id:a.learner_id,name:a.learner_name,grade:a.grade}}))});
  }
  if(method==='GET'&&url.pathname==='/api/admin/physical-marks'){
    const admin=requireAdmin(req,res);if(!admin)return;const rows=db.prepare('SELECT m.*,u.display_name AS learner_name FROM physical_marks m JOIN users u ON u.id=m.learner_id ORDER BY test_date DESC,id DESC').all();
    return json(res,200,{marks:rows.map(m=>({id:m.id,learnerId:m.learner_id,learnerName:m.learner_name,grade:m.grade,subject:m.subject,testDate:m.test_date,score:m.score,maximum:m.maximum,note:m.note,isSample:Boolean(m.is_sample)}))});
  }
  if(method==='POST'&&url.pathname==='/api/admin/physical-marks'){
    const admin=requireAdmin(req,res);if(!admin)return;const v=validMark(await readBody(req));if(v.error)return fail(res,400,'invalid_mark',v.error);const m=v.value,learner=db.prepare("SELECT id,grade,status FROM users WHERE id=? AND role='learner'").get(m.learnerId);
    if(!learner||learner.grade!==m.grade)return fail(res,400,'invalid_learner','Choose a learner whose assigned grade matches this mark.');const stamp=nowIso();
    const result=db.prepare('INSERT INTO physical_marks(learner_id,grade,subject,test_date,score,maximum,note,entered_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(m.learnerId,m.grade,m.subject,m.testDate,m.score,m.maximum,m.note,admin.id,stamp,stamp);
    return json(res,201,{mark:{id:Number(result.lastInsertRowid),...m}});
  }
  const markMatch=url.pathname.match(/^\/api\/admin\/physical-marks\/(\d+)$/);
  if(markMatch&&['PATCH','DELETE'].includes(method)){
    const admin=requireAdmin(req,res);if(!admin)return;const id=Number(markMatch[1]),current=db.prepare('SELECT id FROM physical_marks WHERE id=?').get(id);if(!current)return fail(res,404,'mark_not_found','Physical mark not found.');
    if(method==='DELETE'){db.prepare('DELETE FROM physical_marks WHERE id=?').run(id);return json(res,200,{deleted:true});}
    const v=validMark(await readBody(req));if(v.error)return fail(res,400,'invalid_mark',v.error);const m=v.value,learner=db.prepare("SELECT id,grade FROM users WHERE id=? AND role='learner'").get(m.learnerId);if(!learner||learner.grade!==m.grade)return fail(res,400,'invalid_learner','Choose a learner whose assigned grade matches this mark.');
    db.prepare('UPDATE physical_marks SET learner_id=?,grade=?,subject=?,test_date=?,score=?,maximum=?,note=?,updated_at=? WHERE id=?').run(m.learnerId,m.grade,m.subject,m.testDate,m.score,m.maximum,m.note,nowIso(),id);return json(res,200,{mark:{id,...m}});
  }
  if(method==='GET'&&url.pathname==='/api/admin/reports/physical-marks'){
    const admin=requireAdmin(req,res);if(!admin)return;const learnerId=url.searchParams.get('learnerId'),grade=url.searchParams.get('grade'),subject=url.searchParams.get('subject'),from=url.searchParams.get('from'),to=url.searchParams.get('to');
    if((grade&&!Number.isInteger(parseGrade(grade)))||(from&&!validDate(from))||(to&&!validDate(to)))return fail(res,400,'invalid_filters','Use valid grades and YYYY-MM-DD dates for report filters.');
    let sql='SELECT m.*,u.display_name AS learner_name FROM physical_marks m JOIN users u ON u.id=m.learner_id WHERE 1=1',params=[];if(learnerId){sql+=' AND m.learner_id=?';params.push(Number(learnerId));}if(grade){sql+=' AND m.grade=?';params.push(Number(grade));}if(subject){sql+=' AND m.subject=?';params.push(subject);}if(from){sql+=' AND m.test_date>=?';params.push(from);}if(to){sql+=' AND m.test_date<=?';params.push(to);}sql+=' ORDER BY m.test_date,m.id';
    const rows=db.prepare(sql).all(...params).map(m=>({id:m.id,learnerId:m.learner_id,learnerName:m.learner_name,grade:m.grade,subject:m.subject,testDate:m.test_date,score:m.score,maximum:m.maximum,percent:Math.round(m.score/m.maximum*1000)/10,note:m.note,isSample:Boolean(m.is_sample)}));
    const grouped={};for(const mark of rows){const key=`Grade ${mark.grade} · ${mark.subject}`;(grouped[key]||= {grade:mark.grade,subject:mark.subject,count:0,score:0,maximum:0}).count++;grouped[key].score+=mark.score;grouped[key].maximum+=mark.maximum;}
    const summaries=Object.values(grouped).map(g=>({...g,averagePercent:g.maximum?Math.round(g.score/g.maximum*1000)/10:0}));
    const learners=db.prepare("SELECT id,display_name AS name,grade FROM users WHERE role='learner' AND grade IS NOT NULL ORDER BY grade,display_name").all();
    return json(res,200,{marks:rows,summaries,learners});
  }
  if(method==='GET'&&url.pathname==='/api/admin/anonymous-feedback'){
    const admin=requireAdmin(req,res);if(!admin)return;return json(res,200,{submissions:db.prepare('SELECT id,category,message,status,created_at FROM anonymous_feedback ORDER BY created_at DESC').all().map(x=>({id:x.id,category:x.category,message:x.message,status:x.status,createdAt:x.created_at}))});
  }
  if(method==='PATCH'&&url.pathname.match(/^\/api\/admin\/anonymous-feedback\/\d+$/)){
    const admin=requireAdmin(req,res);if(!admin)return;const id=Number(url.pathname.split('/').pop()),body=await readBody(req);if(!['reviewed','closed'].includes(body.status))return fail(res,400,'invalid_status','Choose reviewed or closed.');const result=db.prepare('UPDATE anonymous_feedback SET status=? WHERE id=?').run(body.status,id);if(!result.changes)return fail(res,404,'feedback_not_found','Feedback submission not found.');return json(res,200,{updated:true});
  }
  if(method==='GET'&&url.pathname==='/api/admin/dashboard'){
    const admin=requireAdmin(req,res);if(!admin)return;
    const pending=db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='learner' AND status='pending'").get().n;
    const approved=db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='learner' AND status='approved'").get().n;
    const opportunitiesCount=db.prepare("SELECT COUNT(*) AS n FROM opportunities WHERE status='published'").get().n;
    const content={
      resources:db.prepare('SELECT COUNT(*) AS n FROM resources').get().n,
      notices:db.prepare('SELECT COUNT(*) AS n FROM notices').get().n,
      schedules:db.prepare('SELECT COUNT(*) AS n FROM schedules').get().n,
      quizzes:db.prepare('SELECT COUNT(*) AS n FROM quizzes').get().n,
      opportunities:opportunitiesCount,
      resourceItems:db.prepare('SELECT * FROM resources ORDER BY grade,subject,topic,title').all().map(resourceRecord),
      noticeItems:db.prepare('SELECT id,title,body,grade,audience,status,is_sample,created_at,updated_at FROM notices ORDER BY created_at DESC').all().map(noticeRecord),
      scheduleItems:db.prepare('SELECT id,day,time,focus,format,grade_min AS gradeMin,grade_max AS gradeMax FROM schedules ORDER BY id').all(),
      quizItems:db.prepare('SELECT id,title,subject,grade FROM quizzes ORDER BY id').all()
    };
    return json(res,200,{user:{name:admin.display_name},pending,approved,content});
  }
  if(method==='GET'&&url.pathname==='/api/admin/learners'){
    const admin=requireAdmin(req,res);if(!admin)return;
    const status=url.searchParams.get('status');
    const allowed=['pending','approved','suspended','ended'];
    const rows=status&&allowed.includes(status)?db.prepare("SELECT id,display_name,email,status,grade,access_end_date,created_at FROM users WHERE role='learner' AND status=? ORDER BY created_at").all(status):db.prepare("SELECT id,display_name,email,status,grade,access_end_date,created_at FROM users WHERE role='learner' ORDER BY created_at").all();
    return json(res,200,{learners:rows.map(cleanUser)});
  }
  const learnerPasswordResetMatch=url.pathname.match(/^\/api\/admin\/learners\/(\d+)\/password-reset$/);
  if(method==='POST'&&learnerPasswordResetMatch){
    const admin=requireAdmin(req,res);if(!admin)return;
    const id=Number(learnerPasswordResetMatch[1]),user=db.prepare("SELECT id FROM users WHERE id=? AND role='learner'").get(id);
    if(!user)return fail(res,404,'learner_not_found','Learner account not found.');
    const body=await readBody(req),password=body.password;
    if(typeof password!=='string'||password.length<10||password.length>128)return fail(res,400,'invalid_password','Use a password between 10 and 128 characters.');
    const encoded=await hashPassword(password),stamp=nowIso();
    db.prepare('UPDATE users SET password_hash=?,updated_at=? WHERE id=?').run(encoded,stamp,id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
    recordEvent(admin.id,id,'password_reset_by_staff');
    return json(res,200,{reset:true,message:'Password reset. Existing learner sessions were signed out. No email was sent.'});
  }
  const learnerMatch=url.pathname.match(/^\/api\/admin\/learners\/(\d+)$/);
  if(method==='PATCH'&&learnerMatch){
    const admin=requireAdmin(req,res);if(!admin)return;
    const id=Number(learnerMatch[1]), user=db.prepare("SELECT * FROM users WHERE id=? AND role='learner'").get(id);
    if(!user)return fail(res,404,'learner_not_found','Learner account not found.');
    const body=await readBody(req), action=body.action;
    if(action==='approve'){
      if(user.status==='ended')return fail(res,409,'access_already_ended','Ended access cannot be restored through this action.');
      const grade=Number(body.grade), endDate=body.accessEndDate;
      if(!Number.isInteger(grade)||grade<8||grade>12)return fail(res,400,'grade_required','Assign a grade from 8 to 12.');
      if(!validDate(endDate)||endDate<todayIso())return fail(res,400,'end_date_required','Set a valid future learner access end date.');
      db.prepare("UPDATE users SET status='approved',grade=?,access_end_date=?,updated_at=? WHERE id=?").run(grade,endDate,nowIso(),id);
      recordEvent(admin.id,id,'approved',{grade,accessEndDate:endDate});
    } else if(action==='suspend'){
      if(user.status==='ended')return fail(res,409,'access_already_ended','Ended access cannot be changed.');
      db.prepare("UPDATE users SET status='suspended',updated_at=? WHERE id=?").run(nowIso(),id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      recordEvent(admin.id,id,'suspended');
    } else if(action==='end'){
      db.prepare("UPDATE users SET status='ended',updated_at=? WHERE id=?").run(nowIso(),id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      recordEvent(admin.id,id,'ended_by_staff');
    } else if(action==='update-access'){
      if(user.status==='ended')return fail(res,409,'access_already_ended','Ended access cannot be changed.');
      const grade=Number(body.grade), endDate=body.accessEndDate;
      if(!Number.isInteger(grade)||grade<8||grade>12)return fail(res,400,'invalid_grade','Assign a grade from 8 to 12.');
      if(!validDate(endDate)||endDate<todayIso())return fail(res,400,'invalid_end_date','Set a valid future learner access end date.');
      db.prepare('UPDATE users SET grade=?,access_end_date=?,updated_at=? WHERE id=?').run(grade,endDate,nowIso(),id);
      recordEvent(admin.id,id,'access_updated',{grade,accessEndDate:endDate});
    } else return fail(res,400,'invalid_action','Choose approve, suspend, end, or update-access.');
    return json(res,200,{learner:cleanUser(db.prepare('SELECT * FROM users WHERE id=?').get(id))});
  }
  return fail(res,404,'not_found','API route not found.');
}

function adminPrompt() {
  if(process.env.PQ_ADMIN_EMAIL&&process.env.PQ_ADMIN_PASSWORD)return Promise.resolve({email:process.env.PQ_ADMIN_EMAIL,password:process.env.PQ_ADMIN_PASSWORD});
  if(!process.stdin.isTTY)return Promise.reject(new Error('Set PQ_ADMIN_EMAIL and PQ_ADMIN_PASSWORD before using --create-admin.'));
  const readline=require('node:readline');
  return new Promise((resolve,reject)=>{
    const rl=readline.createInterface({input:process.stdin,output:process.stdout});
    rl.question('Admin email: ',email=>{
      rl.close();process.stdout.write('Admin password (hidden): ');
      const input=process.stdin;let password='';
      readline.emitKeypressEvents(input);input.setRawMode(true);
      const done=()=>{input.setRawMode(false);input.removeListener('keypress',onKey);process.stdout.write('\n');};
      function onKey(str,key){if(key.ctrl&&key.name==='c'){done();reject(new Error('Cancelled.'));return;}if(key.name==='return'){done();resolve({email,password});return;}if(key.name==='backspace'){password=password.slice(0,-1);return;}if(str&&!key.ctrl)password+=str;}
      input.on('keypress',onKey);
    });
  });
}
async function createAdmin() {
  const credentials=await adminPrompt(),email=credentials.email.trim().toLowerCase();
  if(!validEmail(email))throw new Error('A valid admin email is required.');
  if(typeof credentials.password!=='string'||credentials.password.length<14||credentials.password.length>128)throw new Error('Admin password must contain 14 to 128 characters.');
  const stamp=nowIso(),hash=await hashPassword(credentials.password);
  const result=db.prepare("INSERT INTO users(display_name,email,password_hash,role,status,grade,access_end_date,created_at,updated_at) VALUES(?,?,?,'admin','approved',NULL,NULL,?,?)").run('PQ Tutor Admin',email,hash,stamp,stamp);
  recordEvent(Number(result.lastInsertRowid),Number(result.lastInsertRowid),'admin_account_created');
  process.stdout.write('Admin account created. Store its credentials safely and remove any bootstrap secrets from the environment.\n');
}

(async()=>{
  dummyHash=await hashPassword(crypto.randomBytes(32).toString('hex'));
  if(process.argv.includes('--create-admin')){await createAdmin();db.close();return;}
  if(process.argv.includes('--discover-opportunities')){const summary=await runOpportunityDiscovery('scheduled-cli');process.stdout.write(`Opportunity discovery finished: ${summary.sourceCount} sources, ${summary.importedCount} imported, ${summary.errorCount} errors.\n`);db.close();return;}
  db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(nowIso());
  const server=http.createServer(async(req,res)=>{
    setSecurityHeaders(res);
    try{
      const url=new URL(req.url,'http://localhost');
      if(url.pathname.startsWith('/api/')){
        res.setHeader('Cache-Control','no-store');
        return await handleApi(req,res,url);
      }
      if(req.method!=='GET'&&req.method!=='HEAD'){res.writeHead(405,{'Allow':'GET, HEAD'});return res.end('Method not allowed');}
      return serveStatic(req,res,url);
    }catch(error){
      if(res.headersSent){res.destroy();return;}
      if(error.status)return fail(res,error.status,error.code||'request_error',error.message);
      console.error('Request failed:',error.message);
      return fail(res,500,'server_error','The request could not be completed.');
    }
  });
  server.listen(PORT,HOST,()=>process.stdout.write(`PQ Tutor is available at http://${HOST}:${PORT}\nDatabase: ${DATABASE_DRIVER==='sqlite'?`SQLite (${DB_FILE})`:'PostgreSQL (server-side; URL hidden)'}\n`));
  if(process.env.PQ_OPPORTUNITY_SCHEDULER==='1'){const discoveryTimer=setInterval(runScheduledOpportunityDiscovery,60*1000);discoveryTimer.unref();}
  const cleanup=setInterval(()=>db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(nowIso()),60*60*1000);cleanup.unref();
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{server.close(()=>{clearInterval(cleanup);db.close();process.exit(0);});});
})().catch(error=>{console.error(error.message);process.exitCode=1;try{db.close();}catch{}});
