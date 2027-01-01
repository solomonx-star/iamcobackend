// Branded PDFs with PDFKit (MIT). Uses the College's name, address, logo and active theme colour.
import { createRequire } from 'module';
import PDFDocument from 'pdfkit';
import db from '../config/db.js';
import { sle } from './common.js';

// An embedded font, because the built-in PDF fonts cannot print Krio, Mende or Temne letters such as ɛ, ɔ and ŋ.
const require = createRequire(import.meta.url);
const REGULAR = require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf');
const BOLD = require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf');

const GREY = '#555555';
const logoOf = async (institution) => {
  const id = institution.logo?.match(/\/api\/v1\/files\/([0-9a-f-]{36})\//)?.[1];
  return id ? (await db('files').where({ id }).first('content'))?.content : null;
};
const day = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d ?? '').slice(0, 10)).split('-').reverse().join('/');

// columns: [{ label, key or value(row), width (share of the page), right }]
const table = (doc, columns, rows) => {
  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;
  const all = columns.reduce((t, c) => t + c.width, 0);
  let x = left;
  const cols = columns.map((c) => { const w = (c.width / all) * width; const o = { ...c, x, w }; x += w; return o; });
  const line = (values, font) => {
    doc.font(font).fontSize(9);
    const texts = values.map((v) => String(v ?? ''));
    const h = Math.max(...texts.map((t, i) => doc.heightOfString(t || ' ', { width: cols[i].w - 8 }))) + 8;
    if (doc.y + h > doc.page.height - doc.page.margins.bottom - 20) doc.addPage();
    const { y } = doc;
    texts.forEach((t, i) => doc.fillColor('black').text(t, cols[i].x + 4, y + 4, { width: cols[i].w - 8, align: cols[i].right ? 'right' : 'left' }));
    doc.moveTo(left, y + h).lineTo(left + width, y + h).strokeColor('#dddddd').stroke();
    doc.x = left;
    doc.y = y + h;
  };
  line(cols.map((c) => c.label), BOLD);
  for (const r of rows) line(cols.map((c) => (c.value ? c.value(r) : r[c.key])), r.bold ? BOLD : REGULAR);
};

export const render = async ({ title, details = [], sections = [], notes = [], banner, landscape }) => {
  const institution = await db('institution').first();
  const logo = await logoOf(institution);
  const colour = (await db('themes').where({ is_active: true }).first('primary'))?.primary ?? '#1f3a5f';
  const doc = new PDFDocument({ size: 'A4', margin: 48, layout: landscape ? 'landscape' : 'portrait', bufferPages: true, info: { Title: title, Author: institution.name } });
  const chunks = [];
  const done = new Promise((resolve, reject) => { doc.on('data', (c) => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });
  const textX = logo ? 112 : 48;
  if (logo) doc.image(logo, 48, 44, { fit: [54, 54] });
  doc.fillColor(colour).font(BOLD).fontSize(15).text(institution.name, textX, 46);
  doc.fillColor(GREY).font(REGULAR).fontSize(8.5).text([institution.address, [institution.phone_number, institution.email, institution.website].filter(Boolean).join('  |  ')].filter(Boolean).join('\n'));
  doc.x = 48;
  doc.y = Math.max(doc.y, 104) + 8;
  doc.moveTo(48, doc.y).lineTo(doc.page.width - 48, doc.y).strokeColor(colour).lineWidth(1.5).stroke().lineWidth(0.5);
  doc.moveDown(0.8);
  if (banner) doc.fillColor('#b00020').font(BOLD).fontSize(11).text(banner).moveDown(0.4);
  doc.fillColor('black').font(BOLD).fontSize(14).text(title).moveDown(0.4);
  for (const [k, v] of details) if (v !== null && v !== undefined && v !== '') doc.fontSize(10).font(BOLD).text(`${k}: `, { continued: true }).font(REGULAR).text(String(v));
  for (const s of sections) {
    doc.moveDown(0.8);
    if (s.heading) doc.fillColor('black').font(BOLD).fontSize(11).text(s.heading).moveDown(0.2);
    if (s.text) doc.fillColor('black').font(REGULAR).fontSize(10).text(s.text);
    if (s.columns) table(doc, s.columns, s.rows);
  }
  for (const n of notes) doc.moveDown(0.8).fillColor(GREY).font(REGULAR).fontSize(9).text(n);
  const pages = doc.bufferedPageRange().count;
  for (let i = 0; i < pages; i += 1) {
    doc.switchToPage(i);
    doc.page.margins.bottom = 0; // otherwise writing in the footer would start another page
    doc.fillColor(GREY).font(REGULAR).fontSize(8).text(`Generated ${day(new Date())}  |  Page ${i + 1} of ${pages}`, 48, doc.page.height - 32, { width: doc.page.width - 96, align: 'center' });
  }
  doc.end();
  return done;
};

const amountCol = (label, key, width = 2) => ({ label, value: (r) => (typeof r[key] === 'number' ? r[key].toLocaleString('en-US', { minimumFractionDigits: 2 }) : ''), width, right: true });

export const invoicePdf = async (i) => render({
  title: `Invoice ${i.invoice_number}`,
  details: [['Student', `${i.student_name} (${i.student_number})`], ['Programme', i.programme_name], ['Campus', i.campus_name], ['Term', i.term_name], ['Date', day(i.created_at)], ['Note', i.note]],
  sections: [
    { columns: [{ label: 'Fee', key: 'label', width: 6 }, amountCol('Amount (SLE)', 'amount')], rows: [...i.lines, { label: 'Total', amount: i.total_amount, bold: true },
      ...(i.credited ? [{ label: 'Less discounts, scholarships and credits', amount: -i.credited }] : []), ...(i.paid ? [{ label: 'Less payments', amount: -i.paid }] : []), { label: 'Balance to pay', amount: i.balance, bold: true }] },
    { heading: 'Due dates', columns: [{ label: 'Instalment', value: (r) => r.label ?? `Instalment ${r.seq}`, width: 4 }, { label: 'Due', value: (r) => day(r.due_on), width: 2 }, amountCol('Amount (SLE)', 'amount'), amountCol('Left to pay', 'outstanding')], rows: i.instalments },
    ...(await bankSection()),
  ],
  notes: ['Quote the invoice number when you pay. A receipt is issued only after the payment is verified.'],
});
const bankSection = async () => {
  const banks = await db('bank_accounts').where({ is_active: true }).orderBy('bank_name');
  return banks.length ? [{ heading: 'Pay into', text: banks.map((b) => [b.bank_name, b.account_holder_name, b.bank_no, b.instructions].filter(Boolean).join(', ')).join('\n') }] : [];
};
const WORDS = { bank_transfer: 'Bank transfer', mobile_money: 'Mobile money', cash: 'Cash', card: 'Card', cheque: 'Cheque' };
export const receiptPdf = (r) => render({
  title: r.amount < 0 ? `Reversal ${r.receipt_number}` : `Receipt ${r.receipt_number}`,
  banner: r.is_simulated ? 'SIMULATED PAYMENT. NO MONEY WAS RECEIVED.' : r.is_reversed ? 'THIS RECEIPT HAS BEEN REVERSED' : null,
  details: [['Received from', r.payer_name], ['Student number', r.student_number], ['Application', r.application_reference], ['Date', day(r.created_at)], ['Method', WORDS[r.method]], ['Reference', r.reference], ['Payment', r.payment_reference], ['Amount', sle(r.amount)], ['Recorded by', r.recorded_by_name]],
  sections: r.settled.length ? [{ heading: 'Used for', columns: [{ label: 'Invoice', key: 'invoice_number', width: 5 }, amountCol('Amount (SLE)', 'amount')], rows: r.settled }] : [],
});
export const statementPdf = (s) => render({
  title: 'Student account statement',
  details: [['Student', `${s.student.name} (${s.student.student_number})`], ['Period', `${s.from ? day(s.from) : 'Start'} to ${day(s.to)}`], ['Opening balance', sle(s.openingBalance)], ['Closing balance', `${sle(s.closingBalance)}${s.closingBalance < 0 ? ' in credit' : ''}`]],
  sections: [{ columns: [{ label: 'Date', value: (r) => day(r.date), width: 2 }, { label: 'Number', key: 'number', width: 3 }, { label: 'Description', key: 'description', width: 5 }, amountCol('Charge', 'charge'), amountCol('Credit', 'credit'), amountCol('Balance', 'balance')], rows: s.entries }],
});
export const awardLetterPdf = (w) => render({
  title: `Scholarship award ${w.letter_number}`,
  details: [['Awarded to', `${w.student_name} (${w.student_number})`], ['Scheme', w.scheme_name], ['Sponsor', w.sponsor_name], ['Academic year', w.academic_year_name], ['Date', day(w.awarded_at)],
    ['Award', w.award_type === 'percentage' ? `${w.award_value}% of the covered fees` : `Up to ${sle(w.award_value)}`], ['Covers', w.covered_fee_types.length ? w.covered_fee_types.join(', ').replaceAll('_', ' ') : 'All fees']],
  sections: w.renewal_conditions ? [{ heading: 'Renewal conditions', text: w.renewal_conditions }] : [], notes: [w.notice],
});
const MODES = { in_person: 'In person', online: 'Online', blended: 'Blended', practical: 'Practical' };
// States only what the decision recorded. Add the College's own terms through its website and forms, not here.
export const offerLetterPdf = (o) => render({
  title: `${o.type === 'conditional' ? 'Conditional offer' : 'Offer'} of admission ${o.letterNumber}`,
  details: [['To', o.applicant], ['Application', o.reference], ['Date', day(o.issuedAt)], ['Programme', o.programme], ['Campus', o.campus], ['Intake', o.intake], ['Starts on', o.startsOn && day(o.startsOn)], ['Delivery', MODES[o.deliveryMode]], ['Accept by', day(o.acceptBy)]],
  sections: [
    { text: `Dear ${o.applicant},\n\nWe are pleased to ${o.type === 'conditional' ? 'make you a conditional offer of' : 'offer you'} a place on ${o.programme} at ${o.institution.name}. Sign in to your account to accept or decline by ${day(o.acceptBy)}.` },
    ...(o.conditions ? [{ heading: o.conditionsMet ? 'Conditions (met)' : 'Conditions of this offer', text: o.conditions }] : []),
  ],
  notes: ['This letter was made by the College\'s system and carries no signature. The College can confirm it by the letter number above.'],
});
export const payslipPdf = (s) => render({
  title: `Payslip ${s.salary_month}`,
  banner: s.status === 'paid' ? null : 'NOT YET PAID',
  details: [['Name', s.staff_name], ['Employee number', s.employee_id], ['Position', s.position], ['Department', s.department], ['Paid on', s.paid_date && day(s.paid_date)], ['Remarks', s.remarks]],
  sections: [{ columns: [{ label: 'Item', key: 'label', width: 6 }, amountCol('Amount (SLE)', 'amount')], rows: [
    { label: 'Salary', amount: s.salary },
    ...(s.components.length ? s.components.map((c) => ({ label: c.name, amount: c.kind === 'deduction' ? -c.amount : c.amount })) : [...(s.bonus ? [{ label: 'Bonus', amount: s.bonus }] : []), ...(s.deduction ? [{ label: 'Deductions', amount: -s.deduction }] : [])]),
    { label: 'Net pay', amount: s.total_amount, bold: true }] }],
});
const COUNTS = ['invoices', 'receipts', 'students', 'instalments', 'collectionRate'];
// Any report with rows: text columns on the left, numbers on the right.
export const reportPdf = (title, report) => {
  const keys = Object.keys(report.rows[0] ?? {}).filter((k) => !/(^id|_id|Id)$/.test(k));
  const words = (k) => { const s = k.replace(/_/g, ' ').replace(/([a-z])([A-Z0-9])/g, '$1 $2').replace(/(\d)(to)(\d)/, '$1 $2 $3').toLowerCase(); return s[0].toUpperCase() + s.slice(1); };
  const numeric = (k) => report.rows.some((r) => typeof r[k] === 'number');
  return render({
    title, landscape: keys.length > 6,
    details: [['Period', report.from && `${day(report.from)} to ${day(report.to)}`], ['As of', report.asOf && day(report.asOf)], ['Currency', report.currency], ...Object.entries(report.totals ?? {}).map(([k, v]) => [`Total ${words(k).toLowerCase()}`, typeof v === 'number' ? sle(v) : v])],
    sections: [report.rows.length ? { columns: keys.map((k) => ({ label: words(k), width: numeric(k) ? 2 : 3, right: numeric(k), value: (r) => (typeof r[k] === 'number' ? r[k].toLocaleString('en-US', { minimumFractionDigits: COUNTS.includes(k) ? 0 : 2 }) : r[k]) })), rows: report.rows } : { text: 'Nothing to show.' }],
  });
};
