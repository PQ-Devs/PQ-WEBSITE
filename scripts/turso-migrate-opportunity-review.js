'use strict';

// Add the explicit staff-review timestamp without reading or printing records.
const { createClient } = require('@tursodatabase/serverless/compat');
const url=String(process.env.TURSO_DATABASE_URL||'').trim();
const authToken=String(process.env.TURSO_AUTH_TOKEN||'').trim();
const report=value=>process.stdout.write(`${JSON.stringify(value,null,2)}\n`);

async function main(){
  if(!url||!authToken){report({configured:false,applied:false,message:'TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must both be configured.'});process.exitCode=1;return;}
  let client;
  try{
    client=createClient({url,authToken});
    const info=await client.execute('PRAGMA table_info("opportunities")'),columns=new Set(info.rows.map(row=>String(row.name??row[1])));
    if(!columns.size)throw Object.assign(new Error(),{safeCode:'OPPORTUNITIES_TABLE_MISSING'});
    const applied=await client.execute('SELECT 1 AS applied FROM app_migrations WHERE version=7 LIMIT 1');
    let addedColumn=false;
    if(!columns.has('reviewed_at')){await client.execute('ALTER TABLE opportunities ADD COLUMN reviewed_at TEXT');addedColumn=true;}
    await client.execute("UPDATE opportunities SET reviewed_at=COALESCE(updated_at,created_at,datetime('now')) WHERE status='published' AND origin='manual' AND is_sample=0 AND reviewed_at IS NULL");
    if(!applied.rows.length)await client.execute({sql:'INSERT OR IGNORE INTO app_migrations(version,applied_at) VALUES(7,?)',args:[new Date().toISOString()]});
    const count=await client.execute("SELECT COUNT(*) AS count FROM opportunities WHERE status='published' AND reviewed_at IS NOT NULL");
    report({configured:true,applied:true,alreadyApplied:applied.rows.length>0,addedColumn,reviewedPublishedCount:Number(count.rows[0]?.count||0)});
  }catch(error){const code=/^[A-Z0-9_]{1,32}$/.test(String(error?.safeCode||''))?String(error.safeCode):undefined;report({configured:true,applied:false,...(code?{errorCode:code}:{}),message:'Turso opportunity-review migration failed; details withheld.'});process.exitCode=1;}
  finally{try{client?.close();}catch{}}
}
main().catch(()=>{report({configured:Boolean(url&&authToken),applied:false,message:'Turso opportunity-review migration failed; details withheld.'});process.exitCode=1;});
