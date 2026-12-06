'use strict';

// Explicit Turso migration v10. Never called automatically by server.js.
const { createClient } = require('@tursodatabase/serverless/compat');
const url=String(process.env.TURSO_DATABASE_URL||'').trim();
const authToken=String(process.env.TURSO_AUTH_TOKEN||'').trim();
const report=value=>process.stdout.write(`${JSON.stringify(value,null,2)}\n`);

async function main(){
  if(!url||!authToken){report({configured:false,applied:false,message:'TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must both be configured.'});process.exitCode=1;return;}
  let client;
  try{
    client=createClient({url,authToken});
    const info=await client.execute('PRAGMA table_info("users")');
    const columns=new Set(info.rows.map(row=>String(row.name??row[1])));
    if(!columns.size)throw Object.assign(new Error(),{safeCode:'USERS_TABLE_MISSING'});
    const applied=await client.execute('SELECT 1 AS applied FROM app_migrations WHERE version=10 LIMIT 1');
    if(!columns.has('account_type'))await client.execute("ALTER TABLE users ADD COLUMN account_type TEXT NOT NULL DEFAULT 'learner' CHECK(account_type IN ('learner','tutor','admin'))");
    if(!columns.has('tutor_phone'))await client.execute("ALTER TABLE users ADD COLUMN tutor_phone TEXT NOT NULL DEFAULT ''");
    if(!columns.has('tutor_subjects'))await client.execute("ALTER TABLE users ADD COLUMN tutor_subjects TEXT NOT NULL DEFAULT '[]'");
    if(!columns.has('tutor_background'))await client.execute("ALTER TABLE users ADD COLUMN tutor_background TEXT NOT NULL DEFAULT ''");
    await client.execute("UPDATE users SET account_type='admin' WHERE role='admin' AND account_type='learner'");
    await client.execute('DROP TRIGGER IF EXISTS approved_learners_require_grade_and_end');
    await client.execute(`CREATE TRIGGER approved_learners_require_grade_and_end
      BEFORE UPDATE OF status,grade,access_end_date ON users
      WHEN NEW.account_type='learner' AND NEW.status='approved'
        AND (NEW.grade IS NULL OR NEW.access_end_date IS NULL OR length(NEW.access_end_date)!=10)
      BEGIN SELECT RAISE(ABORT,'approved learner requires grade and access end date'); END`);
    await client.execute('CREATE INDEX IF NOT EXISTS users_account_type_status ON users(account_type,status)');
    await client.execute({sql:'INSERT OR IGNORE INTO app_migrations(version,applied_at) VALUES(10,?)',args:[new Date().toISOString()]});
    report({configured:true,applied:true,alreadyApplied:applied.rows.length>0});
  }catch(error){const code=/^[A-Z0-9_]{1,32}$/.test(String(error?.safeCode||''))?String(error.safeCode):undefined;report({configured:true,applied:false,...(code?{errorCode:code}:{}),message:'Turso tutor-account migration failed; details withheld.'});process.exitCode=1;}
  finally{try{client?.close();}catch{}}
}
main().catch(()=>{report({configured:Boolean(url&&authToken),applied:false,message:'Turso tutor-account migration failed; details withheld.'});process.exitCode=1;});
