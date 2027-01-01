import db from '../config/db.js';

export const getSetting = async (key, conn = db) => (await conn('settings').where({ key }).first())?.value;

// The row lock makes numbers unique and in order even when two requests arrive together.
export const nextNumber = async (trx, key, year) => {
  const format = await getSetting(`${key}.format`, trx);
  const { rows } = await trx.raw(
    `INSERT INTO number_sequences (key, year, last_value) VALUES (?, ?, 1)
     ON CONFLICT (key, year) DO UPDATE SET last_value = number_sequences.last_value + 1 RETURNING last_value`,
    [key, year],
  );
  return format
    .replaceAll('{YYYY}', String(year))
    .replace(/\{SEQ:(\d+)\}/g, (_, n) => String(rows[0].last_value).padStart(Number(n), '0'));
};
