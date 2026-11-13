'use strict';

// Migration-only PostgreSQL connection. The website server does not import this
// module, so SQLite remains the active application database.
const { Pool } = require('pg');

function createPostgresPool(applicationName = 'pq-tutor-migration') {
  const configuredUrl = process.env.DATABASE_URL;
  if (!configuredUrl) throw new Error('DATABASE_URL is not set in this process environment.');

  let url;
  try {
    url = new URL(configuredUrl);
  } catch {
    throw new Error('DATABASE_URL is not a valid PostgreSQL connection URL.');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error('DATABASE_URL must use postgres:// or postgresql://.');
  }

  // SSL is enforced and certificate validation remains enabled. Remove URL SSL
  // parameters because node-postgres documents that they override the ssl object.
  for (const name of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'sslpassword']) {
    url.searchParams.delete(name);
  }

  return new Pool({
    connectionString: url.toString(),
    ssl: { rejectUnauthorized: true },
    max: 1,
    connectionTimeoutMillis: 10000,
    application_name: applicationName
  });
}

module.exports = { createPostgresPool };
