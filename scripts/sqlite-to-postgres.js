'use strict';

// Standalone migration utility. This script is never loaded by server.js.
// Usage:
//   node scripts/sqlite-to-postgres.js schema
//   node scripts/sqlite-to-postgres.js import <backup.sqlite>
//   node scripts/sqlite-to-postgres.js compare <backup.sqlite>
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { createPostgresPool } = require('./postgres-connection');

const TABLES = [
  { name: 'users', key: ['id'], columns: ['id','display_name','email','password_hash','role','status','grade','access_end_date','created_at','updated_at'] },
  { name: 'sessions', key: ['token_hash'], columns: ['token_hash','user_id','expires_at','created_at'] },
  { name: 'password_reset_codes', key: ['user_id'], columns: ['user_id','code_hash','expires_at','attempts','created_at','used_at'] },
  { name: 'resources', key: ['id'], columns: ['id','title','subject','summary','grade','content','created_at','topic','kind','status','is_sample','external_url','file_name','storage_name','mime_type','file_size','updated_at'] },
  { name: 'notices', key: ['id'], columns: ['id','title','body','grade','created_at','audience','status','is_sample','updated_at'] },
  { name: 'schedules', key: ['id'], columns: ['id','day','time','focus','format','grade_min','grade_max','is_sample'] },
  { name: 'quizzes', key: ['id'], columns: ['id','title','subject','grade','questions_json'] },
  { name: 'account_events', key: ['id'], columns: ['id','actor_id','target_id','action','detail','created_at'] },
  { name: 'opportunities', key: ['id'], columns: ['id','category','title','provider','eligibility','opening_date','deadline','deadline_time','study_level','status','official_url','source_url','last_checked','discovered_at','description','is_sample','origin','review_reason','created_at','updated_at','duplicate_of'] },
  { name: 'opportunity_sources', key: ['id'], columns: ['id','name','provider','source_type','source_url','category','enabled','terms_confirmed','direct_provider','last_attempted_at','last_success_at','last_error','created_at','updated_at'] },
  { name: 'opportunity_discovery_state', key: ['id'], columns: ['id','last_scheduled_slot'] },
  { name: 'opportunity_discovery_runs', key: ['id'], columns: ['id','started_at','finished_at','source_count','imported_count','error_count','trigger'] },
  { name: 'email_previews', key: ['id'], columns: ['id','notice_id','actor_id','preview_json','created_at'] },
  { name: 'app_migrations', key: ['version'], columns: ['version','applied_at'] },
  { name: 'online_quizzes', key: ['id'], columns: ['id','title','grade','subject','topic','duration_minutes','release_at','status','questions_json','is_sample','created_by','created_at','updated_at'] },
  { name: 'quiz_attempts', key: ['id'], columns: ['id','quiz_id','learner_id','answers_json','score','total','started_at','submitted_at'] },
  { name: 'physical_marks', key: ['id'], columns: ['id','learner_id','grade','subject','test_date','score','maximum','note','is_sample','entered_by','created_at','updated_at'] },
  { name: 'anonymous_feedback', key: ['id'], columns: ['id','category','message','status','created_at'] }
];

const RELATIONSHIPS = [
  ['sessions','user_id','users','id'],
  ['password_reset_codes','user_id','users','id'],
  ['account_events','actor_id','users','id'],
  ['account_events','target_id','users','id'],
  ['opportunities','duplicate_of','opportunities','id'],
  ['email_previews','notice_id','notices','id'],
  ['email_previews','actor_id','users','id'],
  ['online_quizzes','created_by','users','id'],
  ['quiz_attempts','quiz_id','online_quizzes','id'],
  ['quiz_attempts','learner_id','users','id'],
  ['physical_marks','learner_id','users','id'],
  ['physical_marks','entered_by','users','id']
];

const quoteIdentifier = value => `"${String(value).replaceAll('"', '""')}"`;
const expectedByName = new Map(TABLES.map(table => [table.name, table]));

function openSqlite(filename) {
  const resolved = path.resolve(filename);
  if (!fs.existsSync(resolved)) throw new Error(`SQLite backup not found: ${resolved}`);
  const db = new DatabaseSync(resolved, { readOnly: true });
  const integrity = db.prepare('PRAGMA integrity_check').all().map(row => Object.values(row)[0]);
  if (integrity.length !== 1 || integrity[0] !== 'ok') {
    db.close();
    throw new Error('SQLite backup failed its integrity check.');
  }
  const violations = db.prepare('PRAGMA foreign_key_check').all().length;
  if (violations) {
    db.close();
    throw new Error(`SQLite backup has ${violations} foreign-key violations.`);
  }
  const actualTables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name));
  const missing = TABLES.filter(table => !actualTables.has(table.name)).map(table => table.name);
  const extra = [...actualTables].filter(table => !expectedByName.has(table));
  if (missing.length || extra.length) {
    db.close();
    throw new Error(`SQLite schema differs from the prepared migration map (missing: ${missing.join(', ') || 'none'}; extra: ${extra.join(', ') || 'none'}).`);
  }
  for (const table of TABLES) {
    const actualColumns = db.prepare(`PRAGMA table_info(${quoteIdentifier(table.name)})`).all().map(row => row.name);
    if (actualColumns.join('\0') !== table.columns.join('\0')) {
      db.close();
      throw new Error(`SQLite columns differ from the prepared migration map for table ${table.name}.`);
    }
  }
  return db;
}

function sqliteCounts(db) {
  return Object.fromEntries(TABLES.map(table => [table.name,
    String(db.prepare(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(table.name)}`).get().count)]));
}

function sqliteRows(db, table) {
  const ordering = table.key.map(quoteIdentifier).join(',');
  return db.prepare(`SELECT ${table.columns.map(quoteIdentifier).join(',')} FROM ${quoteIdentifier(table.name)} ORDER BY ${ordering}`).iterate();
}

function sourceFingerprint(filename) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filename);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function targetCountsSql(table) {
  return `SELECT COUNT(*)::text AS count FROM public.${quoteIdentifier(table.name)}`;
}

async function readTargetCounts(client) {
  const counts = {};
  for (const table of TABLES) {
    const result = await client.query(targetCountsSql(table));
    counts[table.name] = result.rows[0].count;
  }
  return counts;
}

async function verifyPostgresColumns(client) {
  for (const table of TABLES) {
    const result = await client.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`,
      [table.name]
    );
    const actual = result.rows.map(row => row.column_name);
    if (actual.join('\0') !== table.columns.join('\0')) {
      throw new Error(`PostgreSQL schema is missing or has reordered columns for ${table.name}; apply the prepared schema and inspect manually.`);
    }
  }
}

async function relationshipCounts(client) {
  const results = [];
  for (const [child, childKey, parent, parentKey] of RELATIONSHIPS) {
    const result = await client.query(
      `SELECT COUNT(*)::text AS count FROM public.${quoteIdentifier(child)} c LEFT JOIN public.${quoteIdentifier(parent)} p ON p.${quoteIdentifier(parentKey)}=c.${quoteIdentifier(childKey)} WHERE c.${quoteIdentifier(childKey)} IS NOT NULL AND p.${quoteIdentifier(parentKey)} IS NULL`
    );
    results.push({ relationship: `${child}.${childKey} -> ${parent}.${parentKey}`, orphanRows: result.rows[0].count });
  }
  return results;
}

async function applySchema(pool) {
  const schemaPath = path.join(__dirname, '..', 'migrations', 'postgres', '001-pq-tutor-schema.sql');
  const schema = fs.readFileSync(schemaPath, 'utf8');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(schema);
    await client.query('COMMIT');
    console.log(`Prepared PostgreSQL schema applied from ${path.relative(process.cwd(), schemaPath)}. Website database unchanged (SQLite).`);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function importSnapshot(pool, backupPath) {
  const sourcePath = path.resolve(backupPath);
  const sqlite = openSqlite(sourcePath);
  const sourceCounts = sqliteCounts(sqlite);
  const fingerprint = await sourceFingerprint(sourcePath);
  const client = await pool.connect();
  try {
    await verifyPostgresColumns(client);
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(734620261113)');
    const state = await client.query('SELECT id FROM public.pq_sqlite_import_state WHERE id=1 FOR UPDATE');
    const beforeCounts = await readTargetCounts(client);
    if (state.rowCount === 0 && Object.values(beforeCounts).some(count => count !== '0')) {
      throw new Error('Target app tables are not empty and do not have PQ Tutor import-state metadata. No rows were changed.');
    }

    for (const table of TABLES) {
      const columns = table.columns.map(quoteIdentifier).join(',');
      const placeholders = table.columns.map((_, index) => `$${index + 1}`).join(',');
      const keyColumns = table.key.map(quoteIdentifier).join(',');
      const updates = table.columns.filter(column => !table.key.includes(column));
      const conflict = updates.length
        ? `DO UPDATE SET ${updates.map(column => `${quoteIdentifier(column)}=EXCLUDED.${quoteIdentifier(column)}`).join(',')}`
        : 'DO NOTHING';
      const sql = `INSERT INTO public.${quoteIdentifier(table.name)} (${columns}) VALUES (${placeholders}) ON CONFLICT (${keyColumns}) ${conflict}`;
      const statement = sqlite.prepare(`SELECT ${columns} FROM ${quoteIdentifier(table.name)} ORDER BY ${table.key.map(quoteIdentifier).join(',')}`);
      for (const row of statement.iterate()) {
        await client.query(sql, table.columns.map(column => row[column]));
      }
    }

    for (const table of TABLES.filter(table => table.columns.includes('id') && table.name !== 'opportunity_discovery_state')) {
      const name = table.name;
      await client.query(
        `SELECT setval(pg_get_serial_sequence($1,'id'), COALESCE(MAX(id),1), MAX(id) IS NOT NULL) FROM public.${quoteIdentifier(name)}`,
        [`public.${name}`]
      );
    }
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    const targetCounts = await readTargetCounts(client);
    const relationships = await relationshipCounts(client);
    if (relationships.some(item => item.orphanRows !== '0')) {
      throw new Error('PostgreSQL relationship check found orphan rows. The import transaction was rolled back.');
    }
    await client.query(
      `INSERT INTO public.pq_sqlite_import_state (id,source_sha256,imported_at,source_counts,target_counts)
       VALUES (1,$1,NOW(),$2::jsonb,$3::jsonb)
       ON CONFLICT (id) DO UPDATE SET source_sha256=EXCLUDED.source_sha256, imported_at=EXCLUDED.imported_at,
         source_counts=EXCLUDED.source_counts, target_counts=EXCLUDED.target_counts`,
      [fingerprint, JSON.stringify(sourceCounts), JSON.stringify(targetCounts)]
    );
    await client.query('COMMIT');
    console.log(JSON.stringify({
      result: 'import committed',
      backup: sourcePath,
      backupSha256: fingerprint,
      sourceCounts,
      targetCounts,
      relationships,
      note: 'Only counts and relationship totals are displayed; row values are not logged.'
    }, null, 2));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
    sqlite.close();
  }
}

async function compareSnapshot(pool, backupPath) {
  const sqlite = openSqlite(backupPath);
  const sourceCounts = sqliteCounts(sqlite);
  const client = await pool.connect();
  try {
    await verifyPostgresColumns(client);
    const targetCounts = await readTargetCounts(client);
    const relationships = await relationshipCounts(client);
    const differences = TABLES.filter(table => sourceCounts[table.name] !== targetCounts[table.name])
      .map(table => ({ table: table.name, sqliteRows: sourceCounts[table.name], postgresRows: targetCounts[table.name] }));
    console.log(JSON.stringify({ result: differences.length || relationships.some(item => item.orphanRows !== '0') ? 'review differences' : 'counts and relationships match', sourceCounts, targetCounts, countDifferences: differences, relationships }, null, 2));
  } finally {
    client.release();
    sqlite.close();
  }
}

function safeFailure(error) {
  if (error && typeof error.message === 'string' && !/password|hash|token|connection string|postgres(?:ql)?:\/\//i.test(error.message)) {
    console.error(`Migration stopped safely: ${error.message}`);
    return;
  }
  const code = error?.code ? ` (error code ${String(error.code).slice(0, 32)})` : '';
  console.error(`Migration stopped safely${code}. Details withheld; check the schema, DATABASE_URL, and Supabase permissions locally.`);
}

async function main() {
  const [command, argument] = process.argv.slice(2);
  if (!['schema','import','compare'].includes(command) || (command !== 'schema' && !argument) || process.argv.length !== (command === 'schema' ? 3 : 4)) {
    throw new Error('Usage: node scripts/sqlite-to-postgres.js schema | import <backup.sqlite> | compare <backup.sqlite>');
  }
  const pool = createPostgresPool(`pq-tutor-${command}`);
  try {
    if (command === 'schema') await applySchema(pool);
    if (command === 'import') await importSnapshot(pool, argument);
    if (command === 'compare') await compareSnapshot(pool, argument);
  } finally {
    await pool.end();
  }
}

main().catch(error => {
  safeFailure(error);
  process.exitCode = 1;
});
