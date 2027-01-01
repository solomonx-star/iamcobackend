const camel = (s) => s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());

// snake_case row -> camelCase object. `_id` is kept because the front end reads it.
export const out = (row) => {
  if (!row) return row;
  const o = {};
  for (const [k, v] of Object.entries(row)) o[camel(k)] = v;
  if (row.id !== undefined) o._id = row.id;
  return o;
};
export const outAll = (rows) => rows.map(out);

// Picks camelCase body keys into a snake_case row, ignoring keys that were not sent.
export const pick = (body, keys) => {
  const row = {};
  for (const k of keys) {
    if (body?.[k] !== undefined) row[k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)] = body[k] === '' ? null : body[k];
  }
  return row;
};

export const paginate = async (query, { page = 1, limit = 25 }, orderBy) => {
  const p = Math.max(1, Number(page) || 1);
  const l = Math.min(100, Math.max(1, Number(limit) || 25));
  const { total } = await query.clone().clearSelect().clearOrder().count({ total: '*' }).first();
  const data = await query.orderBy(orderBy).limit(l).offset((p - 1) * l);
  const totalPages = Math.max(1, Math.ceil(total / l));
  return { data, total, page: p, limit: l, totalPages, pagination: { page: p, limit: l, total, pages: totalPages } };
};

export const like = (s) => `%${String(s).replace(/[\\%_]/g, '\\$&')}%`;

// Leading =,+,-,@ would run as a formula when the file is opened in a spreadsheet.
export const toCsv = (rows, columns) => {
  const cell = (v) => {
    let s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.join(','), ...rows.map((r) => columns.map((c) => cell(r[c])).join(','))].join('\r\n');
};
