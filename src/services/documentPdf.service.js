// Draws a transcript or certificate from its frozen content.
import { createRequire } from 'module';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

// An embedded font, because the built-in PDF fonts cannot print Krio, Mende or Temne letters such as ɛ, ɔ and ŋ.
const require = createRequire(import.meta.url);
const REGULAR = require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf');
const BOLD = require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf');

const date = (d) => (d ? new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : '');
const fmt = (v) => (v === null || v === undefined ? '–' : String(v));

const footer = (doc, d, qr, top) => {
  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;
  const people = d.content.signatories;
  const each = (width - 100) / people.length;
  people.forEach((p, i) => {
    const x = left + i * each;
    doc.moveTo(x, top + 44).lineTo(x + each - 20, top + 44).lineWidth(0.5).stroke('#555');
    doc.font(BOLD).fontSize(8).fillColor('#111').text(p.name, x, top + 48, { width: each - 20 }).font(REGULAR).text(p.title, { width: each - 20 });
  });
  doc.image(qr, left + width - 80, top, { width: 80 });
  doc.font(REGULAR).fontSize(6.5).fillColor('#555').text('Scan to check this document', left + width - 95, top + 83, { width: 110, align: 'center' });
  doc.fontSize(7.5).text(`${d.serial}   Issued ${date(d.content.issuedOn)}`, left, top + 84, { width: width - 110 });
};

const certificate = (doc, d, qr) => {
  const c = d.content;
  const line = (text, size, { bold = false, gap = 10, color = '#111' } = {}) => doc.font(bold ? BOLD : REGULAR).fontSize(size).fillColor(color).text(text, { align: 'center' }).moveDown(gap / size);
  doc.rect(24, 24, doc.page.width - 48, doc.page.height - 48).lineWidth(1.5).stroke('#333');
  doc.y = 80;
  line(c.institution.name, 26, { bold: true, gap: 4 });
  line(c.institution.address, 9, { gap: 26, color: '#555' });
  line('This is to certify that', 12, { gap: 10 });
  line(c.name, 24, { bold: true, gap: 10 });
  line('has completed the requirements of', 12, { gap: 10 });
  line(c.programme, 19, { bold: true, gap: 8 });
  if (c.classification) line(`with ${c.classification}`, 13, { gap: 8 });
  if (c.completedOn) line(date(c.completedOn), 11);
  footer(doc, d, qr, doc.page.height - 160);
};

const transcript = (doc, d, qr) => {
  const c = d.content;
  const left = doc.page.margins.left;
  const bottom = doc.page.height - 60;
  const room = (h) => { if (doc.y + h > bottom) doc.addPage(); };
  doc.font(BOLD).fontSize(15).fillColor('#111').text(c.institution.name).font(REGULAR).fontSize(8).fillColor('#555').text(c.institution.address).moveDown(0.8);
  doc.font(BOLD).fontSize(12).fillColor('#111').text('Academic transcript').moveDown(0.5);
  const facts = [['Name', c.name], ['Student number', c.studentNumber], ['Date of birth', date(c.dateOfBirth)], ['Programme', c.programme], ['Campus', c.campus], ['Started', date(c.startedOn)], ['Ended', date(c.endedOn)]].filter(([, v]) => v);
  for (const [k, v] of facts) { const y = doc.y; doc.font(REGULAR).fontSize(8.5).fillColor('#555').text(k, left, y, { width: 100 }); doc.fillColor('#111').text(v, left + 105, y, { width: 380 }); }
  const cols = [['Code', 0, 65], ['Course', 68, 222], ['Credits', 293, 42], ['Mark %', 338, 45], ['Grade', 386, 38], ['Point', 427, 34], ['Attempt', 464, 45]];
  const row = (cells, { bold = false } = {}) => {
    doc.font(bold ? BOLD : REGULAR).fontSize(8);
    const h = Math.max(...cells.map((t, i) => doc.heightOfString(t, { width: cols[i][2] }))) + 4;
    room(h);
    const y = doc.y;
    cells.forEach((t, i) => doc.fillColor('#111').text(t, left + cols[i][1], y, { width: cols[i][2] }));
    doc.y = y + h;
  };
  for (const t of c.terms) {
    room(60);
    doc.moveDown(0.8).font(BOLD).fontSize(9.5).fillColor('#111').text([t.year, t.term].filter(Boolean).join(', ') || 'Results', left).moveDown(0.3);
    row(cols.map(([h]) => h), { bold: true });
    for (const r of t.results) row([fmt(r.code), r.title, fmt(r.credits), fmt(r.percent), r.grade, fmt(r.gradePoint), String(r.attempt)]);
    doc.font(REGULAR).fontSize(8).fillColor('#555').text(t.gpa !== null ? `Term GPA ${t.gpa}` : `Term average ${fmt(t.averagePercent)}%`, left);
  }
  room(60);
  doc.moveDown(0.8).font(BOLD).fontSize(9.5).fillColor('#111').text([c.gpa !== null ? `Cumulative GPA ${c.gpa}` : null, `Average ${fmt(c.averagePercent)}%`, `Credits earned ${c.creditsEarned}`].filter(Boolean).join('     '), left);
  doc.moveDown(0.5).font(REGULAR).fontSize(7.5).fillColor('#555').text(`Scale: ${c.scale.map((b) => `${b.grade} from ${b.min}%`).join(', ')}. Pass mark ${c.passMark}%.`, left, doc.y, { width: 500 });
  if (doc.y > doc.page.height - 190) doc.addPage();
  footer(doc, d, qr, doc.page.height - 165);
};

export const documentPdf = async (d) => {
  const qr = await QRCode.toBuffer(d.verifyUrl, { margin: 0, width: 320 });
  const landscape = d.kind === 'certificate';
  const doc = new PDFDocument({ size: 'A4', layout: landscape ? 'landscape' : 'portrait', margin: landscape ? 60 : 45, bufferPages: true, info: { Title: `${d.kind} ${d.serial}` } });
  const chunks = [];
  const done = new Promise((resolve, reject) => { doc.on('data', (b) => chunks.push(b)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject); });
  (landscape ? certificate : transcript)(doc, d, qr);
  // Every page names the document, so pages from two transcripts cannot be mixed.
  const { count } = doc.bufferedPageRange();
  for (let i = 0; i < count && count > 1; i += 1) {
    doc.switchToPage(i);
    doc.font(REGULAR).fontSize(7).fillColor('#555').text(`${d.serial}   ${d.content.name}   Page ${i + 1} of ${count}`, 45, 22, { lineBreak: false });
  }
  doc.end();
  return done;
};
