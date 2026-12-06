'use strict';

// Adds calendar tables and guardian email-consent storage without reading or
// printing account or calendar row contents. Safe to repeat after interruption.
const { createClient } = require('@tursodatabase/serverless/compat');
const url = String(process.env.TURSO_DATABASE_URL || '').trim();
const authToken = String(process.env.TURSO_AUTH_TOKEN || '').trim();
const report = value => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

async function main() {
  if (!url || !authToken) {
    report({ configured:false, applied:false, message:'TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must both be configured.' });
    process.exitCode = 1;
    return;
  }
  let client;
  try {
    client = createClient({ url, authToken });
    const usersInfo = await client.execute('PRAGMA table_info("users")');
    const userColumns = new Set(usersInfo.rows.map(row => String(row.name ?? row[1])));
    if (!userColumns.size) throw Object.assign(new Error(), { safeCode:'USERS_TABLE_MISSING' });
    let addedGuardianConsent = false;
    if (!userColumns.has('guardian_email_consent')) {
      await client.execute('ALTER TABLE users ADD COLUMN guardian_email_consent INTEGER NOT NULL DEFAULT 0');
      addedGuardianConsent = true;
    }

    await client.execute(`CREATE TABLE IF NOT EXISTS calendar_events (
      id INTEGER PRIMARY KEY,
      owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      start_at TEXT NOT NULL, end_at TEXT, category TEXT NOT NULL,
      audience TEXT NOT NULL CHECK(audience IN ('all','grades','private')),
      grades_json TEXT NOT NULL DEFAULT '[]', subjects_json TEXT NOT NULL DEFAULT '[]',
      email_reminder TEXT NOT NULL DEFAULT 'none' CHECK(email_reminder IN ('none','at_time','1_hour','1_day')),
      email_learners INTEGER NOT NULL DEFAULT 0, email_guardians INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      CHECK((owner_user_id IS NULL AND audience IN ('all','grades')) OR (owner_user_id IS NOT NULL AND audience='private'))
    )`);
    await client.execute('CREATE INDEX IF NOT EXISTS calendar_events_start ON calendar_events(start_at)');
    await client.execute('CREATE INDEX IF NOT EXISTS calendar_events_owner_start ON calendar_events(owner_user_id,start_at)');
    await client.execute(`CREATE TABLE IF NOT EXISTS calendar_reminder_deliveries (
      id INTEGER PRIMARY KEY,
      event_id INTEGER NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
      recipient_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      recipient_type TEXT NOT NULL CHECK(recipient_type IN ('learner','guardian')),
      reminder_key TEXT NOT NULL, scheduled_for TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('preview','sending','sent','failed')),
      attempted_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(event_id,recipient_user_id,recipient_type,reminder_key)
    )`);
    await client.execute('CREATE INDEX IF NOT EXISTS calendar_reminder_status ON calendar_reminder_deliveries(status,scheduled_for)');
    const migration = await client.execute('SELECT 1 AS applied FROM app_migrations WHERE version=5 LIMIT 1');
    if (!migration.rows.length) await client.execute('INSERT OR IGNORE INTO app_migrations(version,applied_at) VALUES(5,?)', [new Date().toISOString()]);
    report({ configured:true, applied:true, alreadyApplied:migration.rows.length>0, addedGuardianConsent });
  } catch (error) {
    const safeCode = /^[A-Z0-9_]{1,32}$/.test(String(error?.safeCode || '')) ? String(error.safeCode) : undefined;
    report({ configured:true, applied:false, ...(safeCode?{errorCode:safeCode}:{}), message:'Turso calendar migration failed; details withheld.' });
    process.exitCode = 1;
  } finally {
    try { client?.close(); } catch { /* credentials are never logged */ }
  }
}
main().catch(() => { report({ configured:Boolean(url&&authToken), applied:false, message:'Turso calendar migration failed; details withheld.' }); process.exitCode=1; });
