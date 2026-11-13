'use strict';

// Print schema, row counts, and foreign-key shape only. Never prints table rows.
// Usage: node scripts/sqlite-inventory.js <database.sqlite>
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const filename = process.argv[2];
if (!filename || process.argv.length !== 3) {
  console.error('Usage: node scripts/sqlite-inventory.js <database.sqlite>');
  process.exit(2);
}

const db = new DatabaseSync(path.resolve(filename), { readOnly: true });
try {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const inventory = tables.map(({ name }) => ({
    table: name,
    rows: db.prepare(`SELECT COUNT(*) AS count FROM "${name.replaceAll('"', '""')}"`).get().count,
    columns: db.prepare(`PRAGMA table_info("${name.replaceAll('"', '""')}")`).all().map(column => ({ name: column.name, type: column.type, notNull: Boolean(column.notnull), primaryKey: Boolean(column.pk) })),
    foreignKeys: db.prepare(`PRAGMA foreign_key_list("${name.replaceAll('"', '""')}")`).all().map(fk => ({ column: fk.from, references: `${fk.table}.${fk.to}`, onDelete: fk.on_delete }))
  }));
  console.log(JSON.stringify(inventory, null, 2));
} finally {
  db.close();
}
