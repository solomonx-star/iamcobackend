import knexFactory from 'knex';
import pg from 'pg';
import config from '../../knexfile.js';

// Keep DATE columns as 'YYYY-MM-DD' (no time zone shifts) and counts as numbers.
pg.types.setTypeParser(1082, (v) => v);
pg.types.setTypeParser(20, Number);

// Reuse the pool between invocations on serverless hosts.
const db = global.__db ?? (global.__db = knexFactory(config));

export default db;
