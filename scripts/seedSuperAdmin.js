// Usage: npm run seed:superadmin -- "First Last" email@example.com
// The password comes from ADMIN_PASSWORD. Create two System Owners: each role grant needs a second person to approve it.
import 'dotenv/config';
import db from '../src/config/db.js';
import { audit } from '../src/services/audit.service.js';
import { createUser } from '../src/services/user.service.js';

const [name, email] = process.argv.slice(2);
const password = process.env.ADMIN_PASSWORD;

try {
  const [firstName, ...rest] = (name ?? '').trim().split(/\s+/);
  if (!firstName || !rest.length || !email) throw new Error('Give a full name and an email address');
  if (!password || password.length < 12) throw new Error('Set ADMIN_PASSWORD to at least 12 characters');
  await db.transaction(async (trx) => {
    const { n } = await trx('user_roles').where({ role_code: 'super_admin' }).whereNull('revoked_at').count({ n: '*' }).first();
    if (n >= 2) throw new Error('Two System Owners already exist. Add others through the role approval process');
    const user = await createUser(trx, { firstName, lastName: rest.join(' '), email: email.toLowerCase(), password, portalRole: 'super_admin' });
    await trx('users').where({ id: user.id }).update({ email_verified_at: trx.fn.now() });
    await trx('user_roles').insert({ user_id: user.id, role_code: 'super_admin' });
    await audit(trx, null, 'user.seeded', 'user', user.id, { after: { role: 'super_admin' } });
  });
  console.log(`System Owner ${email} created`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await db.destroy();
}
