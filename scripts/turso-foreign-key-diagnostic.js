'use strict';

// Reports only connection-scoped PRAGMA state. It reads no application
// records, writes no application data, and rolls back before closing the client.
const { createClient } = require('@tursodatabase/serverless/compat');

const url = String(process.env.TURSO_DATABASE_URL || '').trim();
const authToken = String(process.env.TURSO_AUTH_TOKEN || '').trim();

function pragmaValue(result) {
  const columnIndex = result.columns?.findIndex(name => String(name).toLowerCase() === 'foreign_keys') ?? -1;
  const row = result.rows?.[0];
  const value = row?.foreign_keys ?? row?.[columnIndex >= 0 ? columnIndex : 0];
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function main() {
  if (!url || !authToken) {
    process.stdout.write(`${JSON.stringify({ configured: false, message: 'Turso credentials are not configured.' }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

  let client;
  let transaction;
  try {
    client = createClient({ url, authToken });
    const outsideBefore = pragmaValue(await client.execute('PRAGMA foreign_keys'));
    await client.execute('PRAGMA foreign_keys=ON');
    const outsideAfter = pragmaValue(await client.execute('PRAGMA foreign_keys'));

    transaction = await client.transaction('concurrent');
    const transactionBefore = pragmaValue(await transaction.execute('PRAGMA foreign_keys'));
    await transaction.execute('PRAGMA foreign_keys=ON');
    const transactionAfter = pragmaValue(await transaction.execute('PRAGMA foreign_keys'));
    await transaction.rollback();
    transaction = null;

    process.stdout.write(`${JSON.stringify({
      configured: true,
      connected: true,
      applicationDataChanged: false,
      outsideTransaction: { before: outsideBefore, afterEnabling: outsideAfter },
      insideTransaction: { before: transactionBefore, afterEnabling: transactionAfter }
    }, null, 2)}\n`);
  } catch {
    try { if (transaction) await transaction.rollback(); } catch { /* Keep output sanitized. */ }
    process.stdout.write(`${JSON.stringify({ configured: true, connected: false, applicationDataChanged: false, message: 'Diagnostic failed; details withheld to protect credentials.' }, null, 2)}\n`);
    process.exitCode = 1;
  } finally {
    try { client?.close(); } catch { /* Keep output sanitized. */ }
  }
}

main().catch(() => {
  process.stdout.write(`${JSON.stringify({ configured: Boolean(url && authToken), connected: false, applicationDataChanged: false, message: 'Diagnostic failed; details withheld to protect credentials.' }, null, 2)}\n`);
  process.exitCode = 1;
});
