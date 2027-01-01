// Last resort, for when nobody is left who can approve a reset: node scripts/resetMfa.js email@example.com
// Anyone who can run this already controls the database. It is recorded in the audit trail.
import 'dotenv/config';
import db from '../src/config/db.js';
import { audit } from '../src/services/audit.service.js';
import { endSessions } from '../src/services/user.service.js';

try {
  const user = await db('users').where({ email: process.argv[2] ?? '' }).first('id');
  if (!user) throw new Error('No account has that email address');
  await db.transaction(async (trx) => {
    await trx('user_mfa').where({ user_id: user.id }).del();
    await endSessions(trx, user.id);
    await audit(trx, null, 'mfa.reset', 'user', user.id, { after: { by: 'server command' } });
  });
  console.log('Two-step sign-in removed. They must set it up again when they next sign in.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await db.destroy();
}
