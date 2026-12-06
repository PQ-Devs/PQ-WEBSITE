'use strict';

// Idempotently applies resource-folder schema v12 to an existing Turso DB.
// Existing resources are retained and assigned to folders based on their topic.
const { createClient } = require('@tursodatabase/serverless/compat');
const url=String(process.env.TURSO_DATABASE_URL||'').trim();
const authToken=String(process.env.TURSO_AUTH_TOKEN||'').trim();
const report=value=>process.stdout.write(`${JSON.stringify(value,null,2)}\n`);

async function main(){
  if(!url||!authToken){report({configured:false,applied:false,message:'TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must be configured.'});process.exitCode=1;return;}
  let client;
  try{
    client=createClient({url,authToken});
    const resources=await client.execute('PRAGMA table_info("resources")');
    const columns=new Set(resources.rows.map(row=>String(row.name??row[1])));
    if(!columns.size)throw Object.assign(new Error(),{safeCode:'RESOURCES_TABLE_MISSING'});
    const migrations=await client.execute('SELECT 1 AS applied FROM app_migrations WHERE version=12 LIMIT 1');
    await client.execute(`CREATE TABLE IF NOT EXISTS resource_folders (
      id INTEGER PRIMARY KEY, grade INTEGER NOT NULL CHECK(grade BETWEEN 8 AND 12),
      subject TEXT NOT NULL CHECK(subject IN ('Mathematics','Physical Sciences')),
      name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 80),
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(grade,subject,name)
    )`);
    const addedColumn=!columns.has('folder_id');
    if(addedColumn)await client.execute('ALTER TABLE resources ADD COLUMN folder_id INTEGER');
    await client.execute('CREATE INDEX IF NOT EXISTS resource_folders_grade_subject ON resource_folders(grade,subject)');
    await client.execute('CREATE INDEX IF NOT EXISTS resources_folder_id ON resources(folder_id)');
    const legacy=await client.execute(`SELECT DISTINCT grade,subject,COALESCE(NULLIF(trim(topic),''),'General') AS name FROM resources
      WHERE grade BETWEEN 8 AND 12 AND ((grade BETWEEN 8 AND 9 AND subject='Mathematics')
      OR (grade BETWEEN 10 AND 12 AND subject IN ('Mathematics','Physical Sciences')))`);
    let createdFolders=0;
    for(const row of legacy.rows){
      const name=String(row.name||'General').slice(0,80),grade=Number(row.grade),subject=String(row.subject);
      const exists=await client.execute({sql:'SELECT id FROM resource_folders WHERE grade=? AND subject=? AND lower(name)=lower(?) LIMIT 1',args:[grade,subject,name]});
      if(!exists.rows.length){await client.execute({sql:'INSERT INTO resource_folders(grade,subject,name,created_at,updated_at) VALUES(?,?,?,?,?)',args:[grade,subject,name,new Date().toISOString(),new Date().toISOString()]});createdFolders++;}
    }
    const backfill=await client.execute(`UPDATE resources SET folder_id=(SELECT f.id FROM resource_folders f WHERE f.grade=resources.grade
      AND f.subject=resources.subject AND lower(f.name)=lower(COALESCE(NULLIF(trim(resources.topic),''),'General')) LIMIT 1)
      WHERE folder_id IS NULL`);
    await client.execute({sql:'INSERT OR IGNORE INTO app_migrations(version,applied_at) VALUES(12,?)',args:[new Date().toISOString()]});
    report({configured:true,applied:true,alreadyApplied:migrations.rows.length>0,addedFolderIdColumn:addedColumn,createdFolders,assignedExistingResources:Number(backfill.rowsAffected||0)});
  }catch(error){const code=/^[A-Z0-9_]{1,32}$/.test(String(error?.safeCode||''))?String(error.safeCode):undefined;report({configured:true,applied:false,...(code?{errorCode:code}:{}),message:'Turso resource-folder migration failed; details withheld.'});process.exitCode=1;}
  finally{try{client?.close();}catch{}}
}
main().catch(()=>{report({configured:Boolean(url&&authToken),applied:false,message:'Turso resource-folder migration failed; details withheld.'});process.exitCode=1;});
