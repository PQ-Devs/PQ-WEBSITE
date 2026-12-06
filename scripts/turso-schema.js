'use strict';

// Copies only the current SQLite schema (tables, indexes, and trigger) to an
// empty Turso database. No row data or SQLite migration records are imported.
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createClient } = require('@tursodatabase/serverless/compat');

const requiredTables = [
  'account_events','anonymous_feedback','app_migrations','calendar_events','calendar_reminder_deliveries','email_previews','notices','online_quizzes','opportunity_directory_links',
  'opportunities','opportunity_discovery_runs','opportunity_discovery_state','opportunity_sources',
  'password_reset_codes','learner_email_change_codes','physical_marks','quiz_attempts','quizzes','resources','schedules','sessions','users'
];
const allowedExistingTables = new Set(['__turso_internal_mvcc_meta', 'pq_turso_import_state']);
const databasePath = path.resolve(process.env.PQ_DATABASE_PATH || path.join(__dirname, '..', 'data', 'pq-tutor.sqlite'));
const url = String(process.env.TURSO_DATABASE_URL || '').trim();
const authToken = String(process.env.TURSO_AUTH_TOKEN || '').trim();
const apply = process.argv.includes('--apply');

function report(value) { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); }

function readSchema() {
  const sqlite = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
    if (tables.length !== requiredTables.length || requiredTables.some(name => !tables.includes(name))) {
      throw new Error('SQLite schema is missing or differs from the expected PQ Tutor table set.');
    }
    const applied = sqlite.prepare('SELECT version FROM app_migrations ORDER BY version').all().map(row => Number(row.version));
    if (![1,2,3,4,5,6,7,8,9,10].every(version => applied.includes(version))) throw new Error('SQLite schema migrations 1–10 are not all applied.');
    const objects = sqlite.prepare("SELECT type,name,sql FROM sqlite_master WHERE type IN ('table','index','trigger') AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,name").all();
    const columns = Object.fromEntries(tables.map(table => [table, sqlite.prepare(`PRAGMA table_info("${table}")`).all().map(column => column.name)]));
    const relationships = tables.flatMap(table => sqlite.prepare(`PRAGMA foreign_key_list("${table}")`).all().map(fk => `${table}.${fk.from}->${fk.table}.${fk.to}`)).sort();
    return { tables, columns, relationships, objects: objects.map(row => `${row.type}:${row.name}`), statements: objects.map(row => row.sql).filter(Boolean) };
  } finally { sqlite.close(); }
}

async function readRemoteShape(client, tables) {
  const transaction = await client.transaction('read');
  try {
    await transaction.execute('PRAGMA foreign_keys=ON');
    const fkMode = await transaction.execute('PRAGMA foreign_keys');
    const columns = {};
    const relationships = [];
    const tableCounts = {};
    for (const table of tables) {
      const info = await transaction.execute(`PRAGMA table_info("${table}")`);
      columns[table] = info.rows.map(column => String(column.name));
      const foreignKeys = await transaction.execute(`PRAGMA foreign_key_list("${table}")`);
      for (const fk of foreignKeys.rows) relationships.push(`${table}.${fk.from}->${fk.table}.${fk.to}`);
      const count = await transaction.execute(`SELECT COUNT(*) AS row_count FROM "${table}"`);
      tableCounts[table] = Number(count.rows[0]?.row_count || 0);
    }
    const objectResult = await transaction.execute("SELECT type,name FROM sqlite_master WHERE type IN ('table','index','trigger') AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT IN ('__turso_internal_mvcc_meta','pq_turso_import_state') ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,name");
    const objects = objectResult.rows.map(row => `${row.type}:${row.name}`);
    await transaction.rollback();
    return { columns, relationships: relationships.sort(), objects, tableCounts, foreignKeyEnforcement: Number(fkMode.rows[0]?.foreign_keys) === 1 };
  } catch (error) {
    try { await transaction.rollback(); } catch {}
    throw error;
  }
}

async function main() {
  if (!url || !authToken) {
    report({ configured: false, applied: false, message: 'TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must both be configured.' });
    process.exitCode = 1;
    return;
  }
  let parsed;
  try { parsed = new URL(url); } catch {
    report({ configured: true, applied: false, message: 'TURSO_DATABASE_URL is not a valid URL.' });
    process.exitCode = 1;
    return;
  }
  if (!['libsql:', 'https:'].includes(parsed.protocol)) {
    report({ configured: true, applied: false, message: 'TURSO_DATABASE_URL must use libsql:// or https://.' });
    process.exitCode = 1;
    return;
  }

  let schema;
  try { schema = readSchema(); } catch (error) {
    report({ configured: true, applied: false, message: error.message });
    process.exitCode = 1;
    return;
  }

  let client;
  let phase = 'connect';
  try {
    client = createClient({ url, authToken });
    phase = 'inspect_target_tables';
    const target = await client.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const targetTables = target.rows.map(row => String(row.name));
    const targetAppTables = targetTables.filter(name => !allowedExistingTables.has(name));
    const matchesExpected = targetAppTables.length === schema.tables.length && schema.tables.every(name => targetAppTables.includes(name));
    if (matchesExpected) {
      phase = 'compare_schema_shape';
      const shape = await readRemoteShape(client, schema.tables);
      const columnMismatches = schema.tables.filter(table => JSON.stringify(shape.columns[table]) !== JSON.stringify(schema.columns[table]));
      const relationshipsMatch = JSON.stringify(shape.relationships) === JSON.stringify(schema.relationships);
      const schemaObjectsMatch = JSON.stringify(shape.objects) === JSON.stringify(schema.objects);
      const allTablesEmpty = Object.values(shape.tableCounts).every(count => count === 0);
      report({ configured: true, applied: false, schemaAlreadyPresent: true, sourceTableCount: schema.tables.length, targetAppTableCount: targetAppTables.length, columnsMatch: columnMismatches.length === 0, columnMismatchTables: columnMismatches, sourceRelationshipCount: schema.relationships.length, targetRelationshipCount: shape.relationships.length, relationshipsMatch, schemaObjectCount: schema.objects.length, targetSchemaObjectCount: shape.objects.length, schemaObjectsMatch, foreignKeyEnforcement: shape.foreignKeyEnforcement, allTablesEmpty, tableRowCounts: shape.tableCounts });
      if (columnMismatches.length || !relationshipsMatch || !schemaObjectsMatch || !shape.foreignKeyEnforcement) process.exitCode = 1;
      return;
    }
    if (targetAppTables.length > 0 || targetTables.some(name => !allowedExistingTables.has(name))) {
      report({ configured: true, applied: false, blocked: 'target_not_empty', sourceTableCount: schema.tables.length, targetTables });
      process.exitCode = 1;
      return;
    }

    if (!apply) {
      report({ configured: true, applied: false, dryRun: true, sourceTableCount: schema.tables.length, schemaObjectCount: schema.statements.length, targetTables, instruction: 'Review this summary, then rerun with --apply to create schema only. No records are copied.' });
      return;
    }

    phase = 'apply_schema';
    await client.batch(schema.statements.map(sql => ({ sql })), 'write');
    phase = 'verify_schema';
    const verify = await client.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const createdTables = verify.rows.map(row => String(row.name)).filter(name => !allowedExistingTables.has(name));
    if (createdTables.length !== schema.tables.length || schema.tables.some(name => !createdTables.includes(name))) {
      report({ configured: true, applied: false, message: 'Schema verification did not match the expected table set.' });
      process.exitCode = 1;
      return;
    }
    const shape = await readRemoteShape(client, schema.tables);
    const columnMismatches = schema.tables.filter(table => JSON.stringify(shape.columns[table]) !== JSON.stringify(schema.columns[table]));
    const relationshipsMatch = JSON.stringify(shape.relationships) === JSON.stringify(schema.relationships);
    const schemaObjectsMatch = JSON.stringify(shape.objects) === JSON.stringify(schema.objects);
    const allTablesEmpty = Object.values(shape.tableCounts).every(count => count === 0);
    report({ configured: true, applied: columnMismatches.length === 0 && relationshipsMatch && schemaObjectsMatch && shape.foreignKeyEnforcement, schemaOnly: true, sourceTableCount: schema.tables.length, createdTableCount: createdTables.length, columnsMatch: columnMismatches.length === 0, columnMismatchTables: columnMismatches, sourceRelationshipCount: schema.relationships.length, targetRelationshipCount: shape.relationships.length, relationshipsMatch, schemaObjectCount: schema.objects.length, targetSchemaObjectCount: shape.objects.length, schemaObjectsMatch, foreignKeyEnforcement: shape.foreignKeyEnforcement, allTablesEmpty, tableRowCounts: shape.tableCounts, tableNames: createdTables, recordsImported: false });
    if (columnMismatches.length || !relationshipsMatch || !schemaObjectsMatch || !shape.foreignKeyEnforcement) process.exitCode = 1;
  } catch (error) {
    const errorCode = /^[A-Z0-9_]{1,32}$/.test(String(error?.code || '')) ? String(error.code) : undefined;
    report({ configured: true, applied: false, phase, ...(errorCode ? { errorCode } : {}), message: 'Turso schema operation failed; details withheld to protect credentials.' });
    process.exitCode = 1;
  } finally {
    try { client?.close(); } catch { /* Keep output safe. */ }
  }
}

main().catch(() => {
  report({ configured: Boolean(url && authToken), applied: false, message: 'Turso schema operation failed; details withheld to protect credentials.' });
  process.exitCode = 1;
});
