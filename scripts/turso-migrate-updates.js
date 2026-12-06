'use strict';

// Applies update audience schema version 4 without reading or printing notice
// bodies. Existing unrecognized audiences are held as drafts for admin review.
const { createClient } = require('@tursodatabase/serverless/compat');

const url = String(process.env.TURSO_DATABASE_URL || '').trim();
const authToken = String(process.env.TURSO_AUTH_TOKEN || '').trim();
const columnDefinitions = [
  ['update_type', "TEXT NOT NULL DEFAULT 'general'"],
  ['grades_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['subjects_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['review_required', 'INTEGER NOT NULL DEFAULT 0']
];
function report(value) { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); }

async function main() {
  if (!url || !authToken) {
    report({ configured: false, applied: false, message: 'TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must both be configured.' });
    process.exitCode = 1;
    return;
  }

  let client, transaction;
  try {
    client = createClient({ url, authToken });
    const info = await client.execute('PRAGMA table_info("notices")');
    const existing = new Set(info.rows.map(row => String(row.name ?? row[1])));
    if (!existing.size) throw Object.assign(new Error('notices table missing'), { safeCode: 'NOTICES_TABLE_MISSING' });
    const addedColumns = [];
    for (const [name, definition] of columnDefinitions) {
      if (!existing.has(name)) {
        await client.execute(`ALTER TABLE notices ADD COLUMN ${name} ${definition}`);
        addedColumns.push(name);
      }
    }

    const migration = await client.execute('SELECT 1 AS applied FROM app_migrations WHERE version=4 LIMIT 1');
    if (migration.rows.length) {
      report({ configured: true, applied: true, alreadyApplied: true, addedColumns });
      return;
    }

    transaction = await client.transaction('write');
    await transaction.execute(`UPDATE notices SET
      update_type=CASE WHEN audience='learners_parents' AND grade IS NULL THEN 'general' ELSE 'grade' END,
      grades_json=CASE WHEN audience='learners_parents' AND grade IS NOT NULL THEN '[' || grade || ']' ELSE '[]' END,
      subjects_json='[]',
      review_required=CASE WHEN audience='learners_parents' THEN 0 ELSE 1 END,
      status=CASE WHEN audience='learners_parents' THEN status ELSE 'draft' END,
      audience=CASE WHEN audience='learners_parents' THEN CASE WHEN grade IS NULL THEN 'public' ELSE 'learners' END ELSE audience END
      WHERE update_type='general' AND grades_json='[]' AND subjects_json='[]' AND review_required=0`);
    await transaction.execute('INSERT OR IGNORE INTO app_migrations(version,applied_at) VALUES(4,?)', [new Date().toISOString()]);
    await transaction.commit();
    transaction = null;
    report({ configured: true, applied: true, alreadyApplied: false, addedColumns });
  } catch (error) {
    try { if (transaction) await transaction.rollback(); } catch { /* Keep output sanitized. */ }
    const safeCode = /^[A-Z0-9_]{1,32}$/.test(String(error?.safeCode || '')) ? String(error.safeCode) : undefined;
    report({ configured: true, applied: false, ...(safeCode ? { errorCode: safeCode } : {}), message: 'Turso update migration failed; details withheld.' });
    process.exitCode = 1;
  } finally {
    try { client?.close(); } catch { /* Keep output sanitized. */ }
  }
}

main().catch(() => {
  report({ configured: Boolean(url && authToken), applied: false, message: 'Turso update migration failed; details withheld.' });
  process.exitCode = 1;
});
