// Used by migrations to add permissions and give them to roles.
export const grant = async (knex, permissions, grants) => {
  await knex('permissions').insert(Object.entries(permissions).map(([code, description]) => ({ code, description })));
  await knex('role_permissions').insert(Object.entries(grants).flatMap(([role_code, codes]) => codes.map((permission_code) => ({ role_code, permission_code }))));
};
export const ungrant = async (knex, permissions) => {
  await knex('role_permissions').whereIn('permission_code', Object.keys(permissions)).del();
  await knex('permissions').whereIn('code', Object.keys(permissions)).del();
};
