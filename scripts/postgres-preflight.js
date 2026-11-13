'use strict';

// Read-only connection check for a PostgreSQL staging database.
// This script never prints connection details, error messages, or row data.
const { createPostgresPool } = require('./postgres-connection');

function safeFailureCategory(error) {
  const code = safeErrorCode(error) || '';
  const message = String(error?.message || '').toLowerCase();
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'hostname_lookup_failed';
  if (code === 'ECONNREFUSED') return 'connection_refused';
  if (code === 'ETIMEDOUT' || code === 'ECONNRESET') return 'network_timeout_or_reset';
  if (code.startsWith('CERT_') || code === 'ERR_TLS_CERT_ALTNAME_INVALID') return 'tls_certificate_check_failed';
  if (code === '28P01' || code === '28000') return 'authentication_failed';
  if (code === '3D000') return 'database_not_found';
  if (code === '42501') return 'database_permission_denied';
  if (code.startsWith('08')) return 'postgres_connection_failed';
  if (error instanceof TypeError || code === 'ERR_INVALID_URL') return 'invalid_database_url';
  if (/timeout|timed out/.test(message)) return 'connection_timeout_check_network_and_port';
  if (/ssl|tls|certificate/.test(message)) return 'tls_handshake_failed';
  if (/password|authentication|no pg_hba/.test(message)) return 'authentication_or_network_access_denied';
  if (/database .* does not exist/.test(message)) return 'database_not_found';
  if (/refused/.test(message)) return 'connection_refused';
  return 'connection_failed_check_private_configuration';
}

function safeErrorCode(error) {
  let current = error;
  for (let depth = 0; current && depth < 4; depth += 1) {
    if (typeof current.code === 'string' && /^[A-Za-z0-9_]{1,48}$/.test(current.code)) return current.code;
    current = current.cause;
  }
  return undefined;
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.log(JSON.stringify({ configured: false, connected: false, message: 'DATABASE_URL is not configured.' }, null, 2));
    return;
  }

  let pool;
  let client;
  let transactionOpen = false;
  let phase = 'create_connection';
  try {
    // Uses the same pg driver, 10-second connection timeout, and validated TLS
    // configuration as the PostgreSQL adapter, without a separate wire probe.
    pool = createPostgresPool('pq-tutor-read-only-preflight');
    phase = 'connect_to_postgres';
    client = await pool.connect();
    phase = 'begin_read_only_transaction';
    await client.query('BEGIN READ ONLY');
    transactionOpen = true;
    await client.query("SET LOCAL statement_timeout = '10s'");

    phase = 'read_database_name';
    const databaseResult = await client.query('SELECT current_database() AS database_name');
    phase = 'list_public_tables';
    const tablesResult = await client.query(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name
    `);

    await client.query('ROLLBACK');
    transactionOpen = false;
    console.log(JSON.stringify({
      configured: true,
      connected: true,
      databaseName: databaseResult.rows[0].database_name,
      publicTableCount: tablesResult.rows.length,
      publicTables: tablesResult.rows.map(row => row.table_name),
      readOnly: true
    }, null, 2));
  } catch (error) {
    if (client && transactionOpen) {
      try { await client.query('ROLLBACK'); } catch { /* Keep rollback errors private too. */ }
    }
    // SQLSTATE is a stable diagnostic code and contains no connection details.
    const code = safeErrorCode(error);
    console.log(JSON.stringify({
      configured: true,
      connected: false,
      readOnly: true,
      phase,
      category: safeFailureCategory(error),
      ...(code ? { errorCode: code } : {}),
      message: 'Connection check failed; details withheld to protect credentials.'
    }, null, 2));
    process.exitCode = 1;
  } finally {
    if (client) client.release();
    if (pool) {
      try { await pool.end(); } catch { /* Do not print driver errors, which may include connection details. */ }
    }
  }
}

main().catch(() => {
  console.log(JSON.stringify({
    configured: Boolean(process.env.DATABASE_URL),
    connected: false,
    readOnly: true,
    message: 'Connection check failed; details withheld to protect credentials.'
  }, null, 2));
  process.exitCode = 1;
});
