'use strict';

// Adds the learner-facing external discovery directory to an existing Turso
// schema. Idempotent; does not read or change the app's selected database.
const { createClient } = require('@tursodatabase/serverless/compat');
const url=String(process.env.TURSO_DATABASE_URL||'').trim();
const authToken=String(process.env.TURSO_AUTH_TOKEN||'').trim();
const report=value=>process.stdout.write(`${JSON.stringify(value,null,2)}\n`);

async function main(){
  if(!url||!authToken){report({configured:false,applied:false,message:'TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must both be configured.'});process.exitCode=1;return;}
  let client;
  try{
    client=createClient({url,authToken});
    const tables=await client.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='app_migrations'");
    if(!tables.rows.length)throw Object.assign(new Error(),{safeCode:'BASE_SCHEMA_MISSING'});
    const before=await client.execute('SELECT 1 AS applied FROM app_migrations WHERE version=6 LIMIT 1');
    await client.execute(`CREATE TABLE IF NOT EXISTS opportunity_directory_links (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL,
      url TEXT NOT NULL UNIQUE, enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    const seed=[
      [1,'iYouth SA opportunity feeds','Browse its bursary, internship and learnership feeds.','https://iyouth.co.za/rss-feeds'],
      [2,'SA Bursaries','Its contact page invites funders to submit listings; automated reuse permission is not confirmed.','https://www.zabursaries.co.za/bursary-news/'],
      [3,'All Bursaries · still open','Use as a lead, then verify details with the funder; do not copy its descriptions.','https://allbursaries.co.za/bursaries-still-open']
    ];
    for(const [id,name,description,link] of seed)await client.execute({sql:'INSERT OR IGNORE INTO opportunity_directory_links(id,name,description,url,enabled,created_at,updated_at) VALUES(?,?,?, ?,1,?,?)',args:[id,name,description,link,new Date().toISOString(),new Date().toISOString()]});
    if(!before.rows.length)await client.execute({sql:'INSERT OR IGNORE INTO app_migrations(version,applied_at) VALUES(6,?)',args:[new Date().toISOString()]});
    const count=await client.execute('SELECT COUNT(*) AS count FROM opportunity_directory_links');
    report({configured:true,applied:true,alreadyApplied:before.rows.length>0,directoryLinkCount:Number(count.rows[0]?.count||0)});
  }catch(error){const errorCode=/^[A-Z0-9_]{1,32}$/.test(String(error?.safeCode||''))?String(error.safeCode):undefined;report({configured:true,applied:false,...(errorCode?{errorCode}:{}),message:'Turso opportunity directory migration failed; details withheld.'});process.exitCode=1;}
  finally{try{client?.close();}catch{}}
}
main().catch(()=>{report({configured:Boolean(url&&authToken),applied:false,message:'Turso opportunity directory migration failed; details withheld.'});process.exitCode=1;});
