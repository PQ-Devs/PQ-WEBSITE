'use strict';

// PQ Tutor local application server. SQLite is the default; remote database drivers are opt-in.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const { isIP } = require('node:net');
const { promisify } = require('node:util');
const { DatabaseSync } = require('node:sqlite');
const { PostgresSyncDatabase } = require('./lib/postgres-sync-database');
const { TursoDatabase } = require('./lib/turso-database');

const scrypt = promisify(crypto.scrypt);
const ROOT = __dirname;
const DATABASE_DRIVER = String(process.env.PQ_DATABASE_DRIVER || 'sqlite').trim().toLowerCase();
if (!['sqlite','postgres','turso'].includes(DATABASE_DRIVER)) throw new Error('PQ_DATABASE_DRIVER must be sqlite, postgres, or turso.');
const DB_FILE = path.resolve(process.env.PQ_DATABASE_PATH || path.join(ROOT, 'data', 'pq-tutor.sqlite'));
const PORT = Number(process.env.PQ_PORT || process.env.PORT || 3000);
const HOST = process.env.PQ_HOST || '127.0.0.1';
const SESSION_HOURS = 12;
const MAX_BODY_BYTES = 128 * 1024;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_PROFILE_PICTURE_BYTES = 5 * 1024 * 1024;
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
})() : DATABASE_DRIVER === 'postgres'
  ? new PostgresSyncDatabase(process.env.DATABASE_URL)
  : new TursoDatabase(process.env.TURSO_DATABASE_URL, process.env.TURSO_AUTH_TOKEN);
const withDatabaseContext = work => DATABASE_DRIVER === 'turso' ? db.runWithRequestContext(work) : work();

if (DATABASE_DRIVER === 'sqlite') db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    display_name TEXT NOT NULL CHECK(length(display_name) BETWEEN 1 AND 80),
    email TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('learner','admin')),
    account_type TEXT NOT NULL DEFAULT 'learner' CHECK(account_type IN ('learner','tutor','admin')),
    status TEXT NOT NULL CHECK(status IN ('pending','approved','suspended','ended')),
    grade INTEGER CHECK(grade IS NULL OR grade BETWEEN 8 AND 12),
    requested_grade INTEGER CHECK(requested_grade IS NULL OR requested_grade BETWEEN 8 AND 12),
    requested_subjects TEXT NOT NULL DEFAULT '[]',
    enrollment_type TEXT CHECK(enrollment_type IS NULL OR enrollment_type IN ('Full-time','Part-time')),
    guardian_name TEXT NOT NULL DEFAULT '',
    guardian_relationship TEXT NOT NULL DEFAULT '',
    guardian_phone TEXT NOT NULL DEFAULT '',
    guardian_email TEXT,
    guardian_email_consent INTEGER NOT NULL DEFAULT 0,
    access_end_date TEXT,
    tutor_phone TEXT NOT NULL DEFAULT '',
    tutor_subjects TEXT NOT NULL DEFAULT '[]',
    tutor_background TEXT NOT NULL DEFAULT '',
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
    created_at TEXT NOT NULL,
    audience TEXT NOT NULL DEFAULT 'public',
    status TEXT NOT NULL DEFAULT 'published',
    is_sample INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT,
    update_type TEXT NOT NULL DEFAULT 'general',
    grades_json TEXT NOT NULL DEFAULT '[]',
    subjects_json TEXT NOT NULL DEFAULT '[]',
    review_required INTEGER NOT NULL DEFAULT 0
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
    reviewed_at TEXT,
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
  CREATE TABLE IF NOT EXISTS opportunity_directory_links (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    url TEXT NOT NULL UNIQUE,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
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
  CREATE TABLE IF NOT EXISTS calendar_events (
    id INTEGER PRIMARY KEY,
    owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    start_at TEXT NOT NULL,
    end_at TEXT,
    category TEXT NOT NULL,
    audience TEXT NOT NULL CHECK(audience IN ('all','grades','private')),
    grades_json TEXT NOT NULL DEFAULT '[]',
    subjects_json TEXT NOT NULL DEFAULT '[]',
    email_reminder TEXT NOT NULL DEFAULT 'none' CHECK(email_reminder IN ('none','at_time','1_hour','1_day')),
    email_learners INTEGER NOT NULL DEFAULT 0,
    email_guardians INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK((owner_user_id IS NULL AND audience IN ('all','grades')) OR (owner_user_id IS NOT NULL AND audience='private'))
  );
  CREATE INDEX IF NOT EXISTS calendar_events_start ON calendar_events(start_at);
  CREATE INDEX IF NOT EXISTS calendar_events_owner_start ON calendar_events(owner_user_id,start_at);
  CREATE TABLE IF NOT EXISTS calendar_reminder_deliveries (
    id INTEGER PRIMARY KEY,
    event_id INTEGER NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
    recipient_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    recipient_type TEXT NOT NULL CHECK(recipient_type IN ('learner','guardian')),
    reminder_key TEXT NOT NULL,
    scheduled_for TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('preview','sending','sent','failed')),
    attempted_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(event_id,recipient_user_id,recipient_type,reminder_key)
  );
  CREATE INDEX IF NOT EXISTS calendar_reminder_status ON calendar_reminder_deliveries(status,scheduled_for);
`);

function tableColumns(table) { return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(x=>x.name)); }
function addColumn(table,name,definition) { if(!tableColumns(table).has(name))db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`); }
function migrateNoticeAudiences() {
  if (db.prepare('SELECT 1 FROM app_migrations WHERE version=4').get()) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`UPDATE notices SET
      update_type=CASE WHEN audience='learners_parents' AND grade IS NULL THEN 'general' ELSE 'grade' END,
      grades_json=CASE WHEN audience='learners_parents' AND grade IS NOT NULL THEN '[' || grade || ']' ELSE '[]' END,
      subjects_json='[]',
      review_required=CASE WHEN audience='learners_parents' THEN 0 ELSE 1 END,
      status=CASE WHEN audience='learners_parents' THEN status ELSE 'draft' END,
      audience=CASE WHEN audience='learners_parents' THEN CASE WHEN grade IS NULL THEN 'public' ELSE 'learners' END ELSE audience END
      WHERE update_type='general' AND grades_json='[]' AND subjects_json='[]' AND review_required=0`);
    db.prepare('INSERT INTO app_migrations(version,applied_at) VALUES(4,?)').run(nowIso());
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* Preserve the migration error. */ }
    throw error;
  }
}
function migrateSchema() {
  addColumn('users','requested_grade','INTEGER CHECK(requested_grade IS NULL OR requested_grade BETWEEN 8 AND 12)');
  addColumn('users','requested_subjects',"TEXT NOT NULL DEFAULT '[]'");
  addColumn('users','enrollment_type',"TEXT CHECK(enrollment_type IS NULL OR enrollment_type IN ('Full-time','Part-time'))");
  addColumn('users','guardian_name',"TEXT NOT NULL DEFAULT ''");
  addColumn('users','guardian_relationship',"TEXT NOT NULL DEFAULT ''");
  addColumn('users','guardian_phone',"TEXT NOT NULL DEFAULT ''");
  addColumn('users','guardian_email','TEXT');
  addColumn('users','guardian_email_consent','INTEGER NOT NULL DEFAULT 0');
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
  addColumn('notices','update_type',"TEXT NOT NULL DEFAULT 'general'");
  addColumn('notices','grades_json',"TEXT NOT NULL DEFAULT '[]'");
  addColumn('notices','subjects_json',"TEXT NOT NULL DEFAULT '[]'");
  addColumn('notices','review_required','INTEGER NOT NULL DEFAULT 0');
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
  migrateNoticeAudiences();
  migrateCalendarSchema();
  migrateOpportunityDirectory();
  migrateOpportunityReviewState();
  migrateLearnerProfileSchema();
  migrateLearnerAccountDetails();
  migrateTutorAccounts();
}

function migrateCalendarSchema() {
  if (db.prepare('SELECT 1 FROM app_migrations WHERE version=5').get()) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO app_migrations(version,applied_at) VALUES(5,?)').run(nowIso());
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* Preserve the migration error. */ }
    throw error;
  }
}

const STARTER_OPPORTUNITY_DIRECTORY_LINKS = [
  ['iYouth SA opportunity feeds','Browse its bursary, internship and learnership feeds.','https://iyouth.co.za/rss-feeds'],
  ['SA Bursaries','Its contact page invites funders to submit listings; automated reuse permission is not confirmed.','https://www.zabursaries.co.za/bursary-news/'],
  ['All Bursaries · still open','Use as a lead, then verify details with the funder; do not copy its descriptions.','https://allbursaries.co.za/bursaries-still-open']
];
function migrateOpportunityDirectory() {
  if (db.prepare('SELECT 1 FROM app_migrations WHERE version=6').get()) return;
  const stamp=nowIso();
  db.exec('BEGIN IMMEDIATE');
  try {
    const insert=db.prepare('INSERT OR IGNORE INTO opportunity_directory_links(name,description,url,enabled,created_at,updated_at) VALUES(?,?,?,1,?,?)');
    for(const [name,description,url] of STARTER_OPPORTUNITY_DIRECTORY_LINKS)insert.run(name,description,url,stamp,stamp);
    db.prepare('INSERT INTO app_migrations(version,applied_at) VALUES(6,?)').run(stamp);
    db.exec('COMMIT');
  } catch(error) {
    try { db.exec('ROLLBACK'); } catch { /* Preserve the migration error. */ }
    throw error;
  }
}
function migrateOpportunityReviewState() {
  addColumn('opportunities','reviewed_at','TEXT');
  if(db.prepare('SELECT 1 FROM app_migrations WHERE version=7').get())return;
  const stamp=nowIso();db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("UPDATE opportunities SET reviewed_at=COALESCE(updated_at,created_at,?) WHERE status='published' AND origin='manual' AND is_sample=0 AND reviewed_at IS NULL").run(stamp);
    db.prepare('INSERT INTO app_migrations(version,applied_at) VALUES(7,?)').run(stamp);
    db.exec('COMMIT');
  } catch(error) {
    try { db.exec('ROLLBACK'); } catch { /* Preserve the migration error. */ }
    throw error;
  }
}
function migrateLearnerProfileSchema(){
  addColumn('users','profile_picture_storage','TEXT');
  if(db.prepare('SELECT 1 FROM app_migrations WHERE version=8').get())return;
  db.exec('BEGIN IMMEDIATE');
  try{db.prepare('INSERT INTO app_migrations(version,applied_at) VALUES(8,?)').run(nowIso());db.exec('COMMIT');}
  catch(error){try{db.exec('ROLLBACK');}catch{}throw error;}
}
function migrateLearnerAccountDetails(){
  addColumn('users','username','TEXT');
  addColumn('users','learner_phone',"TEXT NOT NULL DEFAULT ''");
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS users_username_case_insensitive ON users(lower(username)) WHERE username IS NOT NULL AND username<>'';
    CREATE TABLE IF NOT EXISTS learner_email_change_codes (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      new_email TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );`);
  if(db.prepare('SELECT 1 FROM app_migrations WHERE version=9').get())return;
  db.exec('BEGIN IMMEDIATE');
  try{db.prepare('INSERT INTO app_migrations(version,applied_at) VALUES(9,?)').run(nowIso());db.exec('COMMIT');}
  catch(error){try{db.exec('ROLLBACK');}catch{}throw error;}
}
function migrateTutorAccounts(){
  addColumn('users','account_type',"TEXT NOT NULL DEFAULT 'learner' CHECK(account_type IN ('learner','tutor','admin'))");
  addColumn('users','tutor_phone',"TEXT NOT NULL DEFAULT ''");
  addColumn('users','tutor_subjects',"TEXT NOT NULL DEFAULT '[]'");
  addColumn('users','tutor_background',"TEXT NOT NULL DEFAULT ''");
  db.exec("UPDATE users SET account_type='admin' WHERE role='admin' AND account_type='learner';");
  db.exec('CREATE INDEX IF NOT EXISTS users_account_type_status ON users(account_type,status);');
  db.exec(`DROP TRIGGER IF EXISTS approved_learners_require_grade_and_end;
    CREATE TRIGGER approved_learners_require_grade_and_end
    BEFORE UPDATE OF status, grade, access_end_date ON users
    WHEN NEW.account_type='learner' AND NEW.status='approved'
      AND (NEW.grade IS NULL OR NEW.access_end_date IS NULL OR length(NEW.access_end_date)!=10)
    BEGIN SELECT RAISE(ABORT, 'approved learner requires grade and access end date'); END;`);
  if(db.prepare('SELECT 1 FROM app_migrations WHERE version=10').get())return;
  db.exec('BEGIN IMMEDIATE');
  try{db.prepare('INSERT INTO app_migrations(version,applied_at) VALUES(10,?)').run(nowIso());db.exec('COMMIT');}
  catch(error){try{db.exec('ROLLBACK');}catch{}throw error;}
}

const nowIso = () => new Date().toISOString();
const todayIso = () => new Date().toISOString().slice(0, 10);
if (DATABASE_DRIVER === 'sqlite') migrateSchema();
function migrateSampleDashboardCleanup() {
  if (db.prepare('SELECT 1 FROM app_migrations WHERE version=11').get()) return;
  const seededQuizQuestions = JSON.stringify([{
    question:'Which expression is equivalent to 3(x + 2)?',
    options:['3x + 2','3x + 6','x + 6'],answer:1,
    explanation:'Multiply 3 by both terms inside the brackets.'
  }]);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const table of ['resources','notices','schedules','opportunities','physical_marks']) {
      db.prepare(`DELETE FROM ${table} WHERE is_sample=1`).run();
    }
    db.prepare('DELETE FROM quiz_attempts WHERE quiz_id IN (SELECT id FROM online_quizzes WHERE is_sample=1)').run();
    db.prepare('DELETE FROM online_quizzes WHERE is_sample=1').run();
    db.prepare('DELETE FROM quizzes WHERE title=? AND subject=? AND questions_json=?').run('Algebra warm-up','Mathematics',seededQuizQuestions);
    db.prepare('INSERT INTO app_migrations(version,applied_at) VALUES(11,?)').run(nowIso());
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* Preserve the migration error. */ }
    throw error;
  }
}
if (DATABASE_DRIVER === 'sqlite') migrateSampleDashboardCleanup();

function migrateResourceFolders() {
  db.exec(`CREATE TABLE IF NOT EXISTS resource_folders (
    id INTEGER PRIMARY KEY,
    grade INTEGER NOT NULL CHECK(grade BETWEEN 8 AND 12),
    subject TEXT NOT NULL CHECK(subject IN ('Mathematics','Physical Sciences')),
    name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 80),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(grade,subject,name)
  );`);
  if (DATABASE_DRIVER === 'sqlite') addColumn('resources','folder_id','INTEGER');
  else if (DATABASE_DRIVER === 'postgres') db.exec('ALTER TABLE public.resources ADD COLUMN IF NOT EXISTS folder_id BIGINT');
  db.exec('CREATE INDEX IF NOT EXISTS resource_folders_grade_subject ON resource_folders(grade,subject); CREATE INDEX IF NOT EXISTS resources_folder_id ON resources(folder_id);');
  if (db.prepare('SELECT 1 FROM app_migrations WHERE version=12').get()) return;
  const stamp=nowIso();
  if (DATABASE_DRIVER === 'sqlite') db.exec('BEGIN IMMEDIATE');
  try {
    const legacy=db.prepare(`SELECT DISTINCT grade,subject,COALESCE(NULLIF(trim(topic),''),'General') AS name
      FROM resources WHERE grade BETWEEN 8 AND 12
      AND ((grade BETWEEN 8 AND 9 AND subject='Mathematics') OR (grade BETWEEN 10 AND 12 AND subject IN ('Mathematics','Physical Sciences')))`).all();
    for (const row of legacy) {
      const exists=db.prepare('SELECT id FROM resource_folders WHERE grade=? AND subject=? AND lower(name)=lower(?)').get(row.grade,row.subject,row.name);
      if (!exists) db.prepare('INSERT INTO resource_folders(grade,subject,name,created_at,updated_at) VALUES(?,?,?,?,?)').run(row.grade,row.subject,row.name,stamp,stamp);
    }
    db.prepare(`UPDATE resources SET folder_id=(SELECT f.id FROM resource_folders f
      WHERE f.grade=resources.grade AND f.subject=resources.subject
      AND lower(f.name)=lower(COALESCE(NULLIF(trim(resources.topic),''),'General')) LIMIT 1)
      WHERE folder_id IS NULL`).run();
    db.prepare('INSERT INTO app_migrations(version,applied_at) VALUES(12,?)').run(stamp);
    if (DATABASE_DRIVER === 'sqlite') db.exec('COMMIT');
  } catch (error) {
    if (DATABASE_DRIVER === 'sqlite') { try { db.exec('ROLLBACK'); } catch { /* Preserve the migration error. */ } }
    throw error;
  }
}
if (DATABASE_DRIVER === 'sqlite') migrateResourceFolders();

if (DATABASE_DRIVER === 'postgres') {
  const requiredTables=['users','sessions','password_reset_codes','resources','resource_folders','notices','schedules','quizzes','account_events','opportunities','opportunity_sources','opportunity_directory_links','opportunity_discovery_state','opportunity_discovery_runs','email_previews','app_migrations','online_quizzes','quiz_attempts','physical_marks','anonymous_feedback','calendar_events','calendar_reminder_deliveries'];
  try {
    for (const table of requiredTables) {
      db.prepare(`SELECT * FROM public."${table}" LIMIT 0`).all();
    }
    db.prepare('SELECT update_type,grades_json,subjects_json,review_required FROM public.notices LIMIT 0').all();
    db.prepare('SELECT guardian_email_consent,account_type,tutor_phone,tutor_subjects,tutor_background FROM public.users LIMIT 0').all();
    db.prepare('SELECT reviewed_at FROM public.opportunities LIMIT 0').all();
    db.prepare('SELECT folder_id FROM public.resources LIMIT 0').all();
    db.prepare('SELECT grade,subject,name FROM public.resource_folders LIMIT 0').all();
  } catch {
    db.close();
    throw new Error('PostgreSQL is selected, but its prepared PQ Tutor schema is unavailable or incomplete. Apply the documented schema and update-audience migrations first; the website does not apply database migrations automatically.');
  }
}

async function verifyTursoSchema() {
  const requiredTables=['users','sessions','password_reset_codes','resources','resource_folders','notices','schedules','quizzes','account_events','opportunities','opportunity_sources','opportunity_directory_links','opportunity_discovery_state','opportunity_discovery_runs','email_previews','app_migrations','online_quizzes','quiz_attempts','physical_marks','anonymous_feedback','calendar_events','calendar_reminder_deliveries'];
  try {
    for (const table of requiredTables) await db.prepare(`SELECT * FROM "${table}" LIMIT 0`).all();
    await db.prepare('SELECT update_type,grades_json,subjects_json,review_required FROM notices LIMIT 0').all();
    await db.prepare('SELECT guardian_email_consent,account_type,tutor_phone,tutor_subjects,tutor_background FROM users LIMIT 0').all();
    await db.prepare('SELECT reviewed_at FROM opportunities LIMIT 0').all();
    await db.prepare('SELECT folder_id FROM resources LIMIT 0').all();
    await db.prepare('SELECT grade,subject,name FROM resource_folders LIMIT 0').all();
  } catch {
    throw new Error('Turso is selected, but its prepared PQ Tutor schema is unavailable or incomplete. Apply the documented schema and update-audience migrations first; the website does not apply database migrations automatically.');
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
async function deliverLearnerEmailChangeCode(email, code) {
  if (RESET_PREVIEW_AVAILABLE) return 'preview';
  if (EMAIL_PROVIDER !== 'resend' || !RESEND_API_KEY || !EMAIL_FROM) throw new Error('Email verification is not configured.');
  const response=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:`Bearer ${RESEND_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({from:EMAIL_FROM,to:[email],subject:'Verify your new PQ Tutor email address',text:`Your PQ Tutor email verification code is ${code}. It expires in 10 minutes. If you did not request this change, you can ignore this email.`,html:`<p>Your PQ Tutor email verification code is:</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">${code}</p><p>This code expires in 10 minutes. If you did not request it, ignore this email.</p>`}),signal:AbortSignal.timeout(12000)});
  if(!response.ok)throw new Error('Email verification delivery failed.');
  return 'sent';
}
function validEmail(email) { return typeof email === 'string' && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email); }
function validDate(value) { return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0,10) === value; }
function cleanUser(row) {
  return { id: row.id, name: row.display_name, email: row.email, role: row.account_type||row.role, status: row.status, grade: row.grade, accessEndDate: row.access_end_date, createdAt: row.created_at };
}
function accountType(user){return user?.account_type||user?.role||'';}
async function recordEvent(actorId, targetId, action, detail = {}) {
  (await db.prepare('INSERT INTO account_events(actor_id,target_id,action,detail,created_at) VALUES(?,?,?,?,?)').run(actorId || null, targetId, action, JSON.stringify(detail), nowIso()));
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
async function readMultipart(req,{maxFileBytes=MAX_UPLOAD_BYTES}={}) {
  const type=req.headers['content-type']||'';
  const match=type.match(/^multipart\/form-data\s*;\s*boundary=(?:"([^"]+)"|([^;]+))/i);
  if(!match)throw Object.assign(new Error('Send multipart form data.'),{status:415,code:'multipart_required'});
  const boundary=(match[1]||match[2]).trim();
  if(boundary.length>200)throw Object.assign(new Error('Invalid form boundary.'),{status:400,code:'invalid_multipart'});
  const raw=await readRawBody(req,maxFileBytes+1024*1024), delimiter=Buffer.from(`--${boundary}`), separator=Buffer.from('\r\n--'+boundary);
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
          if(part.length>maxFileBytes)throw Object.assign(new Error(`The uploaded file exceeds the ${Math.floor(maxFileBytes/1024/1024)} MB limit.`),{status:413,code:'upload_too_large'});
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
function validateLearnerProfile(body){
  const value=name=>typeof body[name]==='string'?body[name].trim():'';
  const name=value('name'),username=value('username').toLowerCase(),learnerPhone=value('learnerPhone'),guardianName=value('guardianName'),guardianRelationship=value('guardianRelationship'),guardianPhone=value('guardianPhone'),guardianEmail=value('guardianEmail').toLowerCase();
  if(name.length<2||name.length>80||/[\u0000-\u001f\u007f]/.test(name))return {error:'Enter a display name between 2 and 80 characters.'};
  if(username&&!/^[a-z0-9._-]{3,24}$/.test(username))return {error:'Use 3–24 characters for your username: letters, numbers, dots, underscores, or hyphens.'};
  if(learnerPhone.length>30||(learnerPhone&&(!/^[+\d\s().-]+$/.test(learnerPhone)||learnerPhone.replace(/\D/g,'').length<7)))return {error:'Enter a valid phone number, or leave it blank.'};
  if(guardianName.length<2||guardianName.length>100||/[\u0000-\u001f\u007f]/.test(guardianName))return {error:'Enter a valid parent or guardian name.'};
  if(!guardianRelationship||guardianRelationship.length>60||/[\u0000-\u001f\u007f]/.test(guardianRelationship))return {error:'Enter your relationship to the parent or guardian.'};
  if(!guardianPhone||guardianPhone.length>30||! /^[+\d\s().-]+$/.test(guardianPhone)||guardianPhone.replace(/\D/g,'').length<7)return {error:'Enter a valid parent or guardian phone number.'};
  if(guardianEmail.length>254||(guardianEmail&&!validEmail(guardianEmail)))return {error:'Enter a valid parent or guardian email address, or leave it blank.'};
  return {value:{name,username,learnerPhone,guardianName,guardianRelationship,guardianPhone,guardianEmail}};
}
function boundedImage(width,height){return Number.isInteger(width)&&Number.isInteger(height)&&width>0&&height>0&&width<=4096&&height<=4096&&width*height<=16777216;}
function detectProfileImage(buffer){
  if(!Buffer.isBuffer(buffer)||buffer.length<16||buffer.length>MAX_PROFILE_PICTURE_BYTES)return null;
  const png=Buffer.from([137,80,78,71,13,10,26,10]);
  if(buffer.subarray(0,8).equals(png)){
    let offset=8,width=0,height=0,header=false,data=false,end=false;
    while(offset+12<=buffer.length){const length=buffer.readUInt32BE(offset),type=buffer.toString('ascii',offset+4,offset+8),next=offset+12+length;if(next>buffer.length)return null;
      if(!header){if(type!=='IHDR'||length!==13)return null;width=buffer.readUInt32BE(offset+8);height=buffer.readUInt32BE(offset+12);header=true;}
      if(type==='IDAT')data=true;if(type==='IEND'){if(length!==0)return null;end=true;offset=next;break;}offset=next;
    }
    return header&&data&&end&&offset===buffer.length&&boundedImage(width,height)?{mime:'image/png',extension:'png'}:null;
  }
  if(buffer[0]===0xff&&buffer[1]===0xd8&&buffer[buffer.length-2]===0xff&&buffer[buffer.length-1]===0xd9){
    let offset=2,width=0,height=0,found=false;
    while(offset<buffer.length-2){if(buffer[offset]!==0xff)return null;while(buffer[offset]===0xff)offset++;const marker=buffer[offset++];if(marker===0xd9||marker===0xda)break;if([0xd8,0x01,0xd0,0xd1,0xd2,0xd3,0xd4,0xd5,0xd6,0xd7].includes(marker))continue;if(offset+2>buffer.length)return null;const length=buffer.readUInt16BE(offset);if(length<2||offset+length>buffer.length)return null;
      if([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)){if(length<7)return null;height=buffer.readUInt16BE(offset+3);width=buffer.readUInt16BE(offset+5);found=true;break;}offset+=length;
    }
    return found&&boundedImage(width,height)?{mime:'image/jpeg',extension:'jpg'}:null;
  }
  if(buffer.length>=30&&buffer.toString('ascii',0,4)==='RIFF'&&buffer.toString('ascii',8,12)==='WEBP'&&buffer.readUInt32LE(4)+8===buffer.length){
    const chunk=buffer.toString('ascii',12,16);let width=0,height=0;
    if(chunk==='VP8X'&&buffer.readUInt32LE(16)>=10){width=1+buffer.readUIntLE(24,3);height=1+buffer.readUIntLE(27,3);}
    else if(chunk==='VP8 '&&buffer.readUInt32LE(16)>=10&&buffer[23]===0x9d&&buffer[24]===0x01&&buffer[25]===0x2a){width=buffer.readUInt16LE(26)&0x3fff;height=buffer.readUInt16LE(28)&0x3fff;}
    else if(chunk==='VP8L'&&buffer.readUInt32LE(16)>=5&&buffer[20]===0x2f){const bits=buffer.readUInt32LE(21);width=(bits&0x3fff)+1;height=((bits>>>14)&0x3fff)+1;}
    return boundedImage(width,height)?{mime:'image/webp',extension:'webp'}:null;
  }
  return null;
}
function validateProfilePicture(file){if(!file||!file.buffer?.length)return {error:'Choose a PNG, JPEG, or WebP image.'};if(file.buffer.length>MAX_PROFILE_PICTURE_BYTES)return {error:'Profile pictures must be 5 MB or smaller.'};const image=detectProfileImage(file.buffer);if(!image)return {error:'The file is not a valid supported image. SVG and other formats are not accepted.'};if(file.mime&&file.mime!=='application/octet-stream'&&file.mime!==image.mime)return {error:'The selected image type does not match its file contents.'};return {value:image};}
function saveProfilePicture(file,image){fs.mkdirSync(UPLOAD_DIR,{recursive:true});const storageName=`${crypto.randomUUID()}.${image.extension}`,target=storedFilePath(storageName);fs.writeFileSync(target,file.buffer,{flag:'wx'});return storageName;}
function sendProtectedProfilePicture(res,storageName){const filePath=storedFilePath(storageName);if(!filePath||!fs.existsSync(filePath))return fail(res,404,'profile_picture_not_found','No profile picture is available.');const mime={png:'image/png',jpg:'image/jpeg',webp:'image/webp'}[path.extname(storageName).slice(1)];if(!mime)return fail(res,404,'profile_picture_not_found','No profile picture is available.');res.writeHead(200,{'Content-Type':mime,'Content-Length':fs.statSync(filePath).size,'Content-Disposition':'inline','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin'});fs.createReadStream(filePath).pipe(res);}
function resourceRecord(row){return {id:row.id,title:row.title,subject:row.subject,summary:row.summary,grade:row.grade,topic:row.topic,folderId:row.folder_id||null,folderName:row.folder_name||'',kind:row.kind,status:row.status,isSample:Boolean(row.is_sample),externalUrl:row.external_url||'',fileName:row.file_name||'',fileSize:row.file_size||0,mimeType:row.mime_type||'',hasFile:Boolean(row.storage_name),content:row.content||''};}
function scheduleRecord(row){return {id:row.id,day:row.day,time:row.time,focus:row.focus,format:row.format,gradeMin:row.grade_min,gradeMax:row.grade_max,isSample:Boolean(row.is_sample)};}
const CALENDAR_CATEGORIES=['Tutoring','Test','Application deadline','Study plan','General reminder'];
const CALENDAR_REMINDERS=['none','at_time','1_hour','1_day'];
function parseCalendarJson(value,kind){try{const parsed=JSON.parse(value||'[]');if(!Array.isArray(parsed))return[];return kind==='grades'?parsed.map(Number).filter(g=>Number.isInteger(g)&&g>=8&&g<=12):parsed.map(String).filter(s=>['Mathematics','Physical Sciences'].includes(s));}catch{return[];}}
function calendarLearnerMatches(row,user){
  if(row.owner_user_id!==null&&row.owner_user_id!==undefined)return Number(row.owner_user_id)===Number(user.id);
  if(row.audience==='all')return true;
  if(row.audience!=='grades')return false;
  const grades=parseCalendarJson(row.grades_json,'grades'),grade=Number(user.grade);
  if(!grades.includes(grade))return false;
  const targets=parseCalendarJson(row.subjects_json,'subjects');
  if(!targets.length)return true;
  const learnerSubjects=parseCalendarJson(user.requested_subjects,'subjects').filter(subject=>subjectAllowed(grade,subject));
  return learnerSubjects.some(subject=>targets.includes(subject)&&subjectAllowed(grade,subject));
}
function calendarEventRecord(row){
  const validTimestamp=value=>Boolean(value)&&Number.isFinite(Date.parse(value));
  const dateTime=(value,kind)=>{if(!validTimestamp(value))return '';const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Johannesburg',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(value));const p=Object.fromEntries(parts.filter(x=>x.type!=='literal').map(x=>[x.type,x.value]));return kind==='date'?`${p.year}-${p.month}-${p.day}`:`${p.hour}:${p.minute}`;};
  return {id:Number(row.id),title:row.title,description:row.description||'',startAt:row.start_at,endAt:row.end_at||'',date:dateTime(row.start_at,'date'),startTime:dateTime(row.start_at,'time'),endTime:dateTime(row.end_at,'time'),invalidDateTime:!validTimestamp(row.start_at)||(Boolean(row.end_at)&&!validTimestamp(row.end_at)),category:row.category,eventType:row.owner_user_id==null?'shared':'personal',audience:row.audience,grades:parseCalendarJson(row.grades_json,'grades'),subjects:parseCalendarJson(row.subjects_json,'subjects'),emailReminder:row.email_reminder||'none',emailLearners:Boolean(row.email_learners),emailGuardians:Boolean(row.email_guardians),createdAt:row.created_at,updatedAt:row.updated_at,timeZone:'Africa/Johannesburg'};
}
function calendarStart(date,time){return new Date(`${date}T${time}:00+02:00`).toISOString();}
function validateCalendarEvent(body,{personal=false}={}){
  const title=field(body,'title',160),description=field(body,'description',2000),date=field(body,'date',10),startTime=field(body,'startTime',5),endTime=field(body,'endTime',5),category=field(body,'category',40)||(personal?'Study plan':''),audience=personal?'private':field(body,'audience',12);
  if(!title||!validDate(date)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime)||!CALENDAR_CATEGORIES.includes(category)||(personal&&category==='Tutoring')||(!personal&&category==='Study plan'))return {error:'Enter a title, valid date and start time, and choose a calendar category.'};
  if(endTime&&!/^([01]\d|2[0-3]):[0-5]\d$/.test(endTime))return {error:'Choose a valid end time or leave it blank.'};
  const startAt=calendarStart(date,startTime),endAt=endTime?calendarStart(date,endTime):null;
  if(endAt&&Date.parse(endAt)<=Date.parse(startAt))return {error:'The end time must be later than the start time on the same date.'};
  if(personal)return {value:{title,description,date,startTime,endTime,startAt,endAt,category,audience:'private',grades:[],subjects:[],emailReminder:'none',emailLearners:false,emailGuardians:false}};
  if(!['all','grades'].includes(audience))return {error:'Choose all approved learners or selected grades.'};
  let grades=Array.isArray(body.grades)?[...new Set(body.grades.map(Number))]:[];
  let subjects=Array.isArray(body.subjects)?[...new Set(body.subjects.map(String))]:[];
  if(audience==='all'){grades=[];subjects=[];}else{
    if(!grades.length||grades.some(g=>!Number.isInteger(g)||g<8||g>12))return {error:'Select one or more grades for this shared event.'};
    if(subjects.some(s=>!['Mathematics','Physical Sciences'].includes(s))||subjects.some(s=>!grades.some(g=>subjectAllowed(g,s))))return {error:'Choose subjects offered in at least one selected grade.'};
  }
  const emailReminder=field(body,'emailReminder',20)||'none';
  if(!CALENDAR_REMINDERS.includes(emailReminder))return {error:'Choose a supported email reminder timing.'};
  const emailLearners=isTrue(body.emailLearners),emailGuardians=isTrue(body.emailGuardians);
  if(emailReminder==='none'&&(emailLearners||emailGuardians))return {error:'Choose a reminder time or turn off email recipients.'};
  return {value:{title,description,date,startTime,endTime,startAt,endAt,category,audience,grades,subjects,emailReminder,emailLearners,emailGuardians}};
}
function calendarSastToday(){const p=sastParts();return `${p.year}-${p.month}-${p.day}`;}
function calendarBounds(url){
  const from=url.searchParams.get('from')||calendarSastToday(),to=url.searchParams.get('to')||new Date(`${from}T12:00:00Z`).toISOString().slice(0,10);
  if(!validDate(from)||!validDate(to)||to<from||Date.parse(`${to}T00:00:00Z`)-Date.parse(`${from}T00:00:00Z`)>62*86400000)return null;
  const next=new Date(Date.parse(`${to}T12:00:00Z`)+86400000).toISOString().slice(0,10);
  return {from:calendarStart(from,'00:00'),to:calendarStart(next,'00:00')};
}
function calendarEmailStatus(){
  const configured=EMAIL_PROVIDER==='resend'&&Boolean(RESEND_API_KEY&&EMAIL_FROM);
  const mode=process.env.NODE_ENV==='production'&&process.env.PQ_CALENDAR_EMAIL_MODE==='send'&&configured?'send':configured||EMAIL_PROVIDER==='preview'?'preview':'unavailable';
  return {configured,mode,schedulerEnabled:process.env.PQ_CALENDAR_REMINDER_SCHEDULER==='1',timeZone:'Africa/Johannesburg'};
}
async function calendarAudienceRecipients(event){
  const rows=await db.prepare("SELECT id,display_name,email,grade,requested_subjects,guardian_email,guardian_email_consent FROM users WHERE account_type='learner' AND status='approved' AND access_end_date>=? ORDER BY grade,display_name").all(calendarSastToday());
  return rows.filter(user=>calendarLearnerMatches(event,user));
}
async function sendCalendarReminder(email,event,offset){
  const start=new Intl.DateTimeFormat('en-ZA',{dateStyle:'full',timeStyle:'short',timeZone:'Africa/Johannesburg'}).format(new Date(event.start_at));
  const text=`PQ Tutor calendar reminder\n\n${event.title}\n${event.category}\n${start} SAST${event.description?`\n\n${event.description}`:''}\n\nSign in to your PQ Tutor account to view your calendar.`;
  const response=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:`Bearer ${RESEND_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({from:EMAIL_FROM,to:[email],subject:`PQ Tutor reminder: ${event.title}`,text}),signal:AbortSignal.timeout(12000)});
  if(!response.ok)throw new Error('Email delivery failed.');
  return true;
}
function reminderOffsetMinutes(value){return value==='at_time'?0:value==='1_hour'?60:value==='1_day'?1440:null;}
async function processCalendarReminders({dryRun=false,eventId=null}={}){
  const state=calendarEmailStatus(),now=Date.now(),horizon=new Date(now+31*86400000).toISOString();
  let rows=await db.prepare("SELECT * FROM calendar_events WHERE owner_user_id IS NULL AND email_reminder<>'none' AND start_at>? AND start_at<=? ORDER BY start_at").all(new Date(now).toISOString(),horizon);
  if(eventId)rows=rows.filter(row=>Number(row.id)===Number(eventId));
  const preview=[];let attemptedCount=0,sentCount=0,failedCount=0;
  for(const event of rows){
    const minutes=reminderOffsetMinutes(event.email_reminder);if(minutes===null)continue;
    const scheduledMs=Date.parse(event.start_at)-minutes*60000;
    if(!dryRun&&scheduledMs>now)continue;
    const learners=await calendarAudienceRecipients(event),recipients=[];
    if(Number(event.email_learners))for(const learner of learners)if(validEmail(learner.email))recipients.push({learner,type:'learner',email:learner.email});
    if(Number(event.email_guardians))for(const learner of learners)if(Number(learner.guardian_email_consent)===1&&validEmail(learner.guardian_email||''))recipients.push({learner,type:'guardian',email:learner.guardian_email});
    if(dryRun){preview.push({eventId:Number(event.id),title:event.title,category:event.category,dateTime:event.start_at,reminder:event.email_reminder,scheduledFor:new Date(scheduledMs).toISOString(),recipients:recipients.map(r=>({name:r.learner.display_name,grade:r.learner.grade,type:r.type})),sendMode:state.mode,willSend:false});continue;}
    for(const recipient of recipients){
      const stamp=nowIso(),reminderKey=String(event.email_reminder)+':'+event.start_at;
      await db.prepare("INSERT OR IGNORE INTO calendar_reminder_deliveries(event_id,recipient_user_id,recipient_type,reminder_key,scheduled_for,status,attempted_at,created_at,updated_at) VALUES(?,?,?,?,?,'preview',NULL,?,?)").run(event.id,recipient.learner.id,recipient.type,reminderKey,new Date(scheduledMs).toISOString(),stamp,stamp);
      if(state.mode!=='send')continue;
      const claim=await db.prepare("UPDATE calendar_reminder_deliveries SET status='sending',attempted_at=?,updated_at=? WHERE event_id=? AND recipient_user_id=? AND recipient_type=? AND reminder_key=? AND status='preview'").run(stamp,stamp,event.id,recipient.learner.id,recipient.type,reminderKey);
      if(!Number(claim.changes))continue;
      attemptedCount++;
      try{await sendCalendarReminder(recipient.email,event,reminderKey);await db.prepare("UPDATE calendar_reminder_deliveries SET status='sent',updated_at=? WHERE event_id=? AND recipient_user_id=? AND recipient_type=? AND reminder_key=? AND status='sending'").run(nowIso(),event.id,recipient.learner.id,recipient.type,reminderKey);sentCount++;}
      catch{await db.prepare("UPDATE calendar_reminder_deliveries SET status='failed',updated_at=? WHERE event_id=? AND recipient_user_id=? AND recipient_type=? AND reminder_key=? AND status='sending'").run(nowIso(),event.id,recipient.learner.id,recipient.type,reminderKey);failedCount++;}
    }
  }
  return {dryRun,mode:state.mode,events:preview,eventsChecked:rows.length,attemptedCount:attemptedCount||0,sentCount:sentCount||0,failedCount:failedCount||0,externalEmailsSent:!dryRun&&(sentCount||0)>0};
}
function parseNoticeJson(value,kind){try{const parsed=JSON.parse(value||'[]');if(!Array.isArray(parsed))return[];return kind==='grades'?parsed.map(Number).filter(g=>Number.isInteger(g)&&g>=8&&g<=12):parsed.map(String).filter(s=>['Mathematics','Physical Sciences'].includes(s));}catch{return[];}}
function noticeRecord(row){const grades=parseNoticeJson(row.grades_json,'grades'),subjects=parseNoticeJson(row.subjects_json,'subjects');return {id:row.id,title:row.title,body:row.body,grade:row.grade,grades,subjects,updateType:row.update_type||'general',audience:row.audience,status:row.status,reviewRequired:Boolean(row.review_required),isSample:Boolean(row.is_sample),createdAt:row.created_at,updatedAt:row.updated_at||row.created_at};}
function noticeRowsForLearner(rows,user){
  const learnerSubjects=parseNoticeJson(user.requested_subjects,'subjects').filter(subject=>subjectAllowed(Number(user.grade),subject));
  return rows.filter(row=>{
    if(row.update_type==='general')return true;
    if(row.update_type!=='grade'||Number(row.review_required))return false;
    const grades=parseNoticeJson(row.grades_json,'grades');
    if(!grades.includes(Number(user.grade)))return false;
    const subjects=parseNoticeJson(row.subjects_json,'subjects');
    if(!subjects.length)return true;
    if(!learnerSubjects.length)return false;
    return subjects.some(subject=>subjectAllowed(Number(user.grade),subject)&&learnerSubjects.includes(subject));
  });
}
function opportunityRecord(row){return {id:row.id,category:row.category,title:row.title,provider:row.provider,eligibility:row.eligibility,openingDate:row.opening_date||'',deadline:row.deadline||'',deadlineTime:row.deadline_time||'',studyLevel:row.study_level||'',status:row.status,officialLink:row.official_url,sourceLink:row.source_url||'',lastChecked:row.last_checked,reviewedAt:row.reviewed_at||'',discoveredAt:row.discovered_at||'',duplicateOf:row.duplicate_of||null,origin:row.origin||'manual',reviewReason:row.review_reason||'',description:row.description,isSample:Boolean(row.is_sample),createdAt:row.created_at,updatedAt:row.updated_at};}
function publicOpportunityRow(row){const o=opportunityRecord(row);delete o.duplicateOf;return o;}
function field(body,name,max=3000){return typeof body[name]==='string'?body[name].trim().slice(0,max):'';}
function isTrue(value){return value===true||value==='true'||value==='on'||value==='1';}
function validKind(kind){return ['textbook','past_paper','video'].includes(kind);}
function validateResource(body,file){
  let title=field(body,'title',180);const summary=field(body,'summary',1000),content=field(body,'content',12000),topic=field(body,'topic',120)||'General',subject=field(body,'subject',40),kind=field(body,'kind',30),grade=parseGrade(body.grade),folderId=Number(body.folderId);
  if(!title&&file?.name)title=path.basename(file.name,path.extname(file.name)).replace(/[_-]+/g,' ').trim().slice(0,180);
  if(!topic||!Number.isInteger(grade)||!validKind(kind)||!subjectAllowed(grade,subject)||!Number.isSafeInteger(folderId)||folderId<1)return {error:'Choose a folder, grade, resource type, and an allowed subject.'};
  if(file){
    if(file.buffer.length<1)return {error:'The uploaded file is empty.'};
    if(file.buffer.length>MAX_UPLOAD_BYTES)return {error:'The uploaded file exceeds the 50 MB limit.'};
    const ext=path.extname(file.name).toLowerCase(),pdf=ext==='.pdf'&&file.mime==='application/pdf',video=['.mp4','.webm'].includes(ext)&&['video/mp4','video/webm','application/octet-stream'].includes(file.mime);
    if((kind==='video'&&!video)||(kind!=='video'&&!pdf))return {error:kind==='video'?'Upload an MP4 or WebM video.':'Upload a PDF for textbook and past-paper resources.'};
  }
  const externalUrl=field(body,'externalUrl',2048);
  if(!title)return {error:'Upload a file to use its filename, or enter a resource name for a link-only item.'};
  if(!file&&!validHttpsUrl(externalUrl))return {error:'Attach a supported file or enter a secure HTTPS resource link.'};
  if(externalUrl&&!validHttpsUrl(externalUrl))return {error:'Resource links must use HTTPS.'};
  return {value:{title,summary,content,topic,subject,kind,grade,folderId,externalUrl,status:body.status==='draft'?'draft':'published',isSample:isTrue(body.isSample)}};
}
async function resourceFolderIsValid(resource){
  const folder=await db.prepare('SELECT id FROM resource_folders WHERE id=? AND grade=? AND subject=?').get(resource.folderId,resource.grade,resource.subject);
  return Boolean(folder);
}
function validateSchedule(body){
  const days=['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
  const day=field(body,'day',16),time=field(body,'time',40),focus=field(body,'focus',120),format=field(body,'format',80),gradeMin=parseGrade(body.gradeMin),gradeMax=parseGrade(body.gradeMax);
  if(!days.includes(day)||!/^\d{1,2}:\d{2}\s*[–-]\s*\d{1,2}:\d{2}$/.test(time)||!focus||!format||!Number.isInteger(gradeMin)||!Number.isInteger(gradeMax)||gradeMax<gradeMin)return {error:'Choose a day, time range, subject, format, and valid grade range.'};
  for(let grade=gradeMin;grade<=gradeMax;grade++)if(!subjectAllowed(grade,focus))return {error:'The selected subject is not offered for every grade in that range. Use separate schedule entries for different subjects or grade ranges.'};
  return {value:{day,time,focus,format,gradeMin,gradeMax,isSample:isTrue(body.isSample)}};
}
function validateNotice(body){
  const title=field(body,'title',180),text=field(body,'body',4000),updateType=body.updateType;
  const status=body.status==='draft'?'draft':'published';
  if(!title||!text||!['general','grade'].includes(updateType))return {error:'Enter a title and message, then choose General (public) or Grade-specific (learners only).'};
  if(updateType==='general')return {value:{title,body:text,updateType,grades:[],subjects:[],grade:null,audience:'public',status,isSample:isTrue(body.isSample),reviewRequired:false}};
  const rawGrades=Array.isArray(body.grades)?body.grades:[],grades=[...new Set(rawGrades.map(value=>parseGrade(value)).filter(Number.isInteger))].sort((a,b)=>a-b);
  const allowedSubjects=['Mathematics','Physical Sciences'],rawSubjects=Array.isArray(body.subjects)?body.subjects:[];
  const subjects=[...new Set(rawSubjects.map(String).filter(subject=>allowedSubjects.includes(subject)))];
  if(!grades.length||grades.length!==new Set(rawGrades.map(Number)).size)return {error:'Select at least one valid grade from 8 to 12 for a Grade Update.'};
  if(rawSubjects.some(subject=>!allowedSubjects.includes(String(subject))))return {error:'Choose only Mathematics or Physical Sciences.'};
  if(subjects.some(subject=>!grades.some(grade=>subjectAllowed(grade,subject))))return {error:'The selected subject is not offered in any selected grade.'};
  return {value:{title,body:text,updateType,grades,subjects,grade:grades.length===1?grades[0]:null,audience:'learners',status,isSample:isTrue(body.isSample),reviewRequired:false}};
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
async function likelyDuplicate(title,provider,url){
  const normalizedUrl=normalizeOpportunityUrl(url);
  const rows=(await db.prepare('SELECT id,title,provider,official_url,origin FROM opportunities').all());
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
function opportunityContentMatches(row,candidate){
  const fields=[['category','category'],['title','title'],['provider','provider'],['eligibility','eligibility'],['opening_date','openingDate'],['deadline','deadline'],['deadline_time','deadlineTime'],['study_level','studyLevel'],['official_url','officialLink'],['source_url','sourceLink'],['description','description']];
  return fields.every(([stored,incoming])=>(row[stored]||null)===(candidate[incoming]||null));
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
  const update=db.prepare(`UPDATE opportunities SET category=?,title=?,provider=?,eligibility=?,opening_date=?,deadline=?,deadline_time=?,study_level=?,status=CASE WHEN status IN ('closed','expired','draft') THEN status ELSE ? END,reviewed_at=?,official_url=?,source_url=?,last_checked=?,discovered_at=COALESCE(discovered_at,?),description=?,updated_at=?,review_reason=? WHERE id=? AND origin='automatic'`);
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
    const duplicate=await likelyDuplicate(title,provider,appUrl);
    if(duplicate){
      const matched=(await db.prepare('SELECT * FROM opportunities WHERE id=?').get(duplicate));
      if(matched&&normalizeOpportunityUrl(matched.official_url)===normalizeOpportunityUrl(appUrl)&&matched.origin==='automatic'){
        const reviewedAt=opportunityContentMatches(matched,{category,title,provider,eligibility,openingDate,deadline,deadlineTime:time,studyLevel,officialLink:appUrl,sourceLink:itemSource,description})?matched.reviewed_at:null;
        (await update.run(category,title,provider,eligibility,openingDate,deadline,time,studyLevel,status,reviewedAt,appUrl,itemSource,checked,stamp,description,stamp,reviewText,duplicate));updated++;continue;
      }
      duplicates++;continue;
    }
    (await insert.run(category,title,provider,eligibility,openingDate,deadline,time,studyLevel,status,appUrl,itemSource,checked,stamp,description,stamp,stamp,null,reviewText));imported++;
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
  const candidates=Array.isArray(search.web)?search.web:[],applicationDomains=(await db.prepare("SELECT source_url FROM opportunity_sources WHERE source_type='firecrawl' AND enabled=1 AND direct_provider=1").all()).map(row=>{try{return new URL(row.source_url).hostname.toLowerCase().replace(/\.$/,'');}catch{return '';}});let imported=0,updated=0,duplicates=0,processed=0;
  const insert=db.prepare(`INSERT INTO opportunities(category,title,provider,eligibility,opening_date,deadline,deadline_time,study_level,status,official_url,source_url,last_checked,discovered_at,description,is_sample,created_at,updated_at,duplicate_of,origin,review_reason) VALUES(?,?,?,?,?,?,?,?, 'pending_review',?,?,?,?,?,0,?,?,?,'automatic',?)`);
  const update=db.prepare(`UPDATE opportunities SET category=?,title=?,provider=?,eligibility=?,opening_date=?,deadline=?,deadline_time=?,study_level=?,status=CASE WHEN status IN ('closed','expired','draft') THEN status ELSE ? END,reviewed_at=?,official_url=?,source_url=?,last_checked=?,discovered_at=COALESCE(discovered_at,?),description=?,updated_at=?,review_reason=? WHERE id=? AND origin='automatic'`);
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
    const reviewText=review.join(' '),checked=sastDate(),stamp=nowIso(),duplicate=await likelyDuplicate(title,provider,appUrl);
    if(duplicate){const matched=(await db.prepare('SELECT * FROM opportunities WHERE id=?').get(duplicate));if(matched&&appUrl&&normalizeOpportunityUrl(matched.official_url)===normalizeOpportunityUrl(appUrl)&&matched.origin==='automatic'){const reviewedAt=opportunityContentMatches(matched,{category,title,provider,eligibility,openingDate,deadline,deadlineTime,studyLevel,officialLink:appUrl,sourceLink,description})?matched.reviewed_at:null,nextStatus=reviewedAt?'published':'pending_review';(await update.run(category,title,provider,eligibility,openingDate,deadline,deadlineTime,studyLevel,nextStatus,reviewedAt,appUrl,sourceLink,checked,stamp,description,stamp,reviewText,duplicate));updated++;}else duplicates++;continue;}
    (await insert.run(category,title,provider,eligibility,openingDate,deadline,deadlineTime,studyLevel,appUrl,sourceLink,checked,stamp,description,stamp,stamp,null,reviewText));imported++;processed++;
  }
  if(!candidates.length)return {imported,updated,duplicates};
  if(processed===0&&imported===0&&updated===0&&duplicates===0)throw new Error('Firecrawl search returned no candidate pages that passed the official-domain and robots checks.');
  return {imported,updated,duplicates};
}
async function runOpportunityDiscovery(trigger='manual'){
  await refreshOpportunityStatuses();
  const started=nowIso(),result=(await db.prepare('INSERT INTO opportunity_discovery_runs(started_at,trigger) VALUES(?,?)').run(started,trigger)),runId=Number(result.lastInsertRowid),sources=(await db.prepare('SELECT * FROM opportunity_sources WHERE enabled=1 ORDER BY id').all());let imported=0,updated=0,duplicates=0,errors=0;
  for(const source of sources){const attempted=nowIso();try{const counts=await fetchOpportunitySource(source);imported+=counts.imported;updated+=counts.updated;duplicates+=counts.duplicates;(await db.prepare('UPDATE opportunity_sources SET last_attempted_at=?,last_success_at=?,last_error=NULL,updated_at=? WHERE id=?').run(attempted,nowIso(),nowIso(),source.id));}catch(error){errors++;(await db.prepare('UPDATE opportunity_sources SET last_attempted_at=?,last_error=?,updated_at=? WHERE id=?').run(attempted,String(error.message||'Source check failed.').slice(0,500),nowIso(),source.id));}}
  (await db.prepare('UPDATE opportunity_discovery_runs SET finished_at=?,source_count=?,imported_count=?,error_count=? WHERE id=?').run(nowIso(),sources.length,imported,errors,runId));
  return {runId,sourceCount:sources.length,importedCount:imported,updatedCount:updated,duplicateCount:duplicates,errorCount:errors,finishedAt:nowIso()};
}
async function runScheduledOpportunityDiscovery(){
  const p=sastParts(),day=new Date(`${p.year}-${p.month}-${p.day}T12:00:00+02:00`).getDay(),days=(process.env.PQ_OPPORTUNITY_RUN_DAYS||'1,4').split(',').map(Number),at=(process.env.PQ_OPPORTUNITY_RUN_TIME||'06:00').split(':'),slot=`${p.year}-${p.month}-${p.day}`;
  if(!days.includes(day)||Number(p.hour)!==Number(at[0])||Number(p.minute)<Number(at[1]))return;
  const state=(await db.prepare('SELECT last_scheduled_slot FROM opportunity_discovery_state WHERE id=1').get());if(state?.last_scheduled_slot===slot)return;
  (await db.prepare('UPDATE opportunity_discovery_state SET last_scheduled_slot=? WHERE id=1').run(slot));
  await runOpportunityDiscovery('scheduled');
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
async function refreshOpportunityStatuses(){
  const now=sastParts(),today=`${now.year}-${now.month}-${now.day}`,minute=`${now.hour}:${now.minute}`;
  (await db.prepare("UPDATE opportunities SET status='expired',updated_at=? WHERE status='published' AND deadline IS NOT NULL AND (deadline<? OR (deadline=? AND COALESCE(deadline_time,'23:59')<=?))").run(nowIso(),today,today,minute));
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
async function expireLearnerIfNeeded(user) {
  if(accountType(user)==='learner' && user.status==='approved' && user.access_end_date && user.access_end_date < todayIso()) {
    (await db.prepare("UPDATE users SET status='ended',updated_at=? WHERE id=? AND status='approved'").run(nowIso(),user.id));
    (await db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id));
    await recordEvent(null,user.id,'automatic_end_date_reached',{accessEndDate:user.access_end_date});
    user.status='ended';
  }
  return user;
}
async function getSessionUser(req) {
  const raw=cookies(req)[COOKIE_NAME];
  if(!raw || raw.length<40) return null;
  const tokenHash=crypto.createHash('sha256').update(raw).digest('hex');
  const row=(await db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?').get(tokenHash,nowIso()));
  return row ? await expireLearnerIfNeeded(row) : null;
}
async function requireUser(req,res) { const user=await getSessionUser(req); if(!user){fail(res,401,'authentication_required','Sign in to continue.');return null;}return user; }
async function requireStaff(req,res) { const user=await requireUser(req,res);if(!user)return null;const type=accountType(user);if(!['admin','tutor'].includes(type)){fail(res,403,'forbidden','This area is only available to approved tutor/admin accounts.');return null;}if(user.status==='pending'){fail(res,403,'approval_required','Your staff account is pending main admin approval.');return null;}if(user.status!=='approved'){fail(res,403,'account_inactive','This staff account is not active. Contact the main admin.');return null;}return user; }
async function requireAdmin(req,res) { const user=await requireUser(req,res);if(!user)return null;if(accountType(user)!=='admin'){fail(res,403,'forbidden','This area is only available to the main admin.');return null;}if(user.status!=='approved'){fail(res,403,'account_inactive','This account is not active.');return null;}return user; }
async function requireApprovedLearner(req,res) { const user=await requireUser(req,res);if(!user)return null;if(accountType(user)!=='learner'){fail(res,403,'forbidden','This area is only available to approved learner accounts.');return null;}if(user.status==='pending'){fail(res,403,'approval_required','Your account is pending main admin approval. Learning materials are not available yet.');return null;}if(user.status==='suspended'){fail(res,403,'account_suspended','Your learner access is suspended. Contact PQ Tutor staff.');return null;}if(user.status==='ended'){fail(res,403,'access_ended','Your learner access has ended. Contact PQ Tutor staff if you think this is a mistake.');return null;}if(user.status!=='approved'||!user.grade||!user.access_end_date){fail(res,403,'approval_required','Your account is not approved for learner access.');return null;}return user; }
function samplePublicPaths(pathname) { return {'/':'index.html','/index.html':'index.html','/styles.css':'styles.css','/opportunities-page.css':'opportunities-page.css','/schedule-page.css':'schedule-page.css','/calendar.css':'calendar.css','/app.js':'app.js','/calendar.js':'calendar.js','/assessments.js':'assessments.js','/pq-tutor-logo.png':'pq-tutor-logo.png','/pq-tutor-profile.png':'pq-tutor-profile.png','/pq-tutor-curiosity-hero.png':'pq-tutor-curiosity-hero.png','/pq-tutor-hoodie.png':'pq-tutor-hoodie.png','/hero-flask.png':'hero-flask.png','/hero-formulas.png':'hero-formulas.png','/hero-classroom.png':'hero-classroom.png','/pq-mathematics-background.png':'pq-mathematics-background.png','/pq-physics-study-background.png':'pq-physics-study-background.png','/pq-student-opportunities-background.png':'pq-student-opportunities-background.png'}[pathname]; }
function serveStatic(req,res,url) {
  const name=samplePublicPaths(url.pathname);
  if(!name){res.writeHead(404,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'});res.end('Not found');return;}
  const ext=path.extname(name);
  const type=ext==='.html'?'text/html; charset=utf-8':ext==='.css'?'text/css; charset=utf-8':ext==='.js'?'text/javascript; charset=utf-8':'image/png';
  res.writeHead(200,{'Content-Type':type,'Cache-Control':name==='index.html'?'no-cache':'public, max-age=3600'});
  fs.createReadStream(path.join(ROOT,name)).pipe(res);
}
function storedFilePath(storageName){
  if(typeof storageName!=='string'||!/^[-a-f0-9]{36}\.(pdf|mp4|webm|png|jpg|webp)$/.test(storageName))return null;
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
    const user=await getSessionUser(req);
    if(!user)return json(res,200,{authenticated:false});
    return json(res,200,{authenticated:true,user:cleanUser(user)});
  }
  if(method==='GET'&&url.pathname==='/api/setup-status'){
    const available=(await db.prepare("SELECT 1 AS exists_flag FROM users WHERE account_type='admin' LIMIT 1").get())===undefined;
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
      (await db.exec('BEGIN IMMEDIATE'));
      if((await db.prepare("SELECT 1 FROM users WHERE account_type='admin' LIMIT 1").get())){
        (await db.exec('ROLLBACK'));
        return fail(res,409,'admin_setup_closed','The initial admin account has already been created. Sign in instead.');
      }
      const stamp=nowIso();
      const result=(await db.prepare("INSERT INTO users(display_name,email,password_hash,role,account_type,status,grade,access_end_date,created_at,updated_at) VALUES(?,?,?,'admin','admin','approved',NULL,NULL,?,?)").run(name,email,encoded,stamp,stamp));
      user=(await db.prepare('SELECT * FROM users WHERE id=?').get(Number(result.lastInsertRowid)));
      await recordEvent(user.id,user.id,'admin_account_created');
      (await db.exec('COMMIT'));
    }catch(error){try{(await db.exec('ROLLBACK'))}catch{}if(String(error.message).includes('UNIQUE'))return fail(res,409,'email_in_use','An account with that email already exists.');throw error;}
    const token=crypto.randomBytes(32).toString('base64url'),tokenHash=crypto.createHash('sha256').update(token).digest('hex');
    const expiresAt=new Date(Date.now()+SESSION_HOURS*3600*1000).toISOString();
    (await db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)').run(tokenHash,user.id,expiresAt,nowIso()));
    return json(res,201,{created:true,authenticated:true,user:cleanUser(user)},{'Set-Cookie':sessionCookie(token),'Cache-Control':'no-store'});
  }
  if(method==='POST'&&url.pathname==='/api/password-reset/request'){
    if(!rateLimit(req,'password-reset-request',8,15*60*1000))return fail(res,429,'rate_limited','Too many reset requests. Please wait before trying again.');
    if(!RESET_PREVIEW_AVAILABLE&&EMAIL_PROVIDER!=='resend')return fail(res,503,'password_reset_unavailable','Email password recovery is not configured yet. Please contact your tutor/admin.');
    if(EMAIL_PROVIDER==='resend'&&(!RESEND_API_KEY||!EMAIL_FROM))return fail(res,503,'password_reset_unavailable','Email password recovery is not configured yet. Please contact your tutor/admin.');
    const body=await readBody(req),email=typeof body.email==='string'?body.email.trim().toLowerCase():'';
    if(!validEmail(email))return fail(res,400,'invalid_email','Enter the email address registered to your learner account.');
    const generic={accepted:true,message:'If a learner account matches that email, a reset code has been sent. The code expires in 10 minutes.'};
    const user=(await db.prepare("SELECT id,email FROM users WHERE email=? AND account_type='learner'").get(email));
    if(!user)return json(res,200,generic);
    const stamp=nowIso();
    const code=String(crypto.randomInt(0,1000000)).padStart(6,'0');
    const codeHash=await hashPassword(code),expiresAt=new Date(Date.now()+10*60*1000).toISOString();
    try{
      (await db.exec('BEGIN IMMEDIATE'));
      const existing=(await db.prepare('SELECT created_at FROM password_reset_codes WHERE user_id=?').get(user.id));
      if(existing&&Date.now()-Date.parse(existing.created_at)<60*1000){(await db.exec('ROLLBACK'));return json(res,200,generic);}
      (await db.prepare('INSERT INTO password_reset_codes(user_id,code_hash,expires_at,attempts,created_at,used_at) VALUES(?,?,?,0,?,NULL) ON CONFLICT(user_id) DO UPDATE SET code_hash=excluded.code_hash,expires_at=excluded.expires_at,attempts=0,created_at=excluded.created_at,used_at=NULL').run(user.id,codeHash,expiresAt,stamp));
      (await db.exec('COMMIT'));
    }catch(error){try{(await db.exec('ROLLBACK'))}catch{}throw error;}
    try{
      const delivery=await deliverPasswordResetCode(email,code);
      if(delivery==='preview')return json(res,200,{...generic,previewCode:code,previewOnly:true});
      return json(res,200,generic);
    }catch(error){
      (await db.prepare('DELETE FROM password_reset_codes WHERE user_id=? AND created_at=?').run(user.id,stamp));
      console.error('Password reset email delivery failed:',error.message);
      return json(res,200,generic);
    }
  }
  if(method==='POST'&&url.pathname==='/api/password-reset/confirm'){
    if(!rateLimit(req,'password-reset-confirm',20,15*60*1000))return fail(res,429,'rate_limited','Too many reset attempts. Request a new code later.');
    const body=await readBody(req),email=typeof body.email==='string'?body.email.trim().toLowerCase():'',code=typeof body.code==='string'?body.code.trim():'',password=body.password;
    if(!validEmail(email)||!/^\d{6}$/.test(code)||typeof password!=='string'||password.length<10||password.length>128)return fail(res,400,'invalid_reset','Check the email, six-digit code, and new password.');
    const user=(await db.prepare("SELECT id FROM users WHERE email=? AND account_type='learner'").get(email));
    const reset=user?(await db.prepare('SELECT * FROM password_reset_codes WHERE user_id=?').get(user.id)):null;
    const valid=!!reset&&!reset.used_at&&reset.attempts<5&&reset.expires_at>nowIso()&&await verifyPassword(code,reset.code_hash);
    if(!valid){if(reset&&!reset.used_at&&reset.attempts<5)(await db.prepare('UPDATE password_reset_codes SET attempts=attempts+1 WHERE user_id=?').run(user.id));return fail(res,400,'invalid_reset','That reset code is invalid or expired. Request a new code and try again.');}
    const passwordHash=await hashPassword(password),stamp=nowIso();
    try{
      (await db.exec('BEGIN IMMEDIATE'));
      const current=(await db.prepare('SELECT * FROM password_reset_codes WHERE user_id=?').get(user.id));
      if(!current||current.used_at||current.attempts>=5||current.expires_at<=stamp){(await db.exec('ROLLBACK'));return fail(res,400,'invalid_reset','That reset code is invalid or expired. Request a new code and try again.');}
      if(current.code_hash!==reset.code_hash){(await db.exec('ROLLBACK'));return fail(res,400,'invalid_reset','That reset code is invalid or expired. Request a new code and try again.');}
      (await db.prepare('UPDATE users SET password_hash=?,updated_at=? WHERE id=?').run(passwordHash,stamp,user.id));
      (await db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id));
      (await db.prepare('UPDATE password_reset_codes SET used_at=? WHERE user_id=?').run(stamp,user.id));
      await recordEvent(null,user.id,'password_reset_by_learner');
      (await db.exec('COMMIT'));
    }catch(error){try{(await db.exec('ROLLBACK'))}catch{}throw error;}
    return json(res,200,{reset:true,message:'Your password has been changed. Sign in with your new password.'});
  }
  if(method==='POST'&&url.pathname==='/api/register'){
    if(!rateLimit(req,'register',8,60*60*1000))return fail(res,429,'rate_limited','Too many registration attempts. Try again later.');
    const body=await readBody(req);
    const name=typeof body.name==='string'?body.name.trim():'';
    const email=typeof body.email==='string'?body.email.trim().toLowerCase():'';
    const password=body.password;
    const accountType=body.accountType===undefined?'learner':body.accountType;
    if(!['learner','tutor'].includes(accountType))return fail(res,400,'invalid_account_type','Choose learner or tutor registration. The main admin account cannot be created here.');
    const requestedGrade=Number(body.grade);
    const allowedSubjects=requestedGrade>=8&&requestedGrade<=9?['Mathematics']:requestedGrade>=10&&requestedGrade<=12?['Mathematics','Physical Sciences']:[];
    const submittedSubjects=Array.isArray(body.subjects)?body.subjects:[body.subjects].filter(Boolean);
    const subjects=[...new Set(submittedSubjects)];
    const tutorSubjectsRaw=Array.isArray(body.tutorSubjects)?body.tutorSubjects:[body.tutorSubjects].filter(Boolean);
    const tutorSubjects=[...new Set(tutorSubjectsRaw)];
    const enrollmentType=body.enrollmentType;
    const guardianName=typeof body.guardianName==='string'?body.guardianName.trim():'';
    const guardianRelationship=typeof body.guardianRelationship==='string'?body.guardianRelationship.trim():'';
    const guardianPhone=typeof body.guardianPhone==='string'?body.guardianPhone.trim():'';
    const guardianEmail=typeof body.guardianEmail==='string'?body.guardianEmail.trim().toLowerCase():'';
    const guardianEmailConsent=isTrue(body.guardianEmailConsent);
    const tutorPhone=typeof body.tutorPhone==='string'?body.tutorPhone.trim():'';
    const tutorBackground=typeof body.tutorBackground==='string'?body.tutorBackground.trim():'';
    if(!name||name.length>80)return fail(res,400,'invalid_name','Enter a name using 1 to 80 characters.');
    if(!validEmail(email))return fail(res,400,'invalid_email','Enter a valid email address.');
    if(typeof password!=='string'||password.length<10||password.length>128)return fail(res,400,'invalid_password','Use a password between 10 and 128 characters.');
    if(accountType==='learner'){
      if(!Number.isInteger(requestedGrade)||requestedGrade<8||requestedGrade>12)return fail(res,400,'invalid_grade','Choose a grade from 8 to 12.');
      if(subjects.length<1||subjects.some(subject=>!allowedSubjects.includes(subject)))return fail(res,400,'invalid_subjects','Choose at least one subject available for the selected grade.');
      if(!['Full-time','Part-time'].includes(enrollmentType))return fail(res,400,'invalid_enrollment_type','Choose Full-time or Part-time enrollment.');
      if(!guardianName||guardianName.length>80)return fail(res,400,'invalid_guardian_name','Enter a parent or guardian name using 1 to 80 characters.');
      if(!guardianRelationship||guardianRelationship.length>40)return fail(res,400,'invalid_guardian_relationship','Enter the parent or guardian’s relationship to the learner.');
      if(!guardianPhone||guardianPhone.length>30||!/^[+\d\s().-]+$/.test(guardianPhone)||guardianPhone.replace(/\D/g,'').length<7)return fail(res,400,'invalid_guardian_phone','Enter a valid parent or guardian phone number.');
      if(guardianEmail&&!validEmail(guardianEmail))return fail(res,400,'invalid_guardian_email','Enter a valid parent or guardian email address, or leave it blank.');
      if(guardianEmailConsent&&!guardianEmail)return fail(res,400,'guardian_email_consent_requires_email','Enter the guardian email address before recording consent.');
    }else{
      if(!tutorPhone||tutorPhone.length>30||!/^[+\d\s().-]+$/.test(tutorPhone)||tutorPhone.replace(/\D/g,'').length<7)return fail(res,400,'invalid_tutor_phone','Enter a valid tutor contact number.');
      if(tutorSubjects.length<1||tutorSubjects.some(subject=>!['Mathematics','Physical Sciences'].includes(subject)))return fail(res,400,'invalid_tutor_subjects','Choose at least one subject you can tutor.');
      if(tutorBackground.length>600)return fail(res,400,'invalid_tutor_background','Keep the tutoring background statement under 600 characters.');
    }
    const encoded=await hashPassword(password), stamp=nowIso();
    try {
      const values=`VALUES(?,?,?,'learner',?,'pending',NULL,${Array(8).fill('?').join(',')},NULL,${Array(5).fill('?').join(',')})`;
      const result=(await db.prepare(`INSERT INTO users(display_name,email,password_hash,role,account_type,status,grade,requested_grade,requested_subjects,enrollment_type,guardian_name,guardian_relationship,guardian_phone,guardian_email,guardian_email_consent,access_end_date,tutor_phone,tutor_subjects,tutor_background,created_at,updated_at) ${values}`).run(name,email,encoded,accountType,accountType==='learner'?requestedGrade:null,accountType==='learner'?JSON.stringify(subjects):'[]',accountType==='learner'?enrollmentType:null,accountType==='learner'?guardianName:'',accountType==='learner'?guardianRelationship:'',accountType==='learner'?guardianPhone:'',accountType==='learner'?(guardianEmail||null):null,accountType==='learner'&&guardianEmailConsent?1:0,accountType==='tutor'?tutorPhone:'',accountType==='tutor'?JSON.stringify(tutorSubjects):'[]',accountType==='tutor'?tutorBackground:'',stamp,stamp));
      await recordEvent(null,Number(result.lastInsertRowid),accountType==='tutor'?'tutor_registered':'registered');
      return json(res,201,{created:true,status:'pending',accountType,message:accountType==='tutor'?'Your tutor account request is pending main admin approval. You can sign in after it is approved.':'Your learner account is pending main admin approval. You cannot access learner materials yet.'});
    } catch(e) { if(String(e.message).includes('UNIQUE'))return fail(res,409,'email_in_use','An account with that email already exists.');throw e; }
  }
  const loginAudience=url.pathname==='/api/login/learner'?'learner':url.pathname==='/api/login/staff'?'staff':null;
  if(method==='POST'&&(url.pathname==='/api/login'||loginAudience)){
    if(!rateLimit(req,'login',12,15*60*1000))return fail(res,429,'rate_limited','Too many sign-in attempts. Try again later.');
    const body=await readBody(req), email=typeof body.email==='string'?body.email.trim().toLowerCase():'';
    const password=typeof body.password==='string'?body.password:'';
    if(email.length>254||password.length>128)return fail(res,400,'invalid_credentials','Check the email or username and password and try again.');
    const user=(await db.prepare('SELECT * FROM users WHERE lower(email)=? OR lower(COALESCE(username,\'\'))=? ORDER BY CASE WHEN lower(email)=? THEN 0 ELSE 1 END LIMIT 1').get(email,email,email));
    const ok=await verifyPassword(password,user?.password_hash||dummyHash);
    if(!user||!ok)return fail(res,401,'invalid_credentials','Check the email and password and try again.');
    const type=accountType(user);
    if(loginAudience&&(loginAudience==='learner'?type!=='learner':!['admin','tutor'].includes(type))){
      const message=loginAudience==='learner'
        ?'This is the learner sign-in page. Use Tutor/Admin sign-in for a staff account.'
        :'This is the Tutor/Admin sign-in page. Use learner sign-in for a learner account.';
      return fail(res,403,'wrong_signin_route',message);
    }
    if(loginAudience==='staff'&&type==='tutor'&&user.status==='pending')return fail(res,403,'approval_required','Your tutor account is waiting for main admin approval. You can sign in after it is approved.');
    await expireLearnerIfNeeded(user);
    if(user.status==='pending')return fail(res,403,'approval_required',type==='tutor'?'Your tutor account is waiting for main admin approval. You can sign in after it is approved.':'Your learner account is waiting for main admin approval. You can sign in after it is approved.');
    if(user.status==='suspended')return fail(res,403,'account_suspended','This account is suspended. Contact PQ Tutor staff.');
    if(user.status==='ended')return fail(res,403,'access_ended','Learner access has ended. Contact PQ Tutor staff if you think this is a mistake.');
    const token=crypto.randomBytes(32).toString('base64url'), tokenHash=crypto.createHash('sha256').update(token).digest('hex');
    const expiresAt=new Date(Date.now()+SESSION_HOURS*3600*1000).toISOString();
    (await db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)').run(tokenHash,user.id,expiresAt,nowIso()));
    json(res,200,{authenticated:true,user:cleanUser(user)},{'Set-Cookie':sessionCookie(token),'Cache-Control':'no-store'});
    return;
  }
  if(method==='POST'&&url.pathname==='/api/logout'){
    const token=cookies(req)[COOKIE_NAME];if(token)(await db.prepare('DELETE FROM sessions WHERE token_hash=?').run(crypto.createHash('sha256').update(token).digest('hex')));
    return json(res,200,{loggedOut:true},{'Set-Cookie':clearSessionCookie()});
  }
  if(method==='GET'&&url.pathname==='/api/public/schedules'){
    const rows=(await db.prepare('SELECT id,day,time,focus,format,grade_min,grade_max,is_sample FROM schedules ORDER BY CASE day WHEN \'Monday\' THEN 1 WHEN \'Tuesday\' THEN 2 WHEN \'Wednesday\' THEN 3 WHEN \'Thursday\' THEN 4 WHEN \'Friday\' THEN 5 WHEN \'Saturday\' THEN 6 ELSE 7 END,time,grade_min').all());
    return json(res,200,{schedules:rows.map(scheduleRecord)});
  }
  if(method==='GET'&&url.pathname==='/api/public/updates'){
    const rows=(await db.prepare("SELECT id,title,body,grade,audience,status,is_sample,created_at,updated_at,update_type,grades_json,subjects_json,review_required FROM notices WHERE status='published' AND update_type='general' AND review_required=0 ORDER BY created_at DESC").all());
    return json(res,200,{updates:rows.map(noticeRecord)});
  }
  if(method==='GET'&&url.pathname==='/api/public/opportunities'){
    await refreshOpportunityStatuses();
    const rows=(await db.prepare("SELECT * FROM opportunities WHERE status='published' AND reviewed_at IS NOT NULL ORDER BY category,title").all()).filter(row=>{const d=opportunityDeadlineInfo(row);return !d||d.at>=Date.now();});
    return json(res,200,{opportunities:rows.map(publicOpportunityRow)});
  }
  if(method==='GET'&&url.pathname==='/api/public/opportunity-directory'){
    const links=(await db.prepare('SELECT id,name,description,url FROM opportunity_directory_links WHERE enabled=1 ORDER BY lower(name),id').all());
    return json(res,200,{links});
  }
  if(method==='GET'&&url.pathname==='/api/public/opportunities/closing-soon'){
    await refreshOpportunityStatuses();
    const windows=opportunityReminderWindows(),max=windows.at(-1)||30;
    const rows=(await db.prepare("SELECT * FROM opportunities WHERE status='published' AND reviewed_at IS NOT NULL AND deadline IS NOT NULL AND deadline<>'' ORDER BY deadline,deadline_time,title").all()).map(row=>({row,deadlineInfo:opportunityDeadlineInfo(row)})).filter(x=>x.deadlineInfo&&x.deadlineInfo.at>=Date.now()&&x.deadlineInfo.days<=max).map(x=>({...publicOpportunityRow(x.row),daysRemaining:x.deadlineInfo.days,reminderWindow:windows.find(w=>x.deadlineInfo.days<=w)||max}));
    return json(res,200,{opportunities:rows,reminderWindows:windows,timeZone:'Africa/Johannesburg'});
  }
  if(method==='POST'&&url.pathname==='/api/public/parent-feedback'){
    if(!rateLimitAnonymousFeedback())return fail(res,429,'feedback_rate_limited','The anonymous feedback form has reached its short-term submission limit. Please try again later.');
    const body=await readBody(req),category=field(body,'category',40),message=field(body,'message',3000);
    if(!['Request','Complaint','Other'].includes(category)||message.length<10)return fail(res,400,'invalid_feedback','Choose a category and write at least 10 characters.');
    (await db.prepare("INSERT INTO anonymous_feedback(category,message,status,created_at) VALUES(?,?,'new',?)").run(category,message,nowIso()));
    return json(res,201,{submitted:true,message:'Your anonymous message was received. It contains no sender details.'});
  }
  if(method==='GET'&&url.pathname==='/api/learner/calendar'){
    const user=await requireApprovedLearner(req,res);if(!user)return;
    const bounds=calendarBounds(url);if(!bounds)return fail(res,400,'invalid_calendar_range','Choose a valid calendar date range of at most 62 days.');
    const [eventRows,scheduleRows]=await Promise.all([
      db.prepare('SELECT * FROM calendar_events WHERE start_at>=? AND start_at<? AND (owner_user_id IS NULL OR owner_user_id=?) ORDER BY start_at').all(bounds.from,bounds.to,user.id),
      db.prepare("SELECT id,day,time,focus,format,grade_min,grade_max,is_sample FROM schedules WHERE grade_min<=? AND grade_max>=? ORDER BY id").all(user.grade,user.grade)
    ]);
    const events=eventRows.filter(row=>calendarLearnerMatches(row,user)).map(calendarEventRecord);
    return json(res,200,{events,schedules:scheduleRows.map(scheduleRecord),timeZone:'Africa/Johannesburg'});
  }
  if(method==='POST'&&url.pathname==='/api/learner/calendar/events'){
    const user=await requireApprovedLearner(req,res);if(!user)return;
    const validated=validateCalendarEvent(await readBody(req),{personal:true});if(validated.error)return fail(res,400,'invalid_calendar_event',validated.error);
    const v=validated.value,stamp=nowIso(),result=await db.prepare("INSERT INTO calendar_events(owner_user_id,created_by,title,description,start_at,end_at,category,audience,grades_json,subjects_json,email_reminder,email_learners,email_guardians,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'private','[]','[]','none',0,0,?,?)").run(user.id,user.id,v.title,v.description,v.startAt,v.endAt,v.category,stamp,stamp);
    const row=await db.prepare('SELECT * FROM calendar_events WHERE id=? AND owner_user_id=?').get(Number(result.lastInsertRowid),user.id);
    return json(res,201,{event:calendarEventRecord(row)});
  }
  const learnerCalendarMatch=url.pathname.match(/^\/api\/learner\/calendar\/events\/(\d+)$/);
  if(learnerCalendarMatch&&['PATCH','DELETE'].includes(method)){
    const user=await requireApprovedLearner(req,res);if(!user)return;const id=Number(learnerCalendarMatch[1]);
    const current=await db.prepare("SELECT * FROM calendar_events WHERE id=? AND owner_user_id=? AND audience='private'").get(id,user.id);
    if(!current)return fail(res,404,'calendar_event_not_found','Personal calendar item not found.');
    if(method==='DELETE'){await db.prepare('DELETE FROM calendar_events WHERE id=? AND owner_user_id=?').run(id,user.id);return json(res,200,{deleted:true});}
    const validated=validateCalendarEvent(await readBody(req),{personal:true});if(validated.error)return fail(res,400,'invalid_calendar_event',validated.error);
    const v=validated.value;await db.prepare("UPDATE calendar_events SET title=?,description=?,start_at=?,end_at=?,category=?,updated_at=? WHERE id=? AND owner_user_id=? AND audience='private'").run(v.title,v.description,v.startAt,v.endAt,v.category,nowIso(),id,user.id);
    const row=await db.prepare('SELECT * FROM calendar_events WHERE id=? AND owner_user_id=?').get(id,user.id);
    return json(res,200,{event:calendarEventRecord(row)});
  }
  if(method==='GET'&&url.pathname==='/api/learner/data'){
    const user=await requireApprovedLearner(req,res);if(!user)return;
    const [resourceRows,folderRows,noticeRows,scheduleRows,quizRows,assessmentRows]=await Promise.all([
      db.prepare("SELECT r.*,f.name AS folder_name FROM resources r LEFT JOIN resource_folders f ON f.id=r.folder_id WHERE r.status='published' AND r.grade=? AND ((r.grade BETWEEN 8 AND 9 AND r.subject='Mathematics') OR (r.grade BETWEEN 10 AND 12 AND r.subject IN ('Mathematics','Physical Sciences'))) ORDER BY r.subject,f.name,r.topic,r.title").all(user.grade),
      db.prepare("SELECT f.id,f.grade,f.subject,f.name FROM resource_folders f WHERE f.grade=? AND ((f.grade BETWEEN 8 AND 9 AND f.subject='Mathematics') OR (f.grade BETWEEN 10 AND 12 AND f.subject IN ('Mathematics','Physical Sciences'))) ORDER BY f.subject,f.name").all(user.grade),
      db.prepare("SELECT id,title,body,grade,audience,status,is_sample,created_at,updated_at,update_type,grades_json,subjects_json,review_required FROM notices WHERE status='published' AND review_required=0 AND update_type IN ('general','grade') ORDER BY created_at DESC").all(),
      db.prepare("SELECT id,day,time,focus,format,grade_min,grade_max,is_sample FROM schedules WHERE grade_min<=? AND grade_max>=? ORDER BY CASE day WHEN 'Monday' THEN 1 WHEN 'Tuesday' THEN 2 WHEN 'Wednesday' THEN 3 WHEN 'Thursday' THEN 4 WHEN 'Friday' THEN 5 WHEN 'Saturday' THEN 6 ELSE 7 END,time").all(user.grade,user.grade),
      db.prepare('SELECT id,title,subject,questions_json FROM quizzes WHERE grade IS NULL OR grade=? ORDER BY id').all(user.grade),
      db.prepare("SELECT q.*,a.id AS attempt_id,a.started_at AS attempt_started_at,a.submitted_at AS attempt_submitted_at,a.score AS attempt_score,a.total AS attempt_total FROM online_quizzes q LEFT JOIN quiz_attempts a ON a.quiz_id=q.id AND a.learner_id=? WHERE q.status='published' AND q.grade=? ORDER BY q.created_at DESC").all(user.id,user.grade)
    ]);
    const resources=resourceRows.map(resourceRecord);
    const notices=noticeRowsForLearner(noticeRows,user).map(noticeRecord);
    const schedules=scheduleRows.map(scheduleRecord);
    const quizzes=quizRows.map(q=>({id:q.id,title:q.title,subject:q.subject,questions:JSON.parse(q.questions_json).map(({question,options})=>({question,options}))}));
    const assessments=assessmentRows.map(row=>publicLearnerQuiz(row,row.attempt_id?{id:row.attempt_id,started_at:row.attempt_started_at,submitted_at:row.attempt_submitted_at,score:row.attempt_score,total:row.attempt_total}:null));
    return json(res,200,{user:{name:user.display_name,grade:user.grade,accessEndDate:user.access_end_date},resources,folders:folderRows.map(f=>({id:f.id,grade:f.grade,subject:f.subject,name:f.name})),notices,schedules,quizzes,assessments});
  }
  if(method==='GET'&&url.pathname==='/api/learner/profile'){
    const user=await requireApprovedLearner(req,res);if(!user)return;
    const subjects=parseCalendarJson(user.requested_subjects,'subjects').filter(subject=>subjectAllowed(Number(user.grade),subject));
    return json(res,200,{profile:{name:user.display_name,username:user.username||'',email:user.email,phone:user.learner_phone||'',grade:user.grade,subjects,guardianName:user.guardian_name||'',guardianRelationship:user.guardian_relationship||'',guardianPhone:user.guardian_phone||'',guardianEmail:user.guardian_email||'',hasProfilePicture:Boolean(user.profile_picture_storage)}});
  }
  if(method==='PATCH'&&url.pathname==='/api/learner/profile'){
    const user=await requireApprovedLearner(req,res);if(!user)return;
    const validated=validateLearnerProfile(await readBody(req));if(validated.error)return fail(res,400,'invalid_profile',validated.error);
    const p=validated.value,guardianEmail=p.guardianEmail||null;
    const existing=p.username?await db.prepare("SELECT id FROM users WHERE lower(username)=? AND id<>?").get(p.username,user.id):null;
    if(existing)return fail(res,409,'username_in_use','That username is already in use. Choose another one.');
    try{await db.prepare("UPDATE users SET display_name=?,username=?,learner_phone=?,guardian_name=?,guardian_relationship=?,guardian_phone=?,guardian_email=?,guardian_email_consent=CASE WHEN COALESCE(guardian_email,'')<>? THEN 0 ELSE guardian_email_consent END,updated_at=? WHERE id=? AND account_type='learner'").run(p.name,p.username||null,p.learnerPhone,p.guardianName,p.guardianRelationship,p.guardianPhone,guardianEmail,p.guardianEmail,nowIso(),user.id);}
    catch(error){if(error.code==='23505'||/unique/i.test(error.message||''))return fail(res,409,'username_in_use','That username is already in use. Choose another one.');throw error;}
    await recordEvent(user.id,user.id,'learner_profile_updated');
    const saved=await db.prepare('SELECT * FROM users WHERE id=?').get(user.id),subjects=parseCalendarJson(saved.requested_subjects,'subjects').filter(subject=>subjectAllowed(Number(saved.grade),subject));
    return json(res,200,{profile:{name:saved.display_name,username:saved.username||'',email:saved.email,phone:saved.learner_phone||'',grade:saved.grade,subjects,guardianName:saved.guardian_name||'',guardianRelationship:saved.guardian_relationship||'',guardianPhone:saved.guardian_phone||'',guardianEmail:saved.guardian_email||'',hasProfilePicture:Boolean(saved.profile_picture_storage)}});
  }
  if(method==='POST'&&url.pathname==='/api/learner/profile/email/request'){
    const user=await requireApprovedLearner(req,res);if(!user)return;
    if(!rateLimit(req,`profile-email-request-${user.id}`,5,15*60*1000))return fail(res,429,'rate_limited','Too many email change requests. Please wait before trying again.');
    if(!RESET_PREVIEW_AVAILABLE&&(EMAIL_PROVIDER!=='resend'||!RESEND_API_KEY||!EMAIL_FROM))return fail(res,503,'email_verification_unavailable','Email verification is not configured. Your sign-in email has not changed.');
    const body=await readBody(req),newEmail=typeof body.newEmail==='string'?body.newEmail.trim().toLowerCase():'',password=typeof body.currentPassword==='string'?body.currentPassword:'';
    if(!validEmail(newEmail))return fail(res,400,'invalid_email','Enter a valid email address.');
    if(!await verifyPassword(password,user.password_hash))return fail(res,401,'current_password_incorrect','Enter your current password to request an email change.');
    if(newEmail===String(user.email).toLowerCase())return fail(res,400,'email_unchanged','Enter a different email address.');
    if(await db.prepare('SELECT id FROM users WHERE lower(email)=? AND id<>?').get(newEmail,user.id))return fail(res,409,'email_in_use','That email address is already attached to an account.');
    const stamp=nowIso(),code=String(crypto.randomInt(0,1000000)).padStart(6,'0'),codeHash=await hashPassword(code),expiresAt=new Date(Date.now()+10*60*1000).toISOString();
    await db.prepare('INSERT INTO learner_email_change_codes(user_id,new_email,code_hash,expires_at,attempts,created_at) VALUES(?,?,?,?,0,?) ON CONFLICT(user_id) DO UPDATE SET new_email=excluded.new_email,code_hash=excluded.code_hash,expires_at=excluded.expires_at,attempts=0,created_at=excluded.created_at').run(user.id,newEmail,codeHash,expiresAt,stamp);
    try{const delivery=await deliverLearnerEmailChangeCode(newEmail,code);return json(res,200,{verificationRequired:true,message:delivery==='preview'?'Local preview only: no email was sent. Enter the displayed test code to confirm the new address.':'A verification code was sent to the new email address.',...(delivery==='preview'?{previewCode:code,previewOnly:true}:{})});}
    catch{await db.prepare('DELETE FROM learner_email_change_codes WHERE user_id=? AND created_at=?').run(user.id,stamp);console.error('Learner email verification delivery failed.');return fail(res,503,'email_verification_failed','We could not send the verification code. Your sign-in email has not changed.');}
  }
  if(method==='POST'&&url.pathname==='/api/learner/profile/email/confirm'){
    const user=await requireApprovedLearner(req,res);if(!user)return;
    if(!rateLimit(req,`profile-email-confirm-${user.id}`,12,15*60*1000))return fail(res,429,'rate_limited','Too many verification attempts. Request a new code later.');
    const body=await readBody(req),code=typeof body.code==='string'?body.code.trim():'';if(!/^\d{6}$/.test(code))return fail(res,400,'invalid_email_code','Enter the six-digit verification code.');
    const pending=await db.prepare('SELECT * FROM learner_email_change_codes WHERE user_id=?').get(user.id),valid=!!pending&&pending.attempts<5&&pending.expires_at>nowIso()&&await verifyPassword(code,pending.code_hash);
    if(!valid){if(pending&&pending.attempts<5)await db.prepare('UPDATE learner_email_change_codes SET attempts=attempts+1 WHERE user_id=?').run(user.id);return fail(res,400,'invalid_email_code','That code is invalid or expired. Request a new code and try again.');}
    if(await db.prepare('SELECT id FROM users WHERE lower(email)=? AND id<>?').get(pending.new_email.toLowerCase(),user.id))return fail(res,409,'email_in_use','That email address is already attached to an account. Request a code for another address.');
    try{await db.exec('BEGIN IMMEDIATE');await db.prepare("UPDATE users SET email=?,updated_at=? WHERE id=? AND account_type='learner'").run(pending.new_email,nowIso(),user.id);await db.prepare('DELETE FROM learner_email_change_codes WHERE user_id=?').run(user.id);await db.exec('COMMIT');}
    catch(error){try{await db.exec('ROLLBACK');}catch{}if(error.code==='23505'||/unique/i.test(error.message||''))return fail(res,409,'email_in_use','That email address is already attached to an account.');throw error;}
    await recordEvent(user.id,user.id,'learner_email_changed');return json(res,200,{email:pending.new_email,message:'Your sign-in email has been updated.'});
  }
  if(method==='GET'&&url.pathname==='/api/learner/profile-picture'){
    const user=await requireApprovedLearner(req,res);if(!user)return;
    if(!user.profile_picture_storage)return fail(res,404,'profile_picture_not_found','No profile picture is available.');
    return sendProtectedProfilePicture(res,user.profile_picture_storage);
  }
  if(method==='PUT'&&url.pathname==='/api/learner/profile-picture'){
    const user=await requireApprovedLearner(req,res);if(!user)return;
    const {files}=await readMultipart(req,{maxFileBytes:MAX_PROFILE_PICTURE_BYTES}),file=files.picture,validated=validateProfilePicture(file);
    if(validated.error)return fail(res,400,'invalid_profile_picture',validated.error);
    const storageName=saveProfilePicture(file,validated.value),previous=user.profile_picture_storage;
    try{await db.prepare("UPDATE users SET profile_picture_storage=?,updated_at=? WHERE id=? AND account_type='learner'").run(storageName,nowIso(),user.id);}
    catch(error){removeStoredFile(storageName);throw error;}
    if(previous&&previous!==storageName)removeStoredFile(previous);
    await recordEvent(user.id,user.id,'learner_profile_picture_changed');
    return json(res,200,{hasProfilePicture:true});
  }
  if(method==='DELETE'&&url.pathname==='/api/learner/profile-picture'){
    const user=await requireApprovedLearner(req,res);if(!user)return;
    await db.prepare("UPDATE users SET profile_picture_storage=NULL,updated_at=? WHERE id=? AND account_type='learner'").run(nowIso(),user.id);
    if(user.profile_picture_storage)removeStoredFile(user.profile_picture_storage);
    await recordEvent(user.id,user.id,'learner_profile_picture_removed');
    return json(res,200,{hasProfilePicture:false});
  }
  if(method==='POST'&&url.pathname==='/api/learner/quizzes'){
    const user=await requireApprovedLearner(req,res);if(!user)return;const body=await readBody(req),quizId=Number(body.quizId);
    const quiz=(await db.prepare("SELECT * FROM online_quizzes WHERE id=? AND status='published' AND grade=?").get(quizId,user.grade));if(!quiz)return fail(res,404,'quiz_not_found','That quiz is not available for your grade.');
    const previous=(await db.prepare('SELECT id,submitted_at FROM quiz_attempts WHERE quiz_id=? AND learner_id=?').get(quizId,user.id));if(previous)return fail(res,409,'attempt_exists','This quiz attempt has already been started.');
    const result=(await db.prepare('INSERT INTO quiz_attempts(quiz_id,learner_id,total,started_at) VALUES(?,?,?,?)').run(quiz.id,user.id,JSON.parse(quiz.questions_json).length,nowIso()));
    return json(res,201,{attempt:{id:Number(result.lastInsertRowid),quizId:quiz.id,title:quiz.title,durationMinutes:quiz.duration_minutes,startedAt:nowIso(),questions:JSON.parse(quiz.questions_json).map(({question,options})=>({question,options}))}});
  }
  const learnerAttemptMatch=url.pathname.match(/^\/api\/learner\/quiz-attempts\/(\d+)$/);
  if(learnerAttemptMatch&&method==='GET'){
    const user=await requireApprovedLearner(req,res);if(!user)return;const attemptId=Number(learnerAttemptMatch[1]),attempt=(await db.prepare('SELECT a.*,q.questions_json,q.duration_minutes,q.title FROM quiz_attempts a JOIN online_quizzes q ON q.id=a.quiz_id WHERE a.id=? AND a.learner_id=?').get(attemptId,user.id));
    if(!attempt)return fail(res,404,'attempt_not_found','Quiz attempt not found.');if(attempt.submitted_at)return fail(res,409,'attempt_submitted','This quiz has already been submitted.');
    const remaining=Math.max(0,Math.ceil((Date.parse(attempt.started_at)+attempt.duration_minutes*60*1000-Date.now())/1000));if(!remaining){const questions=JSON.parse(attempt.questions_json),answers=JSON.parse(attempt.answers_json);const score=answers.reduce((sum,a,i)=>sum+(a!==null&&a===questions[i]?.correctIndex?1:0),0);(await db.prepare('UPDATE quiz_attempts SET score=?,submitted_at=? WHERE id=?').run(score,nowIso(),attemptId));return fail(res,410,'attempt_expired','The timed attempt has expired and was closed.');}
    return json(res,200,{attempt:{id:attempt.id,quizId:attempt.quiz_id,title:attempt.title,durationMinutes:attempt.duration_minutes,remainingSeconds:remaining,answers:JSON.parse(attempt.answers_json),questions:JSON.parse(attempt.questions_json).map(({question,options})=>({question,options}))}});
  }
  const learnerAttemptDraft=url.pathname.match(/^\/api\/learner\/quiz-attempts\/(\d+)\/draft$/);
  if(learnerAttemptDraft&&method==='PATCH'){
    const user=await requireApprovedLearner(req,res);if(!user)return;const attemptId=Number(learnerAttemptDraft[1]),attempt=(await db.prepare('SELECT a.*,q.questions_json,q.duration_minutes FROM quiz_attempts a JOIN online_quizzes q ON q.id=a.quiz_id WHERE a.id=? AND a.learner_id=?').get(attemptId,user.id));
    if(!attempt)return fail(res,404,'attempt_not_found','Quiz attempt not found.');if(attempt.submitted_at)return fail(res,409,'attempt_submitted','This quiz has already been submitted.');
    if(Date.now()-Date.parse(attempt.started_at)>=attempt.duration_minutes*60*1000)return fail(res,409,'attempt_expired','Time is up. Submit the attempt to close it.');
    const questions=JSON.parse(attempt.questions_json),answers=(await readBody(req)).answers;if(!Array.isArray(answers)||answers.length!==questions.length||answers.some((a,i)=>a!==null&&(!Number.isInteger(a)||a<0||a>=questions[i].options.length)))return fail(res,400,'invalid_answers','Save one selected option per question, or leave it blank.');
    (await db.prepare('UPDATE quiz_attempts SET answers_json=? WHERE id=?').run(JSON.stringify(answers),attemptId));return json(res,200,{saved:true});
  }
  const learnerSubmitMatch=url.pathname.match(/^\/api\/learner\/quiz-attempts\/(\d+)\/submit$/);
  if(method==='POST'&&learnerSubmitMatch){
    const user=await requireApprovedLearner(req,res);if(!user)return;const attemptId=Number(learnerSubmitMatch[1]),attempt=(await db.prepare('SELECT a.*,q.questions_json,q.duration_minutes,q.grade,q.status AS quiz_status FROM quiz_attempts a JOIN online_quizzes q ON q.id=a.quiz_id WHERE a.id=? AND a.learner_id=?').get(attemptId,user.id));
    if(!attempt)return fail(res,404,'attempt_not_found','Quiz attempt not found.');if(attempt.submitted_at)return fail(res,409,'attempt_submitted','This quiz has already been submitted.');
    const questions=JSON.parse(attempt.questions_json),answers=(await readBody(req)).answers;
    if(!Array.isArray(answers)||answers.length!==questions.length||answers.some((a,i)=>a!==null&&(!Number.isInteger(a)||a<0||a>=questions[i].options.length)))return fail(res,400,'invalid_answers','Submit one selected option for each question or leave it blank.');
    const submittedAt=nowIso();if(Date.now()-Date.parse(attempt.started_at)>attempt.duration_minutes*60*1000){const saved=JSON.parse(attempt.answers_json),expiredScore=saved.reduce((sum,a,i)=>sum+(a!==null&&a===questions[i]?.correctIndex?1:0),0);(await db.prepare('UPDATE quiz_attempts SET score=?,submitted_at=? WHERE id=?').run(expiredScore,submittedAt,attemptId));return fail(res,409,'attempt_expired','Time is up. The attempt was closed. Results appear after the teacher release time.');}
    const score=answers.reduce((sum,answer,i)=>sum+(answer===questions[i].correctIndex?1:0),0);
    (await db.prepare('UPDATE quiz_attempts SET answers_json=?,score=?,submitted_at=? WHERE id=?').run(JSON.stringify(answers),score,submittedAt,attemptId));
    return json(res,200,{submitted:true,scoreVisible:false,message:'Your attempt was submitted. Your result will appear after the teacher release time.'});
  }
  if(method==='GET'&&url.pathname==='/api/learner/quiz-results'){
    const user=await requireApprovedLearner(req,res);if(!user)return;
    const rows=(await db.prepare('SELECT a.id,a.score,a.total,a.submitted_at,q.title,q.subject,q.topic,q.release_at FROM quiz_attempts a JOIN online_quizzes q ON q.id=a.quiz_id WHERE a.learner_id=? AND a.submitted_at IS NOT NULL ORDER BY a.submitted_at DESC').all(user.id));
    return json(res,200,{results:rows.filter(r=>Date.parse(r.release_at)<=Date.now()).map(r=>({id:r.id,title:r.title,subject:r.subject,topic:r.topic,score:r.score,total:r.total,submittedAt:r.submitted_at}))});
  }
  const learnerFileMatch=url.pathname.match(/^\/api\/learner\/resources\/(\d+)\/file$/);
  if(method==='GET'&&learnerFileMatch){
    const user=await requireApprovedLearner(req,res);if(!user)return;
    const resource=(await db.prepare("SELECT * FROM resources WHERE id=? AND status='published' AND grade=? AND subject IN ('Mathematics','Physical Sciences')").get(Number(learnerFileMatch[1]),user.grade));
    if(!resource)return fail(res,404,'resource_not_found','That resource is not available for your grade.');
    return sendProtectedFile(req,res,url,resource);
  }
  const adminResourceFileMatch=url.pathname.match(/^\/api\/admin\/resources\/(\d+)\/file$/);
  if(method==='GET'&&adminResourceFileMatch){
    const admin=await requireStaff(req,res);if(!admin)return;
    const resource=(await db.prepare('SELECT * FROM resources WHERE id=?').get(Number(adminResourceFileMatch[1])));
    if(!resource)return fail(res,404,'resource_not_found','Resource not found.');
    return sendProtectedFile(req,res,url,resource);
  }
  if(url.pathname==='/api/admin/resource-folders'&&method==='GET'){
    const admin=await requireStaff(req,res);if(!admin)return;
    const folders=await db.prepare(`SELECT f.id,f.grade,f.subject,f.name,
      (SELECT COUNT(*) FROM resources r WHERE r.folder_id=f.id) AS resource_count
      FROM resource_folders f ORDER BY f.grade,f.subject,f.name`).all();
    return json(res,200,{folders:folders.map(f=>({id:f.id,grade:f.grade,subject:f.subject,name:f.name,resourceCount:Number(f.resource_count)||0}))});
  }
  if(url.pathname==='/api/admin/resource-folders'&&method==='POST'){
    const admin=await requireStaff(req,res);if(!admin)return;
    const body=await readBody(req),grade=parseGrade(body.grade),subject=field(body,'subject',40),name=field(body,'name',80);
    if(!Number.isInteger(grade)||!subjectAllowed(grade,subject)||!name)return fail(res,400,'invalid_resource_folder','Choose a valid grade and subject and enter a folder name of up to 80 characters.');
    const duplicate=await db.prepare('SELECT id FROM resource_folders WHERE grade=? AND subject=? AND lower(name)=lower(?)').get(grade,subject,name);
    if(duplicate)return fail(res,409,'resource_folder_exists','A folder with that name already exists for this grade and subject.');
    const stamp=nowIso();
    try{
      const result=await db.prepare('INSERT INTO resource_folders(grade,subject,name,created_at,updated_at) VALUES(?,?,?,?,?)').run(grade,subject,name,stamp,stamp);
      const folder=await db.prepare('SELECT id,grade,subject,name FROM resource_folders WHERE id=?').get(Number(result.lastInsertRowid));
      await recordEvent(admin.id,admin.id,'resource_folder_created',{folderId:Number(folder.id),grade,subject});
      return json(res,201,{folder});
    }catch(error){if(/unique|duplicate/i.test(String(error.message)))return fail(res,409,'resource_folder_exists','A folder with that name already exists for this grade and subject.');throw error;}
  }
  const adminResourceFolderMatch=url.pathname.match(/^\/api\/admin\/resource-folders\/(\d+)$/);
  if(adminResourceFolderMatch&&['PATCH','DELETE'].includes(method)){
    const admin=await requireStaff(req,res);if(!admin)return;
    const id=Number(adminResourceFolderMatch[1]),folder=await db.prepare('SELECT * FROM resource_folders WHERE id=?').get(id);
    if(!folder)return fail(res,404,'resource_folder_not_found','Folder not found.');
    if(method==='DELETE'){
      const used=await db.prepare('SELECT COUNT(*) AS count FROM resources WHERE folder_id=?').get(id);
      if(Number(used.count)>0)return fail(res,409,'resource_folder_not_empty','Move or remove the folder’s resources before deleting it.');
      await db.prepare('DELETE FROM resource_folders WHERE id=?').run(id);
      await recordEvent(admin.id,admin.id,'resource_folder_deleted',{folderId:id,grade:folder.grade,subject:folder.subject});
      return json(res,200,{deleted:true});
    }
    const body=await readBody(req),name=field(body,'name',80);
    if(!name)return fail(res,400,'invalid_resource_folder','Enter a folder name of up to 80 characters.');
    const duplicate=await db.prepare('SELECT id FROM resource_folders WHERE grade=? AND subject=? AND lower(name)=lower(?) AND id<>?').get(folder.grade,folder.subject,name,id);
    if(duplicate)return fail(res,409,'resource_folder_exists','A folder with that name already exists for this grade and subject.');
    await db.prepare('UPDATE resource_folders SET name=?,updated_at=? WHERE id=?').run(name,nowIso(),id);
    return json(res,200,{folder:{id,grade:folder.grade,subject:folder.subject,name}});
  }
  if(method==='GET'&&url.pathname==='/api/admin/resources'){
    const admin=await requireStaff(req,res);if(!admin)return;
    return json(res,200,{resources:(await db.prepare('SELECT r.*,f.name AS folder_name FROM resources r LEFT JOIN resource_folders f ON f.id=r.folder_id ORDER BY r.grade,r.subject,f.name,r.topic,r.title').all()).map(resourceRecord)});
  }
  if(method==='POST'&&url.pathname==='/api/admin/resources'){
    const admin=await requireStaff(req,res);if(!admin)return;
    const {fields,files}=await readMultipart(req),file=files.file||null;
    // Folder uploads only need the folder ID and file. Derive audience metadata
    // from the selected folder so this compact flow cannot be blocked by the
    // full resource editor's grade/subject/title fields.
    const folderId=Number(fields.folderId),folder=Number.isSafeInteger(folderId)&&folderId>0
      ?await db.prepare('SELECT id,grade,subject FROM resource_folders WHERE id=?').get(folderId)
      :null;
    if(!folder)return fail(res,400,'invalid_resource_folder','Open a folder before uploading a file.');
    fields.grade=String(folder.grade);fields.subject=folder.subject;fields.folderId=String(folder.id);
    fields.topic=fields.topic||'General';
    if(!fields.kind)fields.kind=file&&['.mp4','.webm'].includes(path.extname(file.name).toLowerCase())?'video':file&&/past[ _-]?paper/i.test(file.name)?'past_paper':'textbook';
    if(!fields.title&&file)fields.title=file.name;
    const validated=validateResource(fields,file);
    if(validated.error)return fail(res,400,'invalid_resource',validated.error);
    if(!await resourceFolderIsValid(validated.value))return fail(res,400,'invalid_resource_folder','Choose a folder for the selected grade and subject.');
    let storageName=null;try{
      if(file)storageName=saveUploadedFile(file);
      const v=validated.value,stamp=nowIso();
      const result=(await db.prepare('INSERT INTO resources(title,subject,summary,grade,content,created_at,topic,kind,status,is_sample,external_url,file_name,storage_name,mime_type,file_size,updated_at,folder_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(v.title,v.subject,v.summary,v.grade,v.content||v.summary,stamp,v.topic,v.kind,v.status,v.isSample?1:0,v.externalUrl||null,file?.name||null,storageName,file?.mime||null,file?.buffer.length||null,stamp,v.folderId));
      await recordEvent(admin.id,admin.id,'resource_created',{resourceId:Number(result.lastInsertRowid),grade:v.grade,subject:v.subject});
      return json(res,201,{resource:resourceRecord((await db.prepare('SELECT r.*,f.name AS folder_name FROM resources r LEFT JOIN resource_folders f ON f.id=r.folder_id WHERE r.id=?').get(Number(result.lastInsertRowid))))});
    }catch(error){if(storageName)removeStoredFile(storageName);throw error;}
  }
  const adminResourceMatch=url.pathname.match(/^\/api\/admin\/resources\/(\d+)$/);
  if(adminResourceMatch&&['PATCH','DELETE'].includes(method)){
    const admin=await requireStaff(req,res);if(!admin)return;
    const id=Number(adminResourceMatch[1]),current=(await db.prepare('SELECT * FROM resources WHERE id=?').get(id));
    if(!current)return fail(res,404,'resource_not_found','Resource not found.');
    if(method==='DELETE'){
      (await db.prepare('DELETE FROM resources WHERE id=?').run(id));if(current.storage_name)removeStoredFile(current.storage_name);
      await recordEvent(admin.id,admin.id,'resource_deleted',{resourceId:id});return json(res,200,{deleted:true});
    }
    const {fields,files}=await readMultipart(req),newFile=files.file||null,removeFile=fields.removeFile==='true'||fields.removeFile==='on';
    const retained=!newFile&&!removeFile&&Boolean(current.storage_name);
    const fileForValidation=newFile||(retained?{name:current.file_name,mime:current.mime_type,buffer:{length:current.file_size||0}}:null);
    const validated=validateResource(fields,fileForValidation);if(validated.error)return fail(res,400,'invalid_resource',validated.error);
    if(!await resourceFolderIsValid(validated.value))return fail(res,400,'invalid_resource_folder','Choose a folder for the selected grade and subject.');
    let newStorage=null;try{
      if(newFile)newStorage=saveUploadedFile(newFile);
      const v=validated.value,stamp=nowIso(),storage=newFile?newStorage:retained?current.storage_name:null;
      (await db.prepare('UPDATE resources SET title=?,subject=?,summary=?,grade=?,content=?,topic=?,kind=?,status=?,is_sample=?,external_url=?,file_name=?,storage_name=?,mime_type=?,file_size=?,updated_at=?,folder_id=? WHERE id=?').run(v.title,v.subject,v.summary,v.grade,v.content||v.summary,v.topic,v.kind,v.status,v.isSample?1:0,v.externalUrl||null,newFile?newFile.name:retained?current.file_name:null,storage,newFile?newFile.mime:retained?current.mime_type:null,newFile?newFile.buffer.length:retained?current.file_size:null,stamp,v.folderId,id));
      if(current.storage_name&&current.storage_name!==storage)removeStoredFile(current.storage_name);
      await recordEvent(admin.id,admin.id,'resource_updated',{resourceId:id,grade:v.grade,subject:v.subject});
      return json(res,200,{resource:resourceRecord((await db.prepare('SELECT r.*,f.name AS folder_name FROM resources r LEFT JOIN resource_folders f ON f.id=r.folder_id WHERE r.id=?').get(id)))});
    }catch(error){if(newStorage)removeStoredFile(newStorage);throw error;}
  }
  if(method==='GET'&&url.pathname==='/api/admin/calendar'){
    const admin=await requireStaff(req,res);if(!admin)return;
    const bounds=calendarBounds(url);if(!bounds)return fail(res,400,'invalid_calendar_range','Choose a valid calendar date range of at most 62 days.');
    const [events,schedules]=await Promise.all([
      db.prepare('SELECT * FROM calendar_events WHERE owner_user_id IS NULL AND start_at>=? AND start_at<? ORDER BY start_at').all(bounds.from,bounds.to),
      db.prepare('SELECT id,day,time,focus,format,grade_min,grade_max,is_sample FROM schedules ORDER BY id').all()
    ]);
    const email=calendarEmailStatus();
    return json(res,200,{events:events.map(calendarEventRecord),schedules:schedules.map(scheduleRecord),email,timeZone:'Africa/Johannesburg'});
  }
  if(method==='POST'&&url.pathname==='/api/admin/calendar/preview'){
    const admin=await requireStaff(req,res);if(!admin)return;
    const validated=validateCalendarEvent(await readBody(req));if(validated.error)return fail(res,400,'invalid_calendar_event',validated.error);
    const v=validated.value,event={owner_user_id:null,audience:v.audience,grades_json:JSON.stringify(v.grades),subjects_json:JSON.stringify(v.subjects)};
    const learners=await calendarAudienceRecipients(event),guardianCount=v.emailGuardians?learners.filter(u=>Number(u.guardian_email_consent)===1&&validEmail(u.guardian_email||'')).length:0;
    return json(res,200,{timeZone:'Africa/Johannesburg',audience:v.audience,learners:learners.map(u=>({name:u.display_name,grade:u.grade})),learnerCount:learners.length,guardianEmailCount:guardianCount,email:calendarEmailStatus(),notice:'Guardian reminders are included only for accounts with recorded guardian consent.'});
  }
  if(method==='POST'&&url.pathname==='/api/admin/calendar/reminder-preview'){
    const admin=await requireStaff(req,res);if(!admin)return;
    const body=await readBody(req),eventId=body.eventId===undefined||body.eventId===''?null:Number(body.eventId);
    if(eventId!==null&&(!Number.isInteger(eventId)||eventId<1))return fail(res,400,'invalid_event_id','Choose a valid calendar event.');
    const result=await processCalendarReminders({dryRun:true,eventId});
    return json(res,200,{...result,note:'Dry run only. No email was sent and no delivery state was changed.'});
  }
  if(method==='POST'&&url.pathname==='/api/admin/calendar/events'){
    const admin=await requireStaff(req,res);if(!admin)return;
    const validated=validateCalendarEvent(await readBody(req));if(validated.error)return fail(res,400,'invalid_calendar_event',validated.error);
    const v=validated.value,stamp=nowIso();
    const result=await db.prepare('INSERT INTO calendar_events(owner_user_id,created_by,title,description,start_at,end_at,category,audience,grades_json,subjects_json,email_reminder,email_learners,email_guardians,created_at,updated_at) VALUES(NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(admin.id,v.title,v.description,v.startAt,v.endAt,v.category,v.audience,JSON.stringify(v.grades),JSON.stringify(v.subjects),v.emailReminder,v.emailLearners?1:0,v.emailGuardians?1:0,stamp,stamp);
    const id=Number(result.lastInsertRowid),row=await db.prepare('SELECT * FROM calendar_events WHERE id=? AND owner_user_id IS NULL').get(id);
    await recordEvent(admin.id,admin.id,'calendar_event_created',{eventId:id,audience:v.audience,grades:v.grades,subjects:v.subjects});
    return json(res,201,{event:calendarEventRecord(row)});
  }
  const adminCalendarMatch=url.pathname.match(/^\/api\/admin\/calendar\/events\/(\d+)$/);
  if(adminCalendarMatch&&['PATCH','DELETE'].includes(method)){
    const admin=await requireStaff(req,res);if(!admin)return;const id=Number(adminCalendarMatch[1]);
    const current=await db.prepare('SELECT * FROM calendar_events WHERE id=? AND owner_user_id IS NULL').get(id);
    if(!current)return fail(res,404,'calendar_event_not_found','Shared calendar event not found.');
    if(method==='DELETE'){await db.prepare('DELETE FROM calendar_events WHERE id=? AND owner_user_id IS NULL').run(id);await recordEvent(admin.id,admin.id,'calendar_event_deleted',{eventId:id});return json(res,200,{deleted:true});}
    const validated=validateCalendarEvent(await readBody(req));if(validated.error)return fail(res,400,'invalid_calendar_event',validated.error);
    const v=validated.value;await db.prepare('UPDATE calendar_events SET title=?,description=?,start_at=?,end_at=?,category=?,audience=?,grades_json=?,subjects_json=?,email_reminder=?,email_learners=?,email_guardians=?,updated_at=? WHERE id=? AND owner_user_id IS NULL').run(v.title,v.description,v.startAt,v.endAt,v.category,v.audience,JSON.stringify(v.grades),JSON.stringify(v.subjects),v.emailReminder,v.emailLearners?1:0,v.emailGuardians?1:0,nowIso(),id);
    await recordEvent(admin.id,admin.id,'calendar_event_updated',{eventId:id,audience:v.audience,grades:v.grades,subjects:v.subjects});
    const row=await db.prepare('SELECT * FROM calendar_events WHERE id=? AND owner_user_id IS NULL').get(id);
    return json(res,200,{event:calendarEventRecord(row)});
  }
  if(method==='GET'&&url.pathname==='/api/admin/schedules'){
    const admin=await requireStaff(req,res);if(!admin)return;
    return json(res,200,{schedules:(await db.prepare('SELECT * FROM schedules ORDER BY id').all()).map(scheduleRecord)});
  }
  if(method==='POST'&&url.pathname==='/api/admin/schedules'){
    const admin=await requireStaff(req,res);if(!admin)return;
    const body=await readBody(req),v=validateSchedule(body);if(v.error)return fail(res,400,'invalid_schedule',v.error);
    const s=v.value,result=(await db.prepare('INSERT INTO schedules(day,time,focus,format,grade_min,grade_max,is_sample) VALUES(?,?,?,?,?,?,?)').run(s.day,s.time,s.focus,s.format,s.gradeMin,s.gradeMax,s.isSample?1:0));
    await recordEvent(admin.id,admin.id,'schedule_created',{scheduleId:Number(result.lastInsertRowid)});return json(res,201,{schedule:scheduleRecord((await db.prepare('SELECT * FROM schedules WHERE id=?').get(Number(result.lastInsertRowid))))});
  }
  const adminScheduleMatch=url.pathname.match(/^\/api\/admin\/schedules\/(\d+)$/);
  if(adminScheduleMatch&&['PATCH','DELETE'].includes(method)){
    const admin=await requireStaff(req,res);if(!admin)return;
    const id=Number(adminScheduleMatch[1]),current=(await db.prepare('SELECT * FROM schedules WHERE id=?').get(id));if(!current)return fail(res,404,'schedule_not_found','Schedule not found.');
    if(method==='DELETE'){(await db.prepare('DELETE FROM schedules WHERE id=?').run(id));await recordEvent(admin.id,admin.id,'schedule_deleted',{scheduleId:id});return json(res,200,{deleted:true});}
    const v=validateSchedule(await readBody(req));if(v.error)return fail(res,400,'invalid_schedule',v.error);const s=v.value;
    (await db.prepare('UPDATE schedules SET day=?,time=?,focus=?,format=?,grade_min=?,grade_max=?,is_sample=? WHERE id=?').run(s.day,s.time,s.focus,s.format,s.gradeMin,s.gradeMax,s.isSample?1:0,id));
    await recordEvent(admin.id,admin.id,'schedule_updated',{scheduleId:id});return json(res,200,{schedule:scheduleRecord((await db.prepare('SELECT * FROM schedules WHERE id=?').get(id)))});
  }
  if(method==='GET'&&url.pathname==='/api/admin/updates'){
    const admin=await requireStaff(req,res);if(!admin)return;
    return json(res,200,{updates:(await db.prepare('SELECT id,title,body,grade,audience,status,is_sample,created_at,updated_at,update_type,grades_json,subjects_json,review_required FROM notices ORDER BY created_at DESC').all()).map(noticeRecord)});
  }
  if(method==='POST'&&url.pathname==='/api/admin/updates'){
    const admin=await requireStaff(req,res);if(!admin)return;
    const v=validateNotice(await readBody(req));if(v.error)return fail(res,400,'invalid_update',v.error);const n=v.value,stamp=nowIso();
    const result=(await db.prepare('INSERT INTO notices(title,body,grade,created_at,audience,status,is_sample,updated_at,update_type,grades_json,subjects_json,review_required) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(n.title,n.body,n.grade,stamp,n.audience,n.status,n.isSample?1:0,stamp,n.updateType,JSON.stringify(n.grades),JSON.stringify(n.subjects),0));
    await recordEvent(admin.id,admin.id,'update_created',{updateId:Number(result.lastInsertRowid)});return json(res,201,{update:noticeRecord((await db.prepare('SELECT id,title,body,grade,audience,status,is_sample,created_at,updated_at,update_type,grades_json,subjects_json,review_required FROM notices WHERE id=?').get(Number(result.lastInsertRowid))))});
  }
  const adminUpdateMatch=url.pathname.match(/^\/api\/admin\/updates\/(\d+)(?:\/(email-preview))?$/);
  if(adminUpdateMatch&&method==='POST'&&adminUpdateMatch[2]==='email-preview'){
    const admin=await requireStaff(req,res);if(!admin)return;
    const row=(await db.prepare('SELECT id,title,body,grade,audience,status,is_sample,created_at,updated_at,update_type,grades_json,subjects_json,review_required FROM notices WHERE id=?').get(Number(adminUpdateMatch[1])));if(!row)return fail(res,404,'update_not_found','Update not found.');
    const notice=noticeRecord(row),recipientGroup=notice.updateType==='general'?'Public audience':'Matching approved learners only',gradeTarget=notice.updateType==='general'?'Everyone (public)':`Grades ${notice.grades.join(', ')||'not assigned'} · ${notice.subjects.length?notice.subjects.join(', '):'all subjects'}`;
    const preview={mode:'preview_only',sent:false,recipientGroup,gradeTarget,subject:`PQ Tutor update: ${row.title}`,body:row.body,note:'Preview generated locally. No email addresses were selected and no message was sent.'};
    (await db.prepare('INSERT INTO email_previews(notice_id,actor_id,preview_json,created_at) VALUES(?,?,?,?)').run(row.id,admin.id,JSON.stringify(preview),nowIso()));
    return json(res,200,{preview});
  }
  if(adminUpdateMatch&&['PATCH','DELETE'].includes(method)&&!adminUpdateMatch[2]){
    const admin=await requireStaff(req,res);if(!admin)return;const id=Number(adminUpdateMatch[1]),current=(await db.prepare('SELECT id FROM notices WHERE id=?').get(id));if(!current)return fail(res,404,'update_not_found','Update not found.');
    if(method==='DELETE'){(await db.prepare('DELETE FROM notices WHERE id=?').run(id));await recordEvent(admin.id,admin.id,'update_deleted',{updateId:id});return json(res,200,{deleted:true});}
    const v=validateNotice(await readBody(req));if(v.error)return fail(res,400,'invalid_update',v.error);const n=v.value;
    (await db.prepare('UPDATE notices SET title=?,body=?,grade=?,audience=?,status=?,is_sample=?,updated_at=?,update_type=?,grades_json=?,subjects_json=?,review_required=? WHERE id=?').run(n.title,n.body,n.grade,n.audience,n.status,n.isSample?1:0,nowIso(),n.updateType,JSON.stringify(n.grades),JSON.stringify(n.subjects),0,id));
    await recordEvent(admin.id,admin.id,'update_updated',{updateId:id});return json(res,200,{update:noticeRecord((await db.prepare('SELECT id,title,body,grade,audience,status,is_sample,created_at,updated_at,update_type,grades_json,subjects_json,review_required FROM notices WHERE id=?').get(id)))});
  }
  if(method==='GET'&&url.pathname==='/api/admin/opportunities'){
    const admin=await requireAdmin(req,res);if(!admin)return;await refreshOpportunityStatuses();
    return json(res,200,{opportunities:(await db.prepare("SELECT * FROM opportunities ORDER BY CASE status WHEN 'pending_review' THEN 0 WHEN 'draft' THEN 1 WHEN 'published' THEN 2 ELSE 3 END,deadline,title").all()).map(opportunityRecord)});
  }
  if(method==='POST'&&url.pathname==='/api/admin/opportunities'){
    const admin=await requireAdmin(req,res);if(!admin)return;const v=validateOpportunity(await readBody(req));if(v.error)return fail(res,400,'invalid_opportunity',v.error);const o=v.value,stamp=nowIso();
    const result=(await db.prepare('INSERT INTO opportunities(category,title,provider,eligibility,opening_date,deadline,deadline_time,study_level,status,official_url,source_url,last_checked,reviewed_at,discovered_at,description,is_sample,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(o.category,o.title,o.provider,o.eligibility,o.openingDate,o.deadline,o.deadlineTime,o.studyLevel,o.status,o.officialLink,o.sourceLink,o.lastChecked,o.status==='published'?stamp:null,null,o.description,o.isSample?1:0,stamp,stamp));
    await recordEvent(admin.id,admin.id,'opportunity_created',{opportunityId:Number(result.lastInsertRowid)});return json(res,201,{opportunity:opportunityRecord((await db.prepare('SELECT * FROM opportunities WHERE id=?').get(Number(result.lastInsertRowid))))});
  }
  const adminOpportunityMatch=url.pathname.match(/^\/api\/admin\/opportunities\/(\d+)$/);
  if(adminOpportunityMatch&&['PATCH','DELETE'].includes(method)){
    const admin=await requireAdmin(req,res);if(!admin)return;const id=Number(adminOpportunityMatch[1]),current=(await db.prepare('SELECT id FROM opportunities WHERE id=?').get(id));if(!current)return fail(res,404,'opportunity_not_found','Opportunity not found.');
    if(method==='DELETE'){(await db.prepare('DELETE FROM opportunities WHERE id=?').run(id));await recordEvent(admin.id,admin.id,'opportunity_deleted',{opportunityId:id});return json(res,200,{deleted:true});}
    const v=validateOpportunity(await readBody(req));if(v.error)return fail(res,400,'invalid_opportunity',v.error);const o=v.value;
    (await db.prepare("UPDATE opportunities SET category=?,title=?,provider=?,eligibility=?,opening_date=?,deadline=?,deadline_time=?,study_level=?,status=?,official_url=?,source_url=?,last_checked=?,description=?,is_sample=?,review_reason=CASE WHEN ?='published' THEN '' ELSE review_reason END,reviewed_at=CASE WHEN ?='published' THEN ? ELSE reviewed_at END,updated_at=? WHERE id=?").run(o.category,o.title,o.provider,o.eligibility,o.openingDate,o.deadline,o.deadlineTime,o.studyLevel,o.status,o.officialLink,o.sourceLink,o.lastChecked,o.description,o.isSample?1:0,o.status,o.status,nowIso(),nowIso(),id));
    await recordEvent(admin.id,admin.id,'opportunity_updated',{opportunityId:id});return json(res,200,{opportunity:opportunityRecord((await db.prepare('SELECT * FROM opportunities WHERE id=?').get(id)))});
  }
  if(method==='GET'&&url.pathname==='/api/admin/opportunity-sources'){
    const admin=await requireAdmin(req,res);if(!admin)return;const runs=(await db.prepare('SELECT * FROM opportunity_discovery_runs ORDER BY id DESC LIMIT 10').all());
    return json(res,200,{sources:(await db.prepare('SELECT * FROM opportunity_sources ORDER BY id DESC').all()).map(opportunitySourceRecord),runs,reminderWindows:opportunityReminderWindows()});
  }
  if(method==='POST'&&url.pathname==='/api/admin/opportunity-sources/add-official-pack'){
    const admin=await requireAdmin(req,res);if(!admin)return;const body=await readBody(req);if(body.confirmAutomatedAccess!==true)return fail(res,400,'source_terms_confirmation_required','Confirm you reviewed the listed source terms before adding the official source pack.');
    const insert=db.prepare('INSERT OR IGNORE INTO opportunity_sources(name,provider,source_type,source_url,category,enabled,terms_confirmed,direct_provider,created_at,updated_at) VALUES(?,?,\'firecrawl\',?,?,?,?,1,?,?)');
    let added=0,paused=0,existing=0;const stamp=nowIso();
    for(const source of OFFICIAL_OPPORTUNITY_SOURCE_PACK){const result=(await insert.run(source.name,source.provider,source.sourceUrl,source.category,source.enabled?1:0,source.termsConfirmed?1:0,stamp,stamp));if(Number(result.changes)){added++;if(!source.enabled||!source.termsConfirmed)paused++;}else existing++;}
    await recordEvent(admin.id,admin.id,'official_opportunity_source_pack_added',{added,paused,alreadyConfigured:existing});
    return json(res,200,{addedCount:added,pausedCount:paused,alreadyConfiguredCount:existing,sources:(await db.prepare('SELECT * FROM opportunity_sources WHERE source_type=\'firecrawl\' ORDER BY id DESC').all()).map(opportunitySourceRecord)});
  }
  if(method==='POST'&&url.pathname==='/api/admin/opportunity-sources'){
    const admin=await requireAdmin(req,res);if(!admin)return;const v=validateOpportunitySource(await readBody(req));if(v.error)return fail(res,400,'invalid_opportunity_source',v.error);const s=v.value,stamp=nowIso();
    try{const result=(await db.prepare('INSERT INTO opportunity_sources(name,provider,source_type,source_url,category,enabled,terms_confirmed,direct_provider,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(s.name,s.provider,s.sourceType,s.sourceUrl,s.category,s.enabled?1:0,s.termsConfirmed?1:0,s.directProvider?1:0,stamp,stamp));await recordEvent(admin.id,admin.id,'opportunity_source_created',{sourceId:Number(result.lastInsertRowid)});return json(res,201,{source:opportunitySourceRecord((await db.prepare('SELECT * FROM opportunity_sources WHERE id=?').get(Number(result.lastInsertRowid))))});}catch(error){if(String(error.message).includes('UNIQUE'))return fail(res,409,'duplicate_opportunity_source','That feed/API URL is already configured.');throw error;}
  }
  const sourceMatch=url.pathname.match(/^\/api\/admin\/opportunity-sources\/(\d+)$/);
  if(sourceMatch&&['PATCH','DELETE'].includes(method)){
    const admin=await requireAdmin(req,res);if(!admin)return;const id=Number(sourceMatch[1]),current=(await db.prepare('SELECT * FROM opportunity_sources WHERE id=?').get(id));if(!current)return fail(res,404,'opportunity_source_not_found','Opportunity source not found.');
    if(method==='DELETE'){(await db.prepare('DELETE FROM opportunity_sources WHERE id=?').run(id));await recordEvent(admin.id,admin.id,'opportunity_source_deleted',{sourceId:id});return json(res,200,{deleted:true});}
    const v=validateOpportunitySource(await readBody(req));if(v.error)return fail(res,400,'invalid_opportunity_source',v.error);const s=v.value;
    try{(await db.prepare('UPDATE opportunity_sources SET name=?,provider=?,source_type=?,source_url=?,category=?,enabled=?,terms_confirmed=?,direct_provider=?,updated_at=? WHERE id=?').run(s.name,s.provider,s.sourceType,s.sourceUrl,s.category,s.enabled?1:0,s.termsConfirmed?1:0,s.directProvider?1:0,nowIso(),id));await recordEvent(admin.id,admin.id,'opportunity_source_updated',{sourceId:id});return json(res,200,{source:opportunitySourceRecord((await db.prepare('SELECT * FROM opportunity_sources WHERE id=?').get(id)))});}catch(error){if(String(error.message).includes('UNIQUE'))return fail(res,409,'duplicate_opportunity_source','That feed/API URL is already configured.');throw error;}
  }
  if(method==='POST'&&url.pathname==='/api/admin/opportunity-discovery/run'){
    const admin=await requireAdmin(req,res);if(!admin)return;const summary=await runOpportunityDiscovery('manual');await recordEvent(admin.id,admin.id,'opportunity_discovery_run',summary);return json(res,200,summary);
  }
  if(method==='GET'&&url.pathname==='/api/admin/quizzes'){
    const admin=await requireStaff(req,res);if(!admin)return;
    const rows=(await db.prepare('SELECT q.*,COUNT(a.id) AS attempt_count FROM online_quizzes q LEFT JOIN quiz_attempts a ON a.quiz_id=q.id GROUP BY q.id ORDER BY q.created_at DESC').all());
    return json(res,200,{quizzes:rows.map(q=>({...quizRecord(q),attemptCount:q.attempt_count}))});
  }
  if(method==='POST'&&url.pathname==='/api/admin/quizzes'){
    const admin=await requireStaff(req,res);if(!admin)return;const v=validateOnlineQuiz(await readBody(req));if(v.error)return fail(res,400,'invalid_quiz',v.error);const q=v.value,stamp=nowIso();
    const result=(await db.prepare('INSERT INTO online_quizzes(title,grade,subject,topic,duration_minutes,release_at,status,questions_json,is_sample,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(q.title,q.grade,q.subject,q.topic,q.duration,q.releaseAt,q.status,JSON.stringify(q.questions),q.isSample?1:0,admin.id,stamp,stamp));
    return json(res,201,{quiz:quizRecord((await db.prepare('SELECT * FROM online_quizzes WHERE id=?').get(Number(result.lastInsertRowid))))});
  }
  const adminQuizMatch=url.pathname.match(/^\/api\/admin\/quizzes\/(\d+)$/);
  if(adminQuizMatch&&['PATCH','DELETE'].includes(method)){
    const admin=await requireStaff(req,res);if(!admin)return;const id=Number(adminQuizMatch[1]),current=(await db.prepare('SELECT * FROM online_quizzes WHERE id=?').get(id));if(!current)return fail(res,404,'quiz_not_found','Quiz not found.');
    if(method==='DELETE'){(await db.prepare('DELETE FROM online_quizzes WHERE id=?').run(id));return json(res,200,{deleted:true});}
    const v=validateOnlineQuiz(await readBody(req));if(v.error)return fail(res,400,'invalid_quiz',v.error);const q=v.value;
    if((await db.prepare('SELECT 1 FROM quiz_attempts WHERE quiz_id=? LIMIT 1').get(id))&&(q.grade!==current.grade||q.duration!==current.duration_minutes||JSON.stringify(q.questions)!==current.questions_json))return fail(res,409,'quiz_has_attempts','Grade, duration, and questions cannot be changed after learners have started. Create a new quiz instead.');
    (await db.prepare('UPDATE online_quizzes SET title=?,grade=?,subject=?,topic=?,duration_minutes=?,release_at=?,status=?,questions_json=?,is_sample=?,updated_at=? WHERE id=?').run(q.title,q.grade,q.subject,q.topic,q.duration,q.releaseAt,q.status,JSON.stringify(q.questions),q.isSample?1:0,nowIso(),id));
    return json(res,200,{quiz:quizRecord((await db.prepare('SELECT * FROM online_quizzes WHERE id=?').get(id)))});
  }
  const adminQuizAttempts=url.pathname.match(/^\/api\/admin\/quizzes\/(\d+)\/attempts$/);
  if(method==='GET'&&adminQuizAttempts){
    const admin=await requireStaff(req,res);if(!admin)return;const quizId=Number(adminQuizAttempts[1]);
    return json(res,200,{attempts:(await db.prepare('SELECT a.id,a.score,a.total,a.started_at,a.submitted_at,u.id AS learner_id,u.display_name AS learner_name,u.grade FROM quiz_attempts a JOIN users u ON u.id=a.learner_id WHERE a.quiz_id=? ORDER BY a.started_at DESC').all(quizId)).map(a=>({id:a.id,score:a.score,total:a.total,startedAt:a.started_at,submittedAt:a.submitted_at,learner:{id:a.learner_id,name:a.learner_name,grade:a.grade}}))});
  }
  if(method==='GET'&&url.pathname==='/api/admin/physical-marks'){
    const admin=await requireStaff(req,res);if(!admin)return;const rows=(await db.prepare('SELECT m.*,u.display_name AS learner_name FROM physical_marks m JOIN users u ON u.id=m.learner_id ORDER BY test_date DESC,id DESC').all());
    return json(res,200,{marks:rows.map(m=>({id:m.id,learnerId:m.learner_id,learnerName:m.learner_name,grade:m.grade,subject:m.subject,testDate:m.test_date,score:m.score,maximum:m.maximum,note:m.note,isSample:Boolean(m.is_sample)}))});
  }
  if(method==='POST'&&url.pathname==='/api/admin/physical-marks'){
    const admin=await requireStaff(req,res);if(!admin)return;const v=validMark(await readBody(req));if(v.error)return fail(res,400,'invalid_mark',v.error);const m=v.value,learner=(await db.prepare("SELECT id,grade,status FROM users WHERE id=? AND account_type='learner'").get(m.learnerId));
    if(!learner||learner.grade!==m.grade)return fail(res,400,'invalid_learner','Choose a learner whose assigned grade matches this mark.');const stamp=nowIso();
    const result=(await db.prepare('INSERT INTO physical_marks(learner_id,grade,subject,test_date,score,maximum,note,entered_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(m.learnerId,m.grade,m.subject,m.testDate,m.score,m.maximum,m.note,admin.id,stamp,stamp));
    return json(res,201,{mark:{id:Number(result.lastInsertRowid),...m}});
  }
  const markMatch=url.pathname.match(/^\/api\/admin\/physical-marks\/(\d+)$/);
  if(markMatch&&['PATCH','DELETE'].includes(method)){
    const admin=await requireStaff(req,res);if(!admin)return;const id=Number(markMatch[1]),current=(await db.prepare('SELECT id FROM physical_marks WHERE id=?').get(id));if(!current)return fail(res,404,'mark_not_found','Physical mark not found.');
    if(method==='DELETE'){(await db.prepare('DELETE FROM physical_marks WHERE id=?').run(id));return json(res,200,{deleted:true});}
    const v=validMark(await readBody(req));if(v.error)return fail(res,400,'invalid_mark',v.error);const m=v.value,learner=(await db.prepare("SELECT id,grade FROM users WHERE id=? AND account_type='learner'").get(m.learnerId));if(!learner||learner.grade!==m.grade)return fail(res,400,'invalid_learner','Choose a learner whose assigned grade matches this mark.');
    (await db.prepare('UPDATE physical_marks SET learner_id=?,grade=?,subject=?,test_date=?,score=?,maximum=?,note=?,updated_at=? WHERE id=?').run(m.learnerId,m.grade,m.subject,m.testDate,m.score,m.maximum,m.note,nowIso(),id));return json(res,200,{mark:{id,...m}});
  }
  if(method==='GET'&&url.pathname==='/api/admin/reports/physical-marks'){
    const admin=await requireStaff(req,res);if(!admin)return;const learnerId=url.searchParams.get('learnerId'),grade=url.searchParams.get('grade'),subject=url.searchParams.get('subject'),from=url.searchParams.get('from'),to=url.searchParams.get('to');
    if((grade&&!Number.isInteger(parseGrade(grade)))||(from&&!validDate(from))||(to&&!validDate(to)))return fail(res,400,'invalid_filters','Use valid grades and YYYY-MM-DD dates for report filters.');
    let sql='SELECT m.*,u.display_name AS learner_name FROM physical_marks m JOIN users u ON u.id=m.learner_id WHERE 1=1',params=[];if(learnerId){sql+=' AND m.learner_id=?';params.push(Number(learnerId));}if(grade){sql+=' AND m.grade=?';params.push(Number(grade));}if(subject){sql+=' AND m.subject=?';params.push(subject);}if(from){sql+=' AND m.test_date>=?';params.push(from);}if(to){sql+=' AND m.test_date<=?';params.push(to);}sql+=' ORDER BY m.test_date,m.id';
    const rows=(await db.prepare(sql).all(...params)).map(m=>({id:m.id,learnerId:m.learner_id,learnerName:m.learner_name,grade:m.grade,subject:m.subject,testDate:m.test_date,score:m.score,maximum:m.maximum,percent:Math.round(m.score/m.maximum*1000)/10,note:m.note,isSample:Boolean(m.is_sample)}));
    const grouped={};for(const mark of rows){const key=`Grade ${mark.grade} · ${mark.subject}`;(grouped[key]||= {grade:mark.grade,subject:mark.subject,count:0,score:0,maximum:0}).count++;grouped[key].score+=mark.score;grouped[key].maximum+=mark.maximum;}
    const summaries=Object.values(grouped).map(g=>({...g,averagePercent:g.maximum?Math.round(g.score/g.maximum*1000)/10:0}));
    const learners=(await db.prepare("SELECT id,display_name AS name,grade FROM users WHERE account_type='learner' AND grade IS NOT NULL ORDER BY grade,display_name").all());
    return json(res,200,{marks:rows,summaries,learners});
  }
  if(method==='GET'&&url.pathname==='/api/admin/anonymous-feedback'){
    const admin=await requireAdmin(req,res);if(!admin)return;return json(res,200,{submissions:(await db.prepare('SELECT id,category,message,status,created_at FROM anonymous_feedback ORDER BY created_at DESC').all()).map(x=>({id:x.id,category:x.category,message:x.message,status:x.status,createdAt:x.created_at}))});
  }
  if(method==='PATCH'&&url.pathname.match(/^\/api\/admin\/anonymous-feedback\/\d+$/)){
    const admin=await requireAdmin(req,res);if(!admin)return;const id=Number(url.pathname.split('/').pop()),body=await readBody(req);if(!['reviewed','closed'].includes(body.status))return fail(res,400,'invalid_status','Choose reviewed or closed.');const result=(await db.prepare('UPDATE anonymous_feedback SET status=? WHERE id=?').run(body.status,id));if(!result.changes)return fail(res,404,'feedback_not_found','Feedback submission not found.');return json(res,200,{updated:true});
  }
  if(method==='GET'&&url.pathname==='/api/admin/dashboard'){
    const admin=await requireStaff(req,res);if(!admin)return;
    const [pendingRow,approvedRow,opportunitiesRow,resourceCount,noticeCount,scheduleCount,quizCount,resourceRows,noticeRows,scheduleRows,quizRows]=await Promise.all([
      admin.role==='admin'?db.prepare("SELECT COUNT(*) AS n FROM users WHERE account_type='learner' AND status='pending'").get():Promise.resolve({n:0}),
      db.prepare("SELECT COUNT(*) AS n FROM users WHERE account_type='learner' AND status='approved'").get(),
      admin.role==='admin'?db.prepare("SELECT COUNT(*) AS n FROM opportunities WHERE status='published'").get():Promise.resolve({n:0}),
      db.prepare('SELECT COUNT(*) AS n FROM resources').get(),
      db.prepare('SELECT COUNT(*) AS n FROM notices').get(),
      db.prepare('SELECT COUNT(*) AS n FROM schedules').get(),
      db.prepare('SELECT COUNT(*) AS n FROM quizzes').get(),
      db.prepare('SELECT * FROM resources ORDER BY grade,subject,topic,title').all(),
      db.prepare('SELECT id,title,body,grade,audience,status,is_sample,created_at,updated_at,update_type,grades_json,subjects_json,review_required FROM notices ORDER BY created_at DESC').all(),
      db.prepare('SELECT id,day,time,focus,format,grade_min AS gradeMin,grade_max AS gradeMax FROM schedules ORDER BY id').all(),
      db.prepare('SELECT id,title,subject,grade FROM quizzes ORDER BY id').all()
    ]);
    const pending=pendingRow.n,approved=approvedRow.n,opportunitiesCount=opportunitiesRow.n;
    const pendingTutors=admin.role==='admin'?(await db.prepare("SELECT COUNT(*) AS n FROM users WHERE account_type='tutor' AND status='pending'").get()).n:0;
    const content={
      resources:resourceCount.n,
      notices:noticeCount.n,
      schedules:scheduleCount.n,
      quizzes:quizCount.n,
      ...(admin.role==='admin'?{opportunities:opportunitiesCount}:{}),
      resourceItems:resourceRows.map(resourceRecord),
      noticeItems:noticeRows.map(noticeRecord),
      scheduleItems:scheduleRows,
      quizItems:quizRows
    };
    return json(res,200,{user:{name:admin.display_name},pending,approved,pendingTutors,content,isMainAdmin:admin.role==='admin'});
  }
  if(method==='GET'&&url.pathname==='/api/admin/tutors'){
    const admin=await requireAdmin(req,res);if(!admin)return;
    const status=url.searchParams.get('status'),allowedStatuses=['pending','approved','ended'];
    const rows=status&&allowedStatuses.includes(status)
      ? await db.prepare("SELECT id,display_name,email,account_type,status,tutor_phone,tutor_subjects,tutor_background,created_at FROM users WHERE account_type='tutor' AND status=? ORDER BY created_at").all(status)
      : await db.prepare("SELECT id,display_name,email,account_type,status,tutor_phone,tutor_subjects,tutor_background,created_at FROM users WHERE account_type='tutor' ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,created_at").all();
    return json(res,200,{tutors:rows.map(row=>({...cleanUser(row),phone:row.tutor_phone||'',subjects:(()=>{try{const v=JSON.parse(row.tutor_subjects||'[]');return Array.isArray(v)?v:[]}catch{return[]}})(),background:row.tutor_background||'',createdAt:row.created_at}))});
  }
  const tutorMatch=url.pathname.match(/^\/api\/admin\/tutors\/(\d+)$/);
  if(method==='PATCH'&&tutorMatch){
    const admin=await requireAdmin(req,res);if(!admin)return;const id=Number(tutorMatch[1]),user=await db.prepare("SELECT id,status FROM users WHERE id=? AND account_type='tutor'").get(id);if(!user)return fail(res,404,'tutor_not_found','Tutor request not found.');
    const body=await readBody(req);if(!['approve','decline'].includes(body.action))return fail(res,400,'invalid_tutor_action','Choose approve or decline.');
    if(user.status!=='pending')return fail(res,409,'tutor_request_not_pending','This tutor request has already been reviewed.');
    if(body.action==='approve'){await db.prepare("UPDATE users SET status='approved',updated_at=? WHERE id=? AND account_type='tutor'").run(nowIso(),id);await recordEvent(admin.id,id,'tutor_approved');return json(res,200,{updated:true,status:'approved'});}
    await db.prepare("UPDATE users SET status='ended',updated_at=? WHERE id=? AND account_type='tutor'").run(nowIso(),id);await db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);await recordEvent(admin.id,id,'tutor_registration_declined');return json(res,200,{updated:true,status:'ended'});
  }
  if(method==='GET'&&url.pathname==='/api/admin/learners'){
    const admin=await requireAdmin(req,res);if(!admin)return;
    const status=url.searchParams.get('status');
    const allowed=['pending','approved','suspended','ended'];
    const columns='id,display_name,email,username,learner_phone,status,grade,requested_grade,requested_subjects,enrollment_type,guardian_name,guardian_relationship,guardian_phone,guardian_email,guardian_email_consent,profile_picture_storage,access_end_date,created_at';
    const rows=status&&allowed.includes(status)?(await db.prepare(`SELECT ${columns} FROM users WHERE account_type='learner' AND status=? ORDER BY created_at`).all(status)):(await db.prepare(`SELECT ${columns} FROM users WHERE account_type='learner' ORDER BY created_at`).all());
    return json(res,200,{learners:rows.map(row=>({...cleanUser(row),username:row.username||'',learnerPhone:row.learner_phone||'',requestedGrade:row.requested_grade,requestedSubjects:(()=>{try{const value=JSON.parse(row.requested_subjects||'[]');return Array.isArray(value)?value:[]}catch{return[]}})(),enrollmentType:row.enrollment_type,guardianName:row.guardian_name,guardianRelationship:row.guardian_relationship,guardianPhone:row.guardian_phone,guardianEmail:row.guardian_email,guardianEmailConsent:Boolean(row.guardian_email_consent),hasProfilePicture:Boolean(row.profile_picture_storage)}))});
  }
  const adminProfilePictureMatch=url.pathname.match(/^\/api\/admin\/learners\/(\d+)\/profile-picture$/);
  if(method==='GET'&&adminProfilePictureMatch){
    const admin=await requireStaff(req,res);if(!admin)return;
    const learner=await db.prepare("SELECT profile_picture_storage FROM users WHERE id=? AND account_type='learner'").get(Number(adminProfilePictureMatch[1]));
    if(!learner||!learner.profile_picture_storage)return fail(res,404,'profile_picture_not_found','No profile picture is available.');
    return sendProtectedProfilePicture(res,learner.profile_picture_storage);
  }
  const learnerPasswordResetMatch=url.pathname.match(/^\/api\/admin\/learners\/(\d+)\/password-reset$/);
  if(method==='POST'&&learnerPasswordResetMatch){
    const admin=await requireStaff(req,res);if(!admin)return;
    const id=Number(learnerPasswordResetMatch[1]),user=(await db.prepare("SELECT id FROM users WHERE id=? AND account_type='learner'").get(id));
    if(!user)return fail(res,404,'learner_not_found','Learner account not found.');
    const body=await readBody(req),password=body.password;
    if(typeof password!=='string'||password.length<10||password.length>128)return fail(res,400,'invalid_password','Use a password between 10 and 128 characters.');
    const encoded=await hashPassword(password),stamp=nowIso();
    (await db.prepare('UPDATE users SET password_hash=?,updated_at=? WHERE id=?').run(encoded,stamp,id));
    (await db.prepare('DELETE FROM sessions WHERE user_id=?').run(id));
    await recordEvent(admin.id,id,'password_reset_by_staff');
    return json(res,200,{reset:true,message:'Password reset. Existing learner sessions were signed out. No email was sent.'});
  }
  const learnerMatch=url.pathname.match(/^\/api\/admin\/learners\/(\d+)$/);
  if(method==='PATCH'&&learnerMatch){
    const admin=await requireAdmin(req,res);if(!admin)return;
    const id=Number(learnerMatch[1]), user=(await db.prepare("SELECT * FROM users WHERE id=? AND account_type='learner'").get(id));
    if(!user)return fail(res,404,'learner_not_found','Learner account not found.');
    const body=await readBody(req), action=body.action;
    if(action==='approve'){
      if(accountType(admin)!=='admin')return fail(res,403,'main_admin_approval_required','New learner accounts are approved by the main admin.');
      if(user.status==='ended')return fail(res,409,'access_already_ended','Ended access cannot be restored through this action.');
      const grade=Number(body.grade), endDate=body.accessEndDate;
      if(!Number.isInteger(grade)||grade<8||grade>12)return fail(res,400,'grade_required','Assign a grade from 8 to 12.');
      if(!validDate(endDate)||endDate<todayIso())return fail(res,400,'end_date_required','Set a valid future learner access end date.');
      (await db.prepare("UPDATE users SET status='approved',grade=?,access_end_date=?,updated_at=? WHERE id=?").run(grade,endDate,nowIso(),id));
      await recordEvent(admin.id,id,'approved',{grade,accessEndDate:endDate});
    } else if(action==='suspend'){
      if(user.status==='ended')return fail(res,409,'access_already_ended','Ended access cannot be changed.');
      (await db.prepare("UPDATE users SET status='suspended',updated_at=? WHERE id=?").run(nowIso(),id));
      (await db.prepare('DELETE FROM sessions WHERE user_id=?').run(id));
      await recordEvent(admin.id,id,'suspended');
    } else if(action==='end'){
      (await db.prepare("UPDATE users SET status='ended',updated_at=? WHERE id=?").run(nowIso(),id));
      (await db.prepare('DELETE FROM sessions WHERE user_id=?').run(id));
      await recordEvent(admin.id,id,'ended_by_staff');
    } else if(action==='update-access'){
      if(user.status==='ended')return fail(res,409,'access_already_ended','Ended access cannot be changed.');
      const grade=Number(body.grade), endDate=body.accessEndDate;
      if(!Number.isInteger(grade)||grade<8||grade>12)return fail(res,400,'invalid_grade','Assign a grade from 8 to 12.');
      if(!validDate(endDate)||endDate<todayIso())return fail(res,400,'invalid_end_date','Set a valid future learner access end date.');
      (await db.prepare('UPDATE users SET grade=?,access_end_date=?,updated_at=? WHERE id=?').run(grade,endDate,nowIso(),id));
      await recordEvent(admin.id,id,'access_updated',{grade,accessEndDate:endDate});
    } else return fail(res,400,'invalid_action','Choose approve, suspend, end, or update-access.');
    return json(res,200,{learner:cleanUser((await db.prepare('SELECT * FROM users WHERE id=?').get(id)))});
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
  const result=(await db.prepare("INSERT INTO users(display_name,email,password_hash,role,account_type,status,grade,access_end_date,created_at,updated_at) VALUES(?,?,?,'admin','admin','approved',NULL,NULL,?,?)").run('PQ Tutor Admin',email,hash,stamp,stamp));
  await recordEvent(Number(result.lastInsertRowid),Number(result.lastInsertRowid),'admin_account_created');
  process.stdout.write('Admin account created. Store its credentials safely and remove any bootstrap secrets from the environment.\n');
}

(async()=>{
  if(DATABASE_DRIVER==='turso')await verifyTursoSchema();
  dummyHash=await hashPassword(crypto.randomBytes(32).toString('hex'));
  if(process.argv.includes('--create-admin')){await withDatabaseContext(createAdmin);db.close();return;}
  if(process.argv.includes('--discover-opportunities')){const summary=await withDatabaseContext(()=>runOpportunityDiscovery('scheduled-cli'));process.stdout.write(`Opportunity discovery finished: ${summary.sourceCount} sources, ${summary.importedCount} imported, ${summary.errorCount} errors.\n`);db.close();return;}
  if(process.argv.includes('--calendar-reminders-dry-run')){const summary=await withDatabaseContext(()=>processCalendarReminders({dryRun:true}));process.stdout.write(`${JSON.stringify({dryRun:true,mode:summary.mode,eventsChecked:summary.eventsChecked,recipientCount:summary.events.reduce((count,event)=>count+event.recipients.length,0),externalEmailsSent:false})}\n`);db.close();return;}
  if(process.argv.includes('--calendar-reminders')){const summary=await withDatabaseContext(()=>processCalendarReminders());process.stdout.write(`${JSON.stringify({dryRun:summary.dryRun,mode:summary.mode,eventsChecked:summary.eventsChecked,attemptedCount:summary.attemptedCount,sentCount:summary.sentCount,failedCount:summary.failedCount,externalEmailsSent:summary.externalEmailsSent})}\n`);db.close();return;}
  await withDatabaseContext(()=>db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(nowIso()));
  const server=http.createServer((req,res)=>{
    const processRequest=async()=>{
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
        const dbDiagnostic = /^[A-Z0-9_]{1,12}$/.test(String(error?.code || '')) ? ` (database diagnostic ${error.code})` : '';
        console.error(`Request failed${dbDiagnostic}:`,error.message);
        return fail(res,500,'server_error','The request could not be completed.');
      }
    };
    void withDatabaseContext(processRequest).catch(error=>{
      if(res.headersSent){res.destroy();return;}
      console.error('Request context failed:',error.message);
      fail(res,500,'server_error','The request could not be completed.');
    });
  });
  const databaseLabel = DATABASE_DRIVER === 'sqlite' ? `SQLite (${DB_FILE})` : `${DATABASE_DRIVER === 'postgres' ? 'PostgreSQL' : 'Turso'} (server-side; credentials hidden)`;
  server.listen(PORT,HOST,()=>process.stdout.write(`PQ Tutor is available at http://${HOST}:${PORT}\nDatabase: ${databaseLabel}\n`));
  if(process.env.PQ_OPPORTUNITY_SCHEDULER==='1'){const discoveryTimer=setInterval(()=>{void withDatabaseContext(runScheduledOpportunityDiscovery).catch(error=>console.error('Scheduled opportunity discovery failed:',error.message));},60*1000);discoveryTimer.unref();}
  if(process.env.PQ_CALENDAR_REMINDER_SCHEDULER==='1'){const calendarTimer=setInterval(()=>{void withDatabaseContext(()=>processCalendarReminders()).catch(()=>console.error('Calendar reminder scheduler failed; details withheld.'));},60*1000);calendarTimer.unref();}
  const cleanup=setInterval(()=>{void withDatabaseContext(()=>db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(nowIso())).catch(error=>console.error('Session cleanup failed:',error.message));},60*60*1000);cleanup.unref();
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{server.close(()=>{clearInterval(cleanup);db.close();process.exit(0);});});
})().catch(error=>{console.error(error.message);process.exitCode=1;try{db.close();}catch{}});
