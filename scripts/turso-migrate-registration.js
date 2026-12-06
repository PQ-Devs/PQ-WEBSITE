'use strict';

// Applies only missing columns from the reviewed learner-registration migration.
// Existing Turso rows are preserved; no account data is read or printed.
const fs = require('node:fs');
const path = require('node:path');
const { createClient } = require('@tursodatabase/serverless/compat');

const url = String(process.env.TURSO_DATABASE_URL || '').trim();
const authToken = String(process.env.TURSO_AUTH_TOKEN || '').trim();
const migrationPath = path.join(__dirname, '..', 'migrations', 'turso', '002-learner-registration-details.sql');

function report(value) { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); }

async function main() {
  if (!url || !authToken) {
    report({ configured: false, applied: false, message: 'TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must both be configured.' });
    process.exitCode = 1;
    return;
  }

  const migration = fs.readFileSync(migrationPath, 'utf8');
  const statements = [...migration.matchAll(/^\s*ALTER TABLE users ADD COLUMN ([a-z_]+)\s+(.+?);\s*$/gim)]
    .map(([, name, definition]) => ({ name, sql: `ALTER TABLE users ADD COLUMN ${name} ${definition.trim()}` }));
  if (statements.length !== 7) {
    report({ configured: true, applied: false, message: 'The reviewed learner-registration migration could not be read safely.' });
    process.exitCode = 1;
    return;
  }

  let client;
  try {
    client = createClient({ url, authToken });
    const table = await client.execute('PRAGMA table_info("users")');
    const existing = new Set(table.rows.map(column => String(column.name)));
    if (!existing.size) {
      report({ configured: true, applied: false, message: 'The Turso users table was not found; no changes were made.' });
      process.exitCode = 1;
      return;
    }

    const missing = statements.filter(statement => !existing.has(statement.name));
    for (const statement of missing) await client.execute({ sql: statement.sql });

    const verifiedResult = await client.execute('PRAGMA table_info("users")');
    const verified = new Set(verifiedResult.rows.map(column => String(column.name)));
    const missingAfter = statements.filter(statement => !verified.has(statement.name)).map(statement => statement.name);
    report({ configured: true, applied: missingAfter.length === 0, addedColumnCount: missing.length, addedColumns: missing.map(statement => statement.name), alreadyPresentCount: statements.length - missing.length, missingAfter });
    if (missingAfter.length) process.exitCode = 1;
  } catch (error) {
    const errorCode = /^[A-Z0-9_]{1,32}$/.test(String(error?.code || '')) ? String(error.code) : undefined;
    report({ configured: true, applied: false, ...(errorCode ? { errorCode } : {}), message: 'Turso learner-registration migration failed; details withheld to protect credentials.' });
    process.exitCode = 1;
  } finally {
    try { client?.close(); } catch { /* Keep output safe. */ }
  }
}

main().catch(() => {
  report({ configured: Boolean(url && authToken), applied: false, message: 'Turso learner-registration migration failed; details withheld to protect credentials.' });
  process.exitCode = 1;
});
