'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { Client, types } = require('pg');
const fs = require('node:fs');
const path = require('node:path');

// Preserve SQLite's number-shaped IDs and COUNT(*) values for existing handlers.
types.setTypeParser(20, value => {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value;
});

const shared = new Int32Array(workerData.sharedBuffer, 0, 4);
const output = new Uint8Array(workerData.sharedBuffer, 16);
const idTables = new Set([
  'users','resources','notices','schedules','quizzes','account_events','opportunities',
  'opportunity_sources','opportunity_discovery_runs','email_previews','online_quizzes',
  'quiz_attempts','physical_marks','anonymous_feedback','calendar_events','calendar_reminder_deliveries'
]);

let ca;
const caFile = process.env.DATABASE_SSL_CA_FILE;
if (caFile) {
  try {
    ca = fs.readFileSync(path.resolve(caFile), 'utf8');
  } catch {
    throw new Error('DATABASE_SSL_CA_FILE could not be read. Check the local certificate file path.');
  }
}

const client = new Client({
  connectionString: workerData.connectionString,
  ssl: { rejectUnauthorized: true, ...(ca ? { ca } : {}) },
  connectionTimeoutMillis: 10000,
  query_timeout: 120000,
  application_name: 'pq-tutor-app'
});
client.on('error', () => {}); // Never print socket or connection details.

let connectPromise;
function connect() {
  if (!connectPromise) connectPromise = client.connect();
  return connectPromise;
}

function publicError(error) {
  const rawCode = String(error?.code || '');
  const rawMessage = String(error?.message || '').toLowerCase();
  if (['SELF_SIGNED_CERT_IN_CHAIN', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'].includes(rawCode) || /tls|ssl|certificate|self.signed/.test(rawMessage)) {
    return { code: 'TLS_CERT', message: 'TLS certificate verification failed; details withheld.' };
  }
  if (['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(rawCode) || /timeout|timed out|socket hang up/.test(rawMessage)) {
    const safeNetworkCode = ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(rawCode) ? rawCode : undefined;
    return { code: 'NET_CONN', ...(safeNetworkCode ? { detailCode: safeNetworkCode } : {}), message: 'PostgreSQL network connection failed; details withheld.' };
  }
  if (rawCode === '28P01' || rawCode === '28000' || /password authentication failed|tenant or user not found/.test(rawMessage)) {
    return { code: 'PG_AUTH', message: 'PostgreSQL authentication failed; details withheld.' };
  }
  const code = /^[A-Z0-9_]{1,12}$/.test(rawCode) ? rawCode : '';
  if (code === '23505') return { code, message: 'UNIQUE constraint failed.' };
  if (code === '23503') return { code, message: 'FOREIGN KEY constraint failed.' };
  if (code === '23514') return { code, message: 'CHECK constraint failed.' };
  if (code) return { code, message: 'PostgreSQL operation failed; database details withheld.' };
  return { code: 'PG_OTHER', message: 'PostgreSQL operation failed; database details withheld.' };
}

function respond(sequence, payload) {
  let encoded;
  try { encoded = Buffer.from(JSON.stringify(payload), 'utf8'); }
  catch { encoded = Buffer.from(JSON.stringify({ ok: false, message: 'PostgreSQL result could not be encoded.' })); }
  if (encoded.length > output.length) encoded = Buffer.from(JSON.stringify({ ok: false, message: 'PostgreSQL result exceeded the adapter response limit.' }));
  output.set(encoded, 0);
  Atomics.store(shared, 1, encoded.length);
  Atomics.store(shared, 0, sequence);
  Atomics.notify(shared, 0, 1);
}

async function execute(message) {
  const { operation, sequence } = message;
  try {
    if (operation === 'ready') {
      await connect();
      await client.query('SELECT 1');
      respond(sequence, { ok: true, result: null });
      return;
    }
    if (operation === 'close') {
      if (connectPromise) await client.end();
      respond(sequence, { ok: true, result: null });
      parentPort.close();
      return;
    }
    await connect();
    let sql = message.sql;
    if (operation === 'run') {
      const insertTable = /^\s*INSERT\s+INTO\s+(?:public\.)?"?([a-z_][a-z_0-9]*)"?\s*\(/i.exec(sql)?.[1]?.toLowerCase();
      if (insertTable && idTables.has(insertTable) && !/\bRETURNING\b/i.test(sql)) sql = sql.replace(/;\s*$/, '') + ' RETURNING id';
    }
    const result = await client.query(sql, message.values.length ? message.values : undefined);
    if (operation === 'get') {
      respond(sequence, { ok: true, result: result.rows[0] });
      return;
    }
    if (operation === 'all') {
      respond(sequence, { ok: true, result: result.rows });
      return;
    }
    if (operation === 'run') {
      respond(sequence, { ok: true, result: { changes: result.rowCount || 0, lastInsertRowid: result.rows?.[0]?.id ?? null } });
      return;
    }
    respond(sequence, { ok: true, result: null });
  } catch (error) {
    respond(sequence, { ok: false, ...publicError(error) });
  }
}

parentPort.on('message', message => { void execute(message); });
