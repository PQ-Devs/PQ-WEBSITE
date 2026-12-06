'use strict';

// Add learner username/phone fields and the private email-change verification table.
const { createClient } = require('@tursodatabase/serverless/compat');
const url=String(process.env.TURSO_DATABASE_URL||'').trim();
const authToken=String(process.env.TURSO_AUTH_TOKEN||'').trim();
const report=value=>process.stdout.write(`${JSON.stringify(value,null,2)}\n`);

async function main(){
  if(!url||!authToken){report({configured:false,applied:false,message:'TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must both be configured.'});process.exitCode=1;return;}
  let client;
  try{
    client=createClient({url,authToken});
    const info=await client.execute('PRAGMA table_info("users")'),columns=new Set(info.rows.map(row=>String(row.name??row[1])));
    if(!columns.size)throw Object.assign(new Error(),{safeCode:'USERS_TABLE_MISSING'});
    const applied=await client.execute('SELECT 1 AS applied FROM app_migrations WHERE version=9 LIMIT 1');
    if(!columns.has('username'))await client.execute('ALTER TABLE users ADD COLUMN username TEXT');
    if(!columns.has('learner_phone'))await client.execute("ALTER TABLE users ADD COLUMN learner_phone TEXT NOT NULL DEFAULT ''");
    await client.execute("CREATE UNIQUE INDEX IF NOT EXISTS users_username_case_insensitive ON users(lower(username)) WHERE username IS NOT NULL AND username<>''");
    await client.execute(`CREATE TABLE IF NOT EXISTS learner_email_change_codes (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      new_email TEXT NOT NULL, code_hash TEXT NOT NULL, expires_at TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
    )`);
    await client.execute({sql:'INSERT OR IGNORE INTO app_migrations(version,applied_at) VALUES(9,?)',args:[new Date().toISOString()]});
    report({configured:true,applied:true,alreadyApplied:applied.rows.length>0});
  }catch(error){const code=/^[A-Z0-9_]{1,32}$/.test(String(error?.safeCode||''))?String(error.safeCode):undefined;report({configured:true,applied:false,...(code?{errorCode:code}:{}),message:'Turso learner-account migration failed; details withheld.'});process.exitCode=1;}
  finally{try{client?.close();}catch{}}
}
main().catch(()=>{report({configured:Boolean(url&&authToken),applied:false,message:'Turso learner-account migration failed; details withheld.'});process.exitCode=1;});
