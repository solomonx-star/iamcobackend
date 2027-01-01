// Pass the same transaction as the change, so neither is saved without the other.
export const audit = (trx, actor, action, entityType, entityId, { before = null, after = null } = {}) =>
  trx('audit_events').insert({
    actor_id: actor?.id ?? null,
    action,
    entity_type: entityType,
    entity_id: entityId,
    before: before && JSON.stringify(before),
    after: after && JSON.stringify(after),
    ip: actor?.ip,
    user_agent: actor?.userAgent,
  });
