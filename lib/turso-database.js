'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { createClient } = require('@tursodatabase/serverless/compat');
const CLIENT_POOL_SIZE = 8;

function pragmaValue(result, name) {
  const columnIndex = result.columns?.indexOf(name) ?? -1;
  const row = result.rows?.[0];
  return row?.[name] ?? row?.[columnIndex >= 0 ? columnIndex : 0];
}

class TursoDatabase {
  constructor(url, authToken) {
    if (!url || !authToken) throw new Error('PQ_DATABASE_DRIVER=turso requires TURSO_DATABASE_URL and TURSO_AUTH_TOKEN in the server environment.');
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error('TURSO_DATABASE_URL is not a valid URL.'); }
    if (!['libsql:', 'https:'].includes(parsed.protocol)) throw new Error('TURSO_DATABASE_URL must use libsql:// or https://.');
    this.clients = Array.from({length:CLIENT_POOL_SIZE}, () => createClient({ url: parsed.toString(), authToken }));
    this.clientBusy = Array(CLIENT_POOL_SIZE).fill(false);
    this.clientWaiters = [];
    this.requests = new AsyncLocalStorage();
  }

  async acquireClient() {
    const available = this.clientBusy.indexOf(false);
    if (available >= 0) {
      this.clientBusy[available] = true;
      return available;
    }
    return new Promise(resolve => this.clientWaiters.push(resolve));
  }

  releaseClient(index) {
    const next = this.clientWaiters.shift();
    if (next) next(index);
    else this.clientBusy[index] = false;
  }

  async withClient(work) {
    const index=await this.acquireClient();
    try { return await work(this.clients[index]); }
    finally { this.releaseClient(index); }
  }

  runWithRequestContext(work) {
    const state = { transaction: null, transactionClientIndex: null };
    return this.requests.run(state, async () => {
      try { return await work(); }
      finally {
        if (state.transaction) {
          try { await state.transaction.rollback(); } catch { /* Do not mask the request error. */ }
          state.transaction = null;
          if(state.transactionClientIndex!==null)this.releaseClient(state.transactionClientIndex);
          state.transactionClientIndex=null;
        }
      }
    });
  }

  prepare(sql) {
    return {
      get: (...args) => this.query('get', sql, args),
      all: (...args) => this.query('all', sql, args),
      run: (...args) => this.query('run', sql, args)
    };
  }

  async query(operation, sql, args) {
    const state = this.requests.getStore();
    const tx = state?.transaction;
    let result;
    if (tx) {
      result = await tx.execute({ sql, args });
    } else if (operation === 'get' || operation === 'all') {
      // Use a single prepared execution for reads. The serverless HTTP batch
      // endpoint can return 404 for parameterized statements on some Turso
      // endpoints, which made sign-in look like a bad password.
      result = await this.withClient(client => client.execute({ sql, args }));
    } else {
      result = await this.withClient(async client => {
        await this.enableForeignKeys(client);
        await client.execute('BEGIN CONCURRENT');
        const write = this.clientTransaction(client);
        try {
          const queryResult = await write.execute({ sql, args });
          await write.commit();
          return queryResult;
        } catch (error) {
          try { await write.rollback(); } catch { /* Preserve the query failure. */ }
          throw error;
        }
      });
    }

    if (operation === 'get') return result.rows[0] ? this.rowObject(result, result.rows[0]) : undefined;
    if (operation === 'all') return result.rows.map(row => this.rowObject(result, row));
    return {
      changes: Number(result.rowsAffected || 0),
      lastInsertRowid: result.lastInsertRowid == null ? null : Number(result.lastInsertRowid)
    };
  }

  rowObject(result, row) {
    return Object.fromEntries(result.columns.map((column, index) => [column, row[index]]));
  }

  async exec(sql) {
    const state = this.requests.getStore();
    const statement = String(sql).trim().replace(/;$/, '').trim();
    if (/^BEGIN(?:\s+IMMEDIATE|\s+EXCLUSIVE|\s+DEFERRED)?$/i.test(statement)) {
      if (!state) throw new Error('Turso transaction requires a request context.');
      if (state.transaction) throw new Error('Nested Turso transactions are not supported.');
      const index=await this.acquireClient();
      try {
        const client = this.clients[index];
        await this.enableForeignKeys(client);
        await client.execute('BEGIN CONCURRENT');
        state.transaction = this.clientTransaction(client);
        state.transactionClientIndex=index;
      } catch(error) {
        this.releaseClient(index);
        throw error;
      }
      return;
    }
    if (/^COMMIT$/i.test(statement)) {
      if (!state?.transaction) throw new Error('No Turso transaction is active.');
      const tx = state.transaction;
      state.transaction = null;
      try { await tx.commit(); }
      finally { this.releaseClient(state.transactionClientIndex); state.transactionClientIndex=null; }
      return;
    }
    if (/^ROLLBACK$/i.test(statement)) {
      if (state?.transaction) {
        const tx = state.transaction;
        state.transaction = null;
        try { await tx.rollback(); }
        finally { this.releaseClient(state.transactionClientIndex); state.transactionClientIndex=null; }
      }
      return;
    }
    return this.withClient(client=>client.execute(statement));
  }

  async enableForeignKeys(client) {
    await client.execute('PRAGMA foreign_keys=ON');
    const enabled = await client.execute('PRAGMA foreign_keys');
    if (Number(pragmaValue(enabled, 'foreign_keys')) !== 1) {
      throw Object.assign(new Error('Turso foreign-key enforcement could not be enabled.'), { code: 'TURSO_FOREIGN_KEYS' });
    }
  }

  clientTransaction(client) {
    return {
      execute: (statement, args) => client.execute(statement, args),
      commit: () => client.execute('COMMIT'),
      rollback: () => client.execute('ROLLBACK')
    };
  }

  close() { for(const client of this.clients)client.close(); }
}

module.exports = { TursoDatabase };
