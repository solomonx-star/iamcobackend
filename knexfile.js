import 'dotenv/config';
import { fileURLToPath } from 'url';

const directory = fileURLToPath(new URL('./db/migrations', import.meta.url));

const connection =
  process.env.NODE_ENV === 'test' ? process.env.TEST_DATABASE_URL : process.env.DATABASE_URL;

export default {
  client: 'pg',
  connection,
  pool: { min: 0, max: Number(process.env.DB_POOL_MAX || 10) },
  migrations: { directory, loadExtensions: ['.js'] },
};
