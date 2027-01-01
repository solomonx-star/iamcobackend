// Writes docs/DATA_DICTIONARY.md from the migrated database and db/dictionary.js. Run it after every new migration:
//   DATABASE_URL=... npm run docs:dictionary
import 'dotenv/config';
import { writeFileSync } from 'fs';
import { AREAS, CLOSED_COLUMNS } from '../db/dictionary.js';
import db from '../src/config/db.js';

const { rows: columns } = await db.raw(`
SELECT c.relname AS table, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS required, pg_get_expr(d.adbin, d.adrelid) AS fallback, a.attidentity <> '' AS counted
FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped AND c.relname NOT LIKE 'knex%' ORDER BY c.relname, a.attnum`);
const { rows: rules } = await db.raw(`
SELECT c.relname AS table, k.contype AS kind, pg_get_constraintdef(k.oid) AS rule, f.relname AS target,
  (SELECT array_agg(a.attname::text ORDER BY x.n) FROM unnest(k.conkey) WITH ORDINALITY x(num, n) JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = x.num) AS columns
FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid LEFT JOIN pg_class f ON f.oid = k.confrelid
WHERE c.relnamespace = 'public'::regnamespace AND k.contype IN ('p','u','f','c','x') ORDER BY c.relname, k.contype, rule`);
const { rows: unique } = await db.raw(`
SELECT t.relname AS table, regexp_replace(pg_get_indexdef(i.indexrelid), '^.* USING \\w+ ', '') AS rule FROM pg_index i JOIN pg_class t ON t.oid = i.indrelid
WHERE t.relnamespace = 'public'::regnamespace AND i.indisunique AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid) ORDER BY 1, 2`);
await db.destroy();

const described = AREAS.flatMap((a) => Object.keys(a.tables));
const existing = [...new Set(columns.map((c) => c.table))];
const problems = [
  ...existing.filter((t) => !described.includes(t)).map((t) => `${t} is not described in db/dictionary.js`),
  ...described.filter((t) => !existing.includes(t)).map((t) => `${t} is described but does not exist`),
  ...described.filter((t, i) => described.indexOf(t) !== i).map((t) => `${t} is described twice`),
  ...Object.entries(CLOSED_COLUMNS).flatMap(([t, list]) => list.filter((n) => !columns.some((c) => c.table === t && c.name === n)).map((n) => `${t}.${n} does not exist`)),
];
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}

const cell = (s) => String(s).replace(/\s+/g, ' ').replaceAll('|', '\\|');
const TYPES = { 'timestamp with time zone': 'timestamp', 'character varying': 'text', citext: 'text (any case)' };
const tidy = (rule) => rule.replace(/^CHECK \((.*)\)$/s, '$1').replace(/::(text|numeric|citext|date|character varying)(\[\])?/g, '')
  .replace(/^\((\w+) = ANY \(ARRAY\[(.*)\]\)\)$/s, '$1 is one of $2').replace(/^\((.*)\)$/s, (all, inner) => (/^[^()]*$/.test(inner) ? inner : all));
const checksOn = (table, one) => rules.filter((r) => r.table === table && ['c', 'x'].includes(r.kind) && (r.columns?.length === 1) === one);

const section = (table, { about, access, record }) => {
  const mine = rules.filter((r) => r.table === table);
  const key = mine.find((r) => r.kind === 'p')?.columns ?? [];
  const lines = columns.filter((c) => c.table === table).map((c) => {
    const link = mine.find((r) => r.kind === 'f' && r.columns.length === 1 && r.columns[0] === c.name);
    const notes = [
      key.includes(c.name) && 'Identifier', mine.some((r) => r.kind === 'u' && r.columns.length === 1 && r.columns[0] === c.name) && 'Unique', link && `Links to \`${link.target}\``,
      c.counted && 'Numbered by the database', c.fallback && !key.includes(c.name) && `Default \`${cell(tidy(c.fallback))}\``,
      ...checksOn(table, true).filter((r) => r.columns[0] === c.name).map((r) => `Rule \`${cell(tidy(r.rule))}\``),
      CLOSED_COLUMNS[table]?.includes(c.name) && '**Confidential**',
    ].filter(Boolean);
    return `| \`${c.name}\` | ${TYPES[c.type] ?? c.type} | ${c.required ? 'Yes' : ''} | ${notes.join('. ')} |`;
  });
  const wide = [
    ...mine.filter((r) => r.kind === 'u' && r.columns.length > 1).map((r) => `Unique together: ${r.columns.map((n) => `\`${n}\``).join(', ')}`),
    ...unique.filter((u) => u.table === table).map((u) => `Unique: \`${cell(tidy(u.rule))}\``),
    ...mine.filter((r) => r.kind === 'f' && r.columns.length > 1).map((r) => `\`${cell(r.rule)}\``),
    ...checksOn(table, false).map((r) => `\`${cell(tidy(r.rule))}\``),
  ];
  return `### ${table}\n\n${about}. Access: **${access}**. Retention: ${record}.\n\n| Column | Type | Required | Notes |\n| --- | --- | --- | --- |\n${lines.join('\n')}${wide.length ? `\n\nRules across columns:\n\n${wide.map((w) => `- ${w}`).join('\n')}` : ''}`;
};
const records = [...new Set(AREAS.flatMap((a) => Object.values(a.tables).map((t) => t.record)))].sort();
writeFileSync(new URL('../docs/DATA_DICTIONARY.md', import.meta.url), `# Data dictionary

This file is written by \`npm run docs:dictionary\` from the database and \`db/dictionary.js\`. Do not edit it by hand. It covers ${existing.length} tables. [DATA_MODEL.md](DATA_MODEL.md) has the diagrams.

## How to read it

| Access class | Who may see it |
| --- | --- |
| public | Anyone, for example on the website |
| internal | Staff with a matching permission. It says little or nothing about a person |
| personal | The person it is about, and staff whose permission and campus, department, programme or cohort cover them |
| confidential | Staff with a named permission only |

- The class is the widest circle that may see a table. A single record can be closed further, for example an unpublished result. The permission for each request is in the API guides.
- Columns marked **Confidential** are more closed than the rest of their table.
- Names are as in the database. The API uses the same names in camelCase.
- \`Required\` means the database refuses a row without it. Further checks on what people send are made by the API and listed in its guides.

## Retention

No period is built in, because the College has to decide them. Management records each one with \`POST /quality/retention-rules\`, a second person approves it, and disposals are logged. Only enquiries and website statistics are removed automatically, once their settings are filled in. The record types used below are suggestions for \`recordType\`:

${records.map((r) => `- ${r}`).join('\n')}

${AREAS.map((a) => `## ${a.name}\n\n${Object.entries(a.tables).map(([t, v]) => section(t, v)).join('\n\n')}`).join('\n\n')}
`);
console.log(`${existing.length} tables described`);
