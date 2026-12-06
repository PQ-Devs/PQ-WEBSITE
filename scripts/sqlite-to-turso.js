'use strict';

// Imports a verified SQLite snapshot to an already-prepared, empty Turso DB.
// It preserves account hashes and feature rows, but deliberately invalidates
// sessions and password-reset codes in the staging copy.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { createClient } = require('@tursodatabase/serverless/compat');

const TABLES = [
  { name:'users', key:['id'], columns:['id','display_name','email','password_hash','role','status','grade','access_end_date','created_at','updated_at','requested_grade','requested_subjects','enrollment_type','guardian_name','guardian_relationship','guardian_phone','guardian_email','guardian_email_consent','profile_picture_storage','username','learner_phone'] },
  { name:'sessions', key:['token_hash'], columns:['token_hash','user_id','expires_at','created_at'], invalidate:true },
  { name:'password_reset_codes', key:['user_id'], columns:['user_id','code_hash','expires_at','attempts','created_at','used_at'], invalidate:true },
  { name:'learner_email_change_codes', key:['user_id'], columns:['user_id','new_email','code_hash','expires_at','attempts','created_at'], invalidate:true },
  { name:'resource_folders', key:['id'], columns:['id','grade','subject','name','created_at','updated_at'] },
  { name:'resources', key:['id'], columns:['id','title','subject','summary','grade','content','created_at','topic','kind','status','is_sample','external_url','file_name','storage_name','mime_type','file_size','updated_at','folder_id'] },
  { name:'notices', key:['id'], columns:['id','title','body','grade','created_at','audience','status','is_sample','updated_at','update_type','grades_json','subjects_json','review_required'] },
  { name:'schedules', key:['id'], columns:['id','day','time','focus','format','grade_min','grade_max','is_sample'] },
  { name:'quizzes', key:['id'], columns:['id','title','subject','grade','questions_json'] },
  { name:'account_events', key:['id'], columns:['id','actor_id','target_id','action','detail','created_at'] },
  { name:'opportunities', key:['id'], columns:['id','category','title','provider','eligibility','opening_date','deadline','deadline_time','study_level','status','official_url','source_url','last_checked','reviewed_at','discovered_at','description','is_sample','origin','review_reason','created_at','updated_at','duplicate_of'], deferDuplicateLink:true },
  { name:'opportunity_sources', key:['id'], columns:['id','name','provider','source_type','source_url','category','enabled','terms_confirmed','direct_provider','last_attempted_at','last_success_at','last_error','created_at','updated_at'] },
  { name:'opportunity_directory_links', key:['id'], columns:['id','name','description','url','enabled','created_at','updated_at'] },
  { name:'opportunity_discovery_state', key:['id'], columns:['id','last_scheduled_slot'] },
  { name:'opportunity_discovery_runs', key:['id'], columns:['id','started_at','finished_at','source_count','imported_count','error_count','trigger'] },
  { name:'email_previews', key:['id'], columns:['id','notice_id','actor_id','preview_json','created_at'] },
  { name:'app_migrations', key:['version'], columns:['version','applied_at'] },
  { name:'online_quizzes', key:['id'], columns:['id','title','grade','subject','topic','duration_minutes','release_at','status','questions_json','is_sample','created_by','created_at','updated_at'] },
  { name:'quiz_attempts', key:['id'], columns:['id','quiz_id','learner_id','answers_json','score','total','started_at','submitted_at'] },
  { name:'physical_marks', key:['id'], columns:['id','learner_id','grade','subject','test_date','score','maximum','note','is_sample','entered_by','created_at','updated_at'] },
  { name:'anonymous_feedback', key:['id'], columns:['id','category','message','status','created_at'] },
  { name:'calendar_events', key:['id'], columns:['id','owner_user_id','created_by','title','description','start_at','end_at','category','audience','grades_json','subjects_json','email_reminder','email_learners','email_guardians','created_at','updated_at'] },
  { name:'calendar_reminder_deliveries', key:['id'], columns:['id','event_id','recipient_user_id','recipient_type','reminder_key','scheduled_for','status','attempted_at','created_at','updated_at'] }
];
const OPPORTUNITY_DIRECTORY_SEEDS = [
  {id:1,name:'iYouth SA opportunity feeds',description:'Browse its bursary, internship and learnership feeds.',url:'https://iyouth.co.za/rss-feeds'},
  {id:2,name:'SA Bursaries',description:'Its contact page invites funders to submit listings; automated reuse permission is not confirmed.',url:'https://www.zabursaries.co.za/bursary-news/'},
  {id:3,name:'All Bursaries · still open',description:'Use as a lead, then verify details with the funder; do not copy its descriptions.',url:'https://allbursaries.co.za/bursaries-still-open'}
];
const TRACKING_TABLE = 'pq_turso_import_state';
const ALLOWED_NON_APP_TABLES = new Set(['__turso_internal_mvcc_meta', TRACKING_TABLE]);
const MAX_BIND_PARAMS = 800;
const MAX_BATCH_BYTES = 1024 * 1024;
const quote = value => `"${String(value).replaceAll('"','""')}"`;
const sourceArgument = process.argv[2] || '';
const sourcePath = sourceArgument ? path.resolve(sourceArgument) : '';
const url = String(process.env.TURSO_DATABASE_URL || '').trim();
const authToken = String(process.env.TURSO_AUTH_TOKEN || '').trim();
const tableByName = new Map(TABLES.map(table => [table.name, table]));

function report(value) { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); }
function asSafeNumber(value) { return typeof value === 'bigint' ? Number(value) : value; }
function stableRow(row, columns) { return columns.map(column => asSafeNumber(row[column])); }
function countMap(db) {
  return Object.fromEntries(TABLES.map(table => [table.name, String(db.prepare(`SELECT COUNT(*) AS n FROM ${quote(table.name)}`).get().n)]));
}
function openSnapshot(filename) {
  if (!filename || !fs.existsSync(filename)) throw new Error('Choose an existing SQLite backup file.');
  const db = new DatabaseSync(filename, { readOnly:true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all().map(row => Object.values(row)[0]);
    if (integrity.length !== 1 || integrity[0] !== 'ok') throw new Error('The SQLite backup failed its integrity check.');
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('The SQLite backup has foreign-key violations.');
    const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
    const expected = TABLES.map(table => table.name).sort();
    if (names.length !== expected.length || names.some((name,index) => name !== expected[index])) throw new Error('The SQLite backup does not match the prepared PQ Tutor schema.');
    for (const table of TABLES) {
      const columns = db.prepare(`PRAGMA table_info(${quote(table.name)})`).all().map(row => row.name);
      if (columns.join('\0') !== table.columns.join('\0')) throw new Error(`The SQLite schema differs for table ${table.name}.`);
    }
    return db;
  } catch (error) { db.close(); throw error; }
}
function sourceRows(db, table) {
  const order = table.key.map(quote).join(',');
  return db.prepare(`SELECT ${table.columns.map(quote).join(',')} FROM ${quote(table.name)} ORDER BY ${order}`).iterate();
}
function makeInsert(table, rows) {
  const columns = table.columns;
  const values = [];
  const tuples = rows.map(row => {
    const placeholders = columns.map(column => {
      values.push(table.deferDuplicateLink && column === 'duplicate_of' ? null : row[column]);
      return '?';
    });
    return `(${placeholders.join(',')})`;
  });
  const keys = table.key.map(quote).join(',');
  const mutable = columns.filter(column => !table.key.includes(column));
  const update = mutable.length
    ? `DO UPDATE SET ${mutable.map(column => `${quote(column)}=excluded.${quote(column)}`).join(',')}`
    : 'DO NOTHING';
  return { sql:`INSERT INTO ${quote(table.name)} (${columns.map(quote).join(',')}) VALUES ${tuples.join(',')} ON CONFLICT (${keys}) ${update}`, args:values };
}
function toRemoteObject(result, row) {
  return Object.fromEntries(result.columns.map((column,index) => [column, asSafeNumber(row[column] === undefined ? row[index] : row[column])]));
}
async function tableCounts(client) {
  const counts = {};
  for (const table of TABLES) {
    const result = await client.execute(`SELECT COUNT(*) AS n FROM ${quote(table.name)}`);
    counts[table.name] = String(asSafeNumber(result.rows[0]?.n || 0));
  }
  return counts;
}
async function contentDigest(rows, columns) {
  const hash = crypto.createHash('sha256');
  for (const row of rows) hash.update(`${JSON.stringify(stableRow(row, columns))}\n`);
  return hash.digest('hex');
}
async function digestRemoteTable(client, table) {
  const hash = crypto.createHash('sha256');
  const sql = `SELECT ${table.columns.map(quote).join(',')} FROM ${quote(table.name)} ORDER BY ${table.key.map(quote).join(',')}`;
  const result = await client.execute(sql);
  for (const row of result.rows) hash.update(`${JSON.stringify(stableRow(toRemoteObject(result,row),table.columns))}\n`);
  return hash.digest('hex');
}
async function updateProgress(tx, state, tableName, rowsDone, completed) {
  const completedTables = [...completed];
  await tx.execute({
    sql:`UPDATE ${quote(TRACKING_TABLE)} SET state='in_progress',current_table=?,rows_done=?,completed_tables_json=?,updated_at=? WHERE id=1`,
    args:[tableName,rowsDone,JSON.stringify(completedTables),new Date().toISOString()]
  });
}
async function verifyRemoteSchema(client) {
  const remoteNamesResult = await client.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  const names = remoteNamesResult.rows.map(row => String(row.name));
  const appNames = names.filter(name => !ALLOWED_NON_APP_TABLES.has(name)).sort();
  const expected = TABLES.map(table => table.name).sort();
  if (appNames.length !== expected.length || appNames.some((name,index) => name !== expected[index])) throw new Error('Turso does not have exactly the prepared PQ Tutor app tables.');
  for (const table of TABLES) {
    const result = await client.execute(`PRAGMA table_info(${quote(table.name)})`);
    const columns = result.rows.map(row => String(row.name));
    if (columns.join('\0') !== table.columns.join('\0')) throw new Error(`Turso schema differs for table ${table.name}.`);
  }
}
async function verifyForeignKeys(client) {
  const tx = await client.transaction('read');
  try {
    await tx.execute('PRAGMA foreign_keys=ON');
    const enabled = await tx.execute('PRAGMA foreign_keys');
    if (Number(enabled.rows[0]?.foreign_keys) !== 1) throw new Error('Turso foreign-key enforcement is unavailable.');
    const violations = await tx.execute('PRAGMA foreign_key_check');
    const count = violations.rows.length;
    await tx.rollback();
    if (count) throw new Error(`Turso has ${count} foreign-key violations after import.`);
    return { enabled:true, violations:count };
  } catch (error) { try { await tx.rollback(); } catch {} throw error; }
}
async function readState(client) {
  try {
    const result = await client.execute(`SELECT source_sha256,state,completed_tables_json,source_counts_json FROM ${quote(TRACKING_TABLE)} WHERE id=1`);
    return result.rows[0] ? toRemoteObject(result,result.rows[0]) : null;
  } catch { return null; }
}
async function setState(client, { fingerprint,state,completed,sourceCounts,importedCounts,currentTable='',rowsDone=0 }) {
  const tx = await client.transaction('write');
  try {
    await tx.execute(`INSERT INTO ${quote(TRACKING_TABLE)} (id,source_sha256,state,completed_tables_json,source_counts_json,imported_counts_json,current_table,rows_done,updated_at)
      VALUES (1,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET source_sha256=excluded.source_sha256,state=excluded.state,completed_tables_json=excluded.completed_tables_json,source_counts_json=excluded.source_counts_json,imported_counts_json=excluded.imported_counts_json,current_table=excluded.current_table,rows_done=excluded.rows_done,updated_at=excluded.updated_at`,
    [fingerprint,state,JSON.stringify(completed),JSON.stringify(sourceCounts),JSON.stringify(importedCounts),currentTable,rowsDone,new Date().toISOString()]);
    await tx.commit();
  } catch (error) { try { await tx.rollback(); } catch {} throw error; }
}
async function importTable(client, db, table, completed, fingerprint, sourceCounts, importedCounts) {
  if (completed.includes(table.name)) return;
  if (table.invalidate) {
    importedCounts[table.name] = '0';
    completed.push(table.name);
    await setState(client,{fingerprint,state:'in_progress',completed,sourceCounts,importedCounts});
    return;
  }
  const rows = [];
  let bindCount = 0;
  let bytes = 0;
  let rowsDone = 0;
  const maxRows = Math.max(1,Math.floor(MAX_BIND_PARAMS / table.columns.length));
  const flush = async () => {
    if (!rows.length) return;
    const command = makeInsert(table,rows);
    const tx = await client.transaction('write');
    try {
      await tx.execute('PRAGMA foreign_keys=ON');
      const enabled = await tx.execute('PRAGMA foreign_keys');
      if (Number(enabled.rows[0]?.foreign_keys) !== 1) throw new Error('Turso foreign-key enforcement is unavailable.');
      await tx.execute({sql:command.sql,args:command.args});
      rowsDone += rows.length;
      const nextCompleted = [...completed];
      await updateProgress(tx,{fingerprint},table.name,rowsDone,nextCompleted);
      await tx.commit();
      rows.length = 0; bindCount = 0; bytes = 0;
    } catch (error) { try { await tx.rollback(); } catch {} throw error; }
  };
  for (const row of sourceRows(db,table)) {
    const rowBytes = table.columns.reduce((sum,column)=>sum+Buffer.byteLength(JSON.stringify(row[column] ?? null)),0);
    if (rows.length && (bindCount + table.columns.length > MAX_BIND_PARAMS || bytes + rowBytes > MAX_BATCH_BYTES || rows.length >= maxRows)) await flush();
    rows.push(row); bindCount += table.columns.length; bytes += rowBytes;
    if (bindCount >= MAX_BIND_PARAMS || bytes >= MAX_BATCH_BYTES || rows.length >= maxRows) await flush();
  }
  await flush();
  completed.push(table.name);
  importedCounts[table.name] = sourceCounts[table.name];
  await setState(client,{fingerprint,state:'in_progress',completed,sourceCounts,importedCounts});
}
async function restoreDuplicateLinks(client,db,completed,fingerprint,sourceCounts,importedCounts) {
  if (completed.includes('opportunities_duplicate_links')) return;
  const links = [...db.prepare('SELECT id,duplicate_of FROM opportunities WHERE duplicate_of IS NOT NULL ORDER BY id').iterate()];
  if (links.length) {
    const tx = await client.transaction('write');
    try {
      for (const link of links) await tx.execute({sql:'UPDATE opportunities SET duplicate_of=? WHERE id=?',args:[link.duplicate_of,link.id]});
      await tx.commit();
    } catch (error) { try { await tx.rollback(); } catch {} throw error; }
  }
  completed.push('opportunities_duplicate_links');
  await setState(client,{fingerprint,state:'in_progress',completed,sourceCounts,importedCounts});
}
async function verifyData(client,db,importedCounts) {
  const targetCounts = await tableCounts(client);
  const differences = TABLES.filter(table => targetCounts[table.name] !== importedCounts[table.name])
    .map(table => ({table:table.name,expected:importedCounts[table.name],actual:targetCounts[table.name]}));
  const digestMismatches = [];
  for (const table of TABLES) {
    if (table.invalidate) continue;
    const sourceDigest = await contentDigest(sourceRows(db,table),table.columns);
    const targetDigest = await digestRemoteTable(client,table);
    if (sourceDigest !== targetDigest) digestMismatches.push(table.name);
  }
  if (differences.length || digestMismatches.length) throw new Error('Turso data verification failed; review table counts and snapshot state.');
  const foreignKeys = await verifyForeignKeys(client);
  return {targetCounts,differences,digestMismatches,foreignKeys};
}
async function main() {
  if (!url || !authToken) { report({configured:false,imported:false,message:'TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must be configured.'}); process.exitCode=1; return; }
  if (!sourcePath || !fs.existsSync(sourcePath)) { report({configured:true,imported:false,message:'Provide the verified SQLite backup path.'}); process.exitCode=1; return; }
  const db = openSnapshot(sourcePath);
  let client;
  try {
    const fingerprint = await new Promise((resolve,reject)=>{
      const hash=crypto.createHash('sha256'),stream=fs.createReadStream(sourcePath);
      stream.on('data',chunk=>hash.update(chunk)); stream.on('error',reject); stream.on('end',()=>resolve(hash.digest('hex')));
    });
    const sourceCounts = countMap(db);
    const importedCounts = {...sourceCounts,sessions:'0',password_reset_codes:'0',learner_email_change_codes:'0'};
    client = createClient({url,authToken});
    await verifyRemoteSchema(client);
    const hasTracking = (await client.execute("SELECT name FROM sqlite_master WHERE type='table' AND name=?",[TRACKING_TABLE])).rows.length > 0;
    const initialTargetCounts = await tableCounts(client);
    const state = hasTracking ? await readState(client) : null;
    if (!state) {
      if (Object.entries(initialTargetCounts).some(([table,count])=>table!=='opportunity_directory_links'&&count!=='0')) throw new Error('Refusing import: Turso app tables are not empty and there is no matching importer state.');
      const directoryRows=(await client.execute('SELECT id,name,description,url,enabled FROM opportunity_directory_links ORDER BY id')).rows;
      if(directoryRows.length>OPPORTUNITY_DIRECTORY_SEEDS.length)throw new Error('Refusing import: Turso directory contains custom rows before import.');
      for(const row of directoryRows){const seed=OPPORTUNITY_DIRECTORY_SEEDS.find(item=>Number(row.id)===item.id);if(!seed||row.name!==seed.name||row.description!==seed.description||row.url!==seed.url||Number(row.enabled)!==1)throw new Error('Refusing import: Turso directory contains edited or custom rows before import.');}
      for(const row of directoryRows)await client.execute({sql:'DELETE FROM opportunity_directory_links WHERE id=?',args:[Number(row.id)]});
      if (!hasTracking) await client.execute(`CREATE TABLE ${quote(TRACKING_TABLE)} (id INTEGER PRIMARY KEY CHECK(id=1),source_sha256 TEXT NOT NULL,state TEXT NOT NULL,completed_tables_json TEXT NOT NULL,source_counts_json TEXT NOT NULL,imported_counts_json TEXT NOT NULL,current_table TEXT NOT NULL,rows_done INTEGER NOT NULL,updated_at TEXT NOT NULL)`);
      await setState(client,{fingerprint,state:'in_progress',completed:[],sourceCounts,importedCounts});
    } else {
      if (state.source_sha256 !== fingerprint) throw new Error('Refusing import: Turso already tracks a different SQLite snapshot.');
      if (state.state === 'complete') {
        const verified = await verifyData(client,db,importedCounts);
        report({configured:true,connected:true,imported:false,alreadyImported:true,readOnlyCheckAfterImport:true,sourceCounts,importedCounts,targetCounts:verified.targetCounts,foreignKeyEnforcement:verified.foreignKeys.enabled,foreignKeyViolations:verified.foreignKeys.violations,sessionsCopied:false,passwordResetCodesCopied:false,emailChangeCodesCopied:false,note:'Existing account password hashes are preserved; staging sessions and reset codes are intentionally not copied.'});
        return;
      }
      let completed; try { completed=JSON.parse(state.completed_tables_json); } catch { throw new Error('Turso import progress is invalid; do not continue automatically.'); }
      if (!Array.isArray(completed) || completed.some(name=>!tableByName.has(name)&&name!=='opportunities_duplicate_links')) throw new Error('Turso import progress is invalid; do not continue automatically.');
      if (JSON.stringify(JSON.parse(state.source_counts_json)) !== JSON.stringify(sourceCounts)) throw new Error('The tracked source counts do not match this SQLite snapshot.');
    }
    const activeState = await readState(client);
    const completed = JSON.parse(activeState.completed_tables_json);
    for (const table of TABLES) await importTable(client,db,table,completed,fingerprint,sourceCounts,importedCounts);
    await restoreDuplicateLinks(client,db,completed,fingerprint,sourceCounts,importedCounts);
    const verified = await verifyData(client,db,importedCounts);
    await setState(client,{fingerprint,state:'complete',completed,sourceCounts,importedCounts});
    report({configured:true,connected:true,imported:true,sourceCounts,importedCounts,targetCounts:verified.targetCounts,foreignKeyEnforcement:verified.foreignKeys.enabled,foreignKeyViolations:verified.foreignKeys.violations,verifiedTables:TABLES.length,sessionsCopied:false,passwordResetCodesCopied:false,emailChangeCodesCopied:false,note:'Account password hashes and feature records were copied. Existing sessions, password reset codes, and pending email verification codes were intentionally invalidated in Turso.'});
  } finally { try { client?.close(); } catch {} db.close(); }
}

main().catch(error=>{
  const code = /^[A-Z0-9_]{1,32}$/.test(String(error?.code||'')) ? String(error.code) : undefined;
  report({configured:Boolean(url&&authToken),imported:false,...(code?{errorCode:code}:{}),message:'Turso import stopped safely; details withheld. Check connectivity, schema, and importer state.'});
  process.exitCode=1;
});
