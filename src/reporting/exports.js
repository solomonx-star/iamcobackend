// The same report as CSV, Excel or PDF. Excel files are made with write-excel-file (MIT).
import writeExcelFile from 'write-excel-file/node';
import { render } from '../finance/pdf.js';
import { toCsv } from '../utils/rows.js';

const day = (v) => (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10);
const plain = (c, v) => (v === null || v === undefined ? '' : c.type === 'date' ? day(v) : c.type === 'boolean' ? (v ? 'Yes' : 'No') : v);
const shown = (c, v) => (typeof v === 'number' ? v.toLocaleString('en-US', c.type === 'money' ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumFractionDigits: 2 }) : plain(c, v));

// Typed cells: a text cell is never read as a formula.
const cellOf = (c, v) => {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return { value: v, type: Number, format: c.type === 'money' ? '#,##0.00' : Number.isInteger(v) ? '0' : '0.00' };
  return { value: String(plain(c, v)).slice(0, 32_000), type: String };
};
export const toXlsx = (columns, rows) => writeExcelFile([columns.map((c) => ({ value: c.label, type: String, fontWeight: 'bold' })), ...rows.map((r) => columns.map((c) => cellOf(c, r[c.key])))], {
  columns: columns.map((c) => ({ width: Math.min(50, Math.max(c.label.length + 2, c.type === 'text' ? 22 : 12)) })), stickyRowsCount: 1,
}).toBuffer();
const MIME = { csv: 'text/csv; charset=utf-8', pdf: 'application/pdf', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };

// report: { title, details, columns, rows, notes }
export const exportAs = async (format, { title, details = [], columns, rows, notes = [] }) => {
  let buffer;
  if (format === 'csv') {
    const labels = columns.map((c, i) => (columns.findIndex((x) => x.label === c.label) === i ? c.label : `${c.label} (${columns[i - 1].label})`));
    buffer = Buffer.from(`\uFEFF${toCsv(rows.map((r) => Object.fromEntries(columns.map((c, i) => [labels[i], plain(c, r[c.key])]))), labels)}`);
  } else if (format === 'xlsx') buffer = await toXlsx(columns, rows);
  else buffer = await render({ title, details, notes, landscape: columns.length > 6, sections: [rows.length ? { columns: columns.map((c) => ({ label: c.label, width: c.width ?? (c.type === 'text' ? 3 : 2), right: ['number', 'money'].includes(c.type), value: (r) => shown(c, r[c.key]) })), rows } : { text: 'Nothing to show.' }] });
  return { type: MIME[format], buffer };
};

const UNITS = { percent: '%', money: 'SLE', days: 'days', hours: 'hours', rating: 'out of 5', count: '' };
export const kpiTable = (kpis) => ({
  columns: [{ label: 'Figure', key: 'name', width: 4, type: 'text' }, { label: 'Value', key: 'value', width: 2, type: 'number' }, { label: 'Unit', key: 'unit', width: 1, type: 'text' }, { label: 'How it is worked out', key: 'formula', width: 8, type: 'text' }, { label: 'Note', key: 'note', width: 3, type: 'text' }],
  rows: kpis.map((k) => ({ name: k.name, value: k.value, unit: UNITS[k.unit], formula: k.formula, note: k.message ?? (k.time === 'now' ? 'Position now' : '') })),
});
export const groupTable = (k) => ({
  columns: [{ label: 'Group', key: 'label', width: 4, type: 'text' }, { label: k.name, key: 'value', width: 2, type: 'number' }, { label: 'Note', key: 'message', width: 3, type: 'text' }], rows: k.groups ?? [],
});
