'use strict';

// Synchronous database facade used to preserve this app's existing better-sqlite3
// style call sites. PostgreSQL work runs on a dedicated worker/client so the main
// thread can keep its current db.prepare(...).get/all/run interface.
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const BUFFER_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120000;

function translateParameters(sql) {
  let output = '';
  let parameter = 0;
  let quote = '';
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i], next = sql[i + 1];
    if (lineComment) {
      output += c;
      if (c === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      output += c;
      if (c === '*' && next === '/') { output += next; i++; blockComment = false; }
      continue;
    }
    if (quote) {
      output += c;
      if (c === quote && next === quote) { output += next; i++; continue; }
      if (c === quote) quote = '';
      continue;
    }
    if (c === '-' && next === '-') { output += c + next; i++; lineComment = true; continue; }
    if (c === '/' && next === '*') { output += c + next; i++; blockComment = true; continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c; output += c; continue; }
    if (c === '?') { parameter++; output += `$${parameter}`; continue; }
    output += c;
  }
  return output;
}

function translateSql(input, mode) {
  let sql = String(input);
  if (mode === 'exec' && /^\s*BEGIN\s+IMMEDIATE\s*;?\s*$/i.test(sql)) return 'BEGIN; LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE';
  if (/^\s*INSERT\s+OR\s+REPLACE\b/i.test(sql)) throw new Error('PostgreSQL adapter does not support INSERT OR REPLACE; use an explicit upsert.');
  const ignore = /^\s*INSERT\s+OR\s+IGNORE\s+INTO\b/i.test(sql);
  if (ignore) sql = sql.replace(/^\s*INSERT\s+OR\s+IGNORE\s+INTO\b/i, 'INSERT INTO');

  // SQLite declares email COLLATE NOCASE. Retain that sign-in/reset lookup behavior
  // with the PostgreSQL lower(email) unique index in the prepared schema.
  sql = sql.replace(/\b((?:[a-z_][\w]*\.)?email)\s*=\s*\?/gi, (_, column) => `LOWER(${column})=LOWER(?)`);
  if (ignore && !/\bON\s+CONFLICT\b/i.test(sql)) sql = sql.replace(/;\s*$/, '') + ' ON CONFLICT DO NOTHING';
  return translateParameters(sql);
}

const GENERATED_ID_TABLES = new Set([
  'users','resources','notices','schedules','quizzes','account_events','opportunities',
  'opportunity_sources','opportunity_discovery_runs','email_previews','online_quizzes',
  'quiz_attempts','physical_marks','anonymous_feedback','calendar_events','calendar_reminder_deliveries'
]);

class PostgresSyncDatabase {
  constructor(connectionString) {
    if (!connectionString) throw new Error('PQ_DATABASE_DRIVER=postgres requires DATABASE_URL in the server environment.');
    let parsed;
    try { parsed = new URL(connectionString); }
    catch { throw new Error('DATABASE_URL is not a valid PostgreSQL connection URL.'); }
    if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) throw new Error('DATABASE_URL must use postgres:// or postgresql://.');
    for (const name of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'sslpassword']) parsed.searchParams.delete(name);

    this.buffer = new SharedArrayBuffer(16 + BUFFER_BYTES);
    this.header = new Int32Array(this.buffer, 0, 4);
    this.bytes = new Uint8Array(this.buffer, 16);
    this.sequence = 0;
    this.closed = false;
    this.worker = new Worker(path.join(__dirname, 'postgres-sync-worker.js'), {
      workerData: { connectionString: parsed.toString(), sharedBuffer: this.buffer }
    });
    try { this.request('ready'); }
    catch (error) {
      this.closed = true;
      this.worker.unref();
      void this.worker.terminate();
      if (/^[A-Z0-9_]{1,12}$/.test(String(error?.code || ''))) {
        const detailCode = /^[A-Z0-9_]{1,24}$/.test(String(error?.detailCode || '')) ? `/${error.detailCode}` : '';
        error.message = `${error.message} (safe diagnostic: ${error.code}${detailCode})`;
      }
      throw error;
    }
  }

  request(operation, sql = '', values = []) {
    if (this.closed && operation !== 'close') throw new Error('PostgreSQL connection is closed.');
    const previous = this.sequence;
    const sequence = previous + 1;
    this.sequence = sequence;
    Atomics.store(this.header, 1, 0);
    this.worker.postMessage({ operation, sql, values, sequence });
    const wait = Atomics.wait(this.header, 0, previous, REQUEST_TIMEOUT_MS);
    if (wait === 'timed-out') {
      this.closed = true;
      this.worker.unref();
      void this.worker.terminate();
      throw new Error('PostgreSQL request timed out; details withheld.');
    }
    const length = Atomics.load(this.header, 1);
    if (length < 0 || length > this.bytes.length) throw new Error('PostgreSQL worker returned an invalid response.');
    let response;
    try { response = JSON.parse(new TextDecoder().decode(this.bytes.subarray(0, length))); }
    catch { throw new Error('PostgreSQL worker returned an unreadable response.'); }
    if (!response.ok) {
      const error = new Error(response.message || 'PostgreSQL operation failed.');
      if (response.code) error.code = response.code;
      if (response.detailCode && /^[A-Z0-9_]{1,24}$/.test(String(response.detailCode))) error.detailCode = response.detailCode;
      throw error;
    }
    return response.result;
  }

  prepare(sql) {
    return {
      get: (...values) => this.request('get', translateSql(sql, 'get'), values),
      all: (...values) => this.request('all', translateSql(sql, 'all'), values),
      run: (...values) => this.request('run', translateSql(sql, 'run'), values)
    };
  }

  exec(sql) {
    return this.request('exec', translateSql(sql, 'exec'));
  }

  close() {
    if (this.closed) return;
    try { this.request('close'); } finally {
      this.closed = true;
      this.worker.unref();
    }
  }
}

module.exports = { PostgresSyncDatabase };
