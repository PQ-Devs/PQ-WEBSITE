'use strict';

// Add the profile-picture storage reference without reading or printing user records.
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
    const applied=await client.execute('SELECT 1 AS applied FROM app_migrations WHERE version=8 LIMIT 1');
    let addedColumn=false;
    if(!columns.has('profile_picture_storage')){await client.execute('ALTER TABLE users ADD COLUMN profile_picture_storage TEXT');addedColumn=true;}
    if(!applied.rows.length)await client.execute({sql:'INSERT OR IGNORE INTO app_migrations(version,applied_at) VALUES(8,?)',args:[new Date().toISOString()]});
    report({configured:true,applied:true,alreadyApplied:applied.rows.length>0,addedColumn});
  }catch(error){const code=/^[A-Z0-9_]{1,32}$/.test(String(error?.safeCode||''))?String(error.safeCode):undefined;report({configured:true,applied:false,...(code?{errorCode:code}:{}),message:'Turso learner-profile migration failed; details withheld.'});process.exitCode=1;}
  finally{try{client?.close();}catch{}}
}
main().catch(()=>{report({configured:Boolean(url&&authToken),applied:false,message:'Turso learner-profile migration failed; details withheld.'});process.exitCode=1;});
