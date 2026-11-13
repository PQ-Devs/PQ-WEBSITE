'use strict';

// Create a verified, online SQLite backup without changing the source database.
// Usage: node scripts/backup-sqlite.js <source.sqlite> <new-backup.sqlite>
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync, backup } = require('node:sqlite');

async function main() {
  const [sourceArg, destinationArg] = process.argv.slice(2);
  if (!sourceArg || !destinationArg || process.argv.length !== 4) {
    throw new Error('Usage: node scripts/backup-sqlite.js <source.sqlite> <new-backup.sqlite>');
  }
  const source = path.resolve(sourceArg);
  const destination = path.resolve(destinationArg);
  if (source === destination) throw new Error('Source and backup paths must be different.');
  if (!fs.existsSync(source)) throw new Error(`SQLite source does not exist: ${source}`);
  if (fs.existsSync(destination)) throw new Error('Backup destination already exists; choose a new filename.');
  fs.mkdirSync(path.dirname(destination), { recursive: true });

  const sourceDb = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(sourceDb, destination);
  } finally {
    sourceDb.close();
  }

  const backupDb = new DatabaseSync(destination, { readOnly: true });
  let integrity;
  let foreignKeyViolations;
  let tableCounts;
  try {
    integrity = backupDb.prepare('PRAGMA integrity_check').all().map(row => Object.values(row)[0]);
    foreignKeyViolations = backupDb.prepare('PRAGMA foreign_key_check').all().length;
    tableCounts = {};
    const tables = backupDb.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    for (const { name } of tables) {
      // Table names come from this SQLite schema, not from user input.
      tableCounts[name] = backupDb.prepare(`SELECT COUNT(*) AS count FROM "${name.replaceAll('"', '""')}"`).get().count;
    }
  } finally {
    backupDb.close();
  }
  if (integrity.length !== 1 || integrity[0] !== 'ok') throw new Error(`Backup integrity check failed: ${integrity.join(', ')}`);
  if (foreignKeyViolations !== 0) throw new Error(`Backup has ${foreignKeyViolations} foreign-key violations.`);

  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(destination)).digest('hex');
  console.log(JSON.stringify({
    source,
    backup: destination,
    bytes: fs.statSync(destination).size,
    integrity: 'ok',
    foreignKeyViolations,
    sha256,
    tableCounts
  }, null, 2));
}

main().catch(error => {
  console.error(`SQLite backup failed: ${error.message}`);
  process.exitCode = 1;
});
