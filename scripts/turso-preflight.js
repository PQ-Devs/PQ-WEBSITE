'use strict';

// Safe, read-only connectivity check. This does not initialize the app schema
// or read any application records.
const { createClient } = require('@tursodatabase/serverless/compat');

const url = String(process.env.TURSO_DATABASE_URL || '').trim();
const authToken = String(process.env.TURSO_AUTH_TOKEN || '').trim();

function report(payload) {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

async function main() {
  if (!url || !authToken) {
    report({ configured: false, connected: false, readOnly: true, message: 'TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must both be configured.' });
    process.exitCode = 1;
    return;
  }

  let parsed;
  try { parsed = new URL(url); } catch {
    report({ configured: true, connected: false, readOnly: true, message: 'TURSO_DATABASE_URL is not a valid URL.' });
    process.exitCode = 1;
    return;
  }
  if (!['libsql:', 'https:'].includes(parsed.protocol)) {
    report({ configured: true, connected: false, readOnly: true, message: 'TURSO_DATABASE_URL must use libsql:// or https://.' });
    process.exitCode = 1;
    return;
  }

  let client;
  let transaction;
  let timer;
  try {
    client = createClient({ url, authToken });
    const probe = async () => {
      transaction = await client.transaction('read');
      await transaction.execute('SELECT 1 AS connection_check');
      const result = await transaction.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
      const tables = result.rows.map(row => String(row.name));
      await transaction.rollback();
      transaction = null;
      return tables;
    };
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { safeCategory: 'timeout' })), 15000);
      timer.unref?.();
    });
    const tables = await Promise.race([probe(), timeout]);
    clearTimeout(timer);
    report({ configured: true, connected: true, readOnly: true, publicTableCount: tables.length, publicTables: tables });
  } catch (error) {
    clearTimeout(timer);
    try { if (transaction) await transaction.rollback(); } catch { /* Keep output safe. */ }
    const category = error?.safeCategory === 'timeout' ? 'connection_timeout' : 'connection_failed';
    report({ configured: true, connected: false, readOnly: true, category, message: 'Turso connection check failed; details withheld to protect credentials.' });
    process.exitCode = 1;
  } finally {
    try { client?.close(); } catch { /* Keep output safe. */ }
  }
}

main().catch(() => {
  report({ configured: Boolean(url && authToken), connected: false, readOnly: true, message: 'Turso connection check failed; details withheld to protect credentials.' });
  process.exitCode = 1;
});
