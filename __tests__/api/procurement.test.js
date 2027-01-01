import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { PDF, api, db, expectOk, makeUser, on, resetDb } from './helpers.js';

let officer; let second; let principal; let finance; let finance2; let hod; let lecturer; let auditor; let main; let other; let dept; let account; let suppliers; let paper; let order; let items; let requisition;
const pending = (kind) => db('approval_requests').where({ kind, status: 'pending' }).first();
const decide = async (user, kind, approve = true) => api(user).post(`/approvals/${(await pending(kind)).id}/decision`, { approve, note: 'Checked' });
const set = (key, value) => db('settings').where({ key }).update({ value: JSON.stringify(value) });
const held = async (campus = main) => (await db('stock_balances').where({ item_id: paper.id, campus_id: campus.id }).first()).quantity;
const ask = (lines, extra = {}) => api(lecturer).post('/procurement/requisitions', { campusId: main.id, departmentId: dept.id, title: 'Supplies', reason: 'New term', lines, ...extra });
const approveAll = async () => { expectOk(await decide(hod, 'requisition.department')); expectOk(await decide(finance, 'requisition.finance')); };

beforeAll(async () => {
  await resetDb();
  [main, other] = await db('campuses').whereIn('code', ['MAIN', 'GOD']).orderBy('code', 'desc');
  [dept] = await db('departments').insert({ code: 'BUS', name: 'Business' }).returning('*');
  [officer, second, principal, finance, finance2, auditor] = await Promise.all(['facilities_officer', 'facilities_officer', 'principal', 'finance_manager', 'finance_manager', 'auditor'].map((role) => makeUser({ role })));
  hod = await makeUser({ role: 'hod', scope: { department_id: dept.id } });
  lecturer = await makeUser({ role: 'lecturer', portalRole: 'lecturer' });
  account = await db('ledger_accounts').where({ type: 'expense', is_active: true }).first();
  suppliers = await db('suppliers').insert(['Alpha', 'Beta'].map((name) => ({ name, payment_details: 'Bank 123' }))).returning('*');
  paper = expectOk(await api(officer).post('/stores/items', { name: 'A4 paper', category: 'stationery', unit: 'ream' }));
});
afterAll(() => db.destroy());

describe('stores', () => {
  test('balances follow movements, never go below zero, and a low level raises one alert', async () => {
    const move = (body) => api(officer).post('/stores/movements', { itemId: paper.id, campusId: main.id, note: 'x', ...body });
    expectOk(await move({ kind: 'opening', quantity: 20 }));
    expect((await move({ kind: 'opening', quantity: 5 })).status).toBe(409);
    expectOk(await api(officer).put(`/stores/items/${paper.id}/level`, { campusId: main.id, minimumLevel: 10 }));
    expect((await move({ kind: 'transfer', quantity: 50, toCampusId: other.id })).status).toBe(409);
    expectOk(await move({ kind: 'transfer', quantity: 5, toCampusId: other.id }));
    expect([await held(), await held(other)]).toEqual([15, 5]);
    await expect(db('stock_movements').del()).rejects.toThrow();
    const s = expectOk(await api(lecturer).post('/stores/requests', { campusId: main.id, purpose: 'Exams', lines: [{ itemId: paper.id, quantity: 8 }] }));
    expect((await api(lecturer).post(`/stores/requests/${s.id}/decision`, { approve: true })).status).toBe(403);
    expectOk(await api(officer).post(`/stores/requests/${s.id}/decision`, { approve: true, lines: [{ itemId: paper.id, quantity: 7 }] }));
    expectOk(await api(lecturer).post(`/stores/requests/${s.id}/acknowledge`));
    expect(await held()).toBe(8);
    expect(await db('notifications').where({ template: 'stock_low', user_id: officer.id })).toHaveLength(1);
    expect(expectOk(await api(auditor).get('/stores/balances?low=true'))).toHaveLength(1);
    expect((await db('report_low_stock')).length).toBe(1);
    const own = expectOk(await api(officer).post('/stores/requests', { campusId: main.id, purpose: 'Mine', lines: [{ itemId: paper.id, quantity: 1 }] }));
    expect((await api(officer).post(`/stores/requests/${own.id}/decision`, { approve: true })).status).toBe(403);
  });
  test('a count changes stock only after a second person agrees, and allows for movements since', async () => {
    const c = expectOk(await api(officer).post('/stores/counts', { campusId: main.id, reason: 'Month end', lines: [{ itemId: paper.id, counted: 6 }] }));
    expect(await held()).toBe(8);
    expectOk(await api(officer).post('/stores/movements', { kind: 'gift', itemId: paper.id, campusId: main.id, quantity: 4, note: 'Donation' }));
    expect((await decide(officer, 'stock.count')).status).toBe(403);
    expectOk(await decide(finance, 'stock.count'));
    expect(await held()).toBe(10);
    expect(expectOk(await api(auditor).get(`/stores/counts/${c.id}`)).lines[0].difference).toBe(-2);
  });
});

describe('requisitions', () => {
  test('go through each step with a different person, never the requester', async () => {
    requisition = expectOk(await ask([
      { description: 'Paper', quantity: 10, unit: 'ream', estimatedPrice: 50, stockItemId: paper.id, accountId: account.id },
      { description: 'Laptop', quantity: 2, estimatedPrice: 5000, assetCategory: 'computer' },
    ]));
    expect(requisition).toMatchObject({ estimatedTotal: 10_500, steps: ['department', 'finance'] });
    expect((await api(officer).post(`/procurement/requisitions/${requisition.id}/quotations`, { supplierId: suppliers[0].id, quotedOn: on(0), lines: [{ requisitionLineId: requisition.id, unitPrice: 1 }] })).status).toBe(409);
    await db('user_roles').insert({ user_id: finance2.id, role_code: 'hod' });
    expectOk(await decide(finance2, 'requisition.department'));
    expect((await decide(finance2, 'requisition.finance')).status).toBe(403);
    expectOk(await decide(finance, 'requisition.finance'));
    const seen = expectOk(await api(lecturer).get(`/procurement/requisitions/${requisition.id}`));
    expect(seen).toMatchObject({ status: 'approved' });
    expect(seen.approvals).toHaveLength(2);
    requisition.lines = Object.fromEntries(seen.lines.map((l) => [l.description, l.id]));
  });
  test('can be cancelled by the requester, refused, and sent to management by value', async () => {
    const line = [{ description: 'Van', quantity: 1, estimatedPrice: 100_000 }];
    const a = expectOk(await ask(line));
    expect((await api(hod).post(`/procurement/requisitions/${a.id}/cancel`)).status).toBe(409);
    expectOk(await api(lecturer).post(`/procurement/requisitions/${a.id}/cancel`));
    await set('procurement.approval_steps', { department: 0, finance: null, management: 50_000 });
    const b = expectOk(await ask(line));
    expect(b.steps).toEqual(['department', 'management']);
    expectOk(await decide(hod, 'requisition.department', false));
    expect((await db('requisitions').whereIn('id', [a.id, b.id]).orderBy('created_at').pluck('status'))).toEqual(['cancelled', 'rejected']);
    await set('procurement.approval_steps', { department: 0, finance: 0, management: null });
    const stranger = await makeUser({ role: 'registrar' });
    expect((await api(stranger).get(`/procurement/requisitions/${a.id}`)).status).toBe(404);
  });
});

describe('quotations, orders and goods received', () => {
  const quote = (supplier, paperPrice, laptop) => api(officer).post(`/procurement/requisitions/${requisition.id}/quotations`).field('data', JSON.stringify({ supplierId: supplier.id, quotedOn: on(0), lines: [{ requisitionLineId: requisition.lines.Paper, unitPrice: paperPrice }, { requisitionLineId: requisition.lines.Laptop, unitPrice: laptop }] })).attach('file', PDF, 'q.pdf');
  test('suppliers are compared, and exceptions need a reason the approver sees', async () => {
    await set('procurement.quotation_rules', [{ from: 0, quotations: 1 }, { from: 10_000, quotations: 3 }]);
    const a = expectOk(await quote(suppliers[0], 50, 5000)); const b = expectOk(await quote(suppliers[1], 45, 4800));
    expect((await quote(suppliers[1], 1, 1)).status).toBe(409);
    const c = expectOk(await api(auditor).get(`/procurement/requisitions/${requisition.id}/comparison`));
    expect(c).toMatchObject({ quotationsNeeded: 3, quotationsRecorded: 2 });
    expect(c.quotations.map((q) => [q.supplierName, q.total, q.lowest])).toEqual([['Beta', 10_050, true], ['Alpha', 10_500, false]]);
    expect(JSON.stringify(expectOk(await api(officer).get('/procurement/suppliers')))).not.toMatch(/Bank 123/);
    const buy = (body) => api(officer).post(`/procurement/requisitions/${requisition.id}/orders`, body);
    const lines = [{ requisitionLineId: requisition.lines.Paper }, { requisitionLineId: requisition.lines.Laptop, accountId: account.id }];
    expect((await buy({ quotationId: a.id, lines })).body.message).toMatch(/3 quotations are needed/);
    expect((await buy({ quotationId: a.id, lines, exceptionReason: 'Only two sell these' })).body.message).toMatch(/cheaper/);
    expect((await buy({ quotationId: b.id, exceptionReason: 'x' })).body.message).toMatch(/account/);
    order = expectOk(await buy({ quotationId: b.id, lines, exceptionReason: 'Only two sell these' }));
    expect(order.total).toBe(10_050);
    expect((await buy({ quotationId: b.id, lines, exceptionReason: 'x' })).status).toBe(409);
    expect((await pending('purchase_order.approve')).reason).toMatch(/Only 2 of 3 quotations: Only two sell these/);
    expectOk(await decide(finance, 'purchase_order.approve'));
  });
  test('receiving fills the stores and the asset register, and never passes the order', async () => {
    items = Object.fromEntries(expectOk(await api(second).get(`/procurement/orders/${order.id}`)).items.map((i) => [i.description, i.id]));
    const receive = (user, lines) => api(user).post(`/procurement/orders/${order.id}/receipts`, { lines });
    expect((await receive(officer, [{ orderItemId: items.Paper, accepted: 1 }])).status).toBe(403);
    expect((await receive(second, [{ orderItemId: items.Paper, accepted: 11 }])).status).toBe(409);
    expect((await receive(second, [{ orderItemId: items.Paper, accepted: 1, rejected: 2 }])).status).toBe(400);
    const wrong = expectOk(await receive(second, [{ orderItemId: items.Paper, accepted: 3 }]));
    expectOk(await api(second).post(`/procurement/receipts/${wrong.id}/reverse`, { reason: 'Wrong order' }));
    expect(await held()).toBe(10);
    const g = expectOk(await receive(second, [{ orderItemId: items.Paper, accepted: 10 }, { orderItemId: items.Laptop, accepted: 1, rejected: 1, rejectedReason: 'Cracked', serialNumbers: ['L1'], warrantyMonths: 12 }]));
    expect(g.assets).toHaveLength(1);
    expect(await held()).toBe(20);
    expect(await db('assets').where({ id: g.assets[0].id }).first()).toMatchObject({ serial_number: 'L1', cost: 4800, purchase_order_id: order.id, condition: 'new' });
    expect((await api(second).post(`/procurement/receipts/${g.id}/reverse`, { reason: 'x' })).status).toBe(409);
  });
  test('a bill above what was delivered is flagged or stopped, as the College decides', async () => {
    const bill = (amount, ref) => api(finance).post('/finance/bills', { supplierId: suppliers[1].id, supplierReference: ref, purchaseOrderId: order.id, billedOn: on(0), lines: [{ accountId: account.id, description: 'Goods', amount }] });
    await set('procurement.matching', 'block');
    expect((await bill(10_050, 'INV-1')).body.message).toMatch(/goods received are worth SLE 5,250.00/);
    await set('procurement.matching', 'warn');
    expect(expectOk(await bill(10_050, 'INV-1')).matchWarning).toMatch(/10,050/);
    expect((await pending('payable.approve')).payload.matchWarning).toBeTruthy();
    expectOk(await api(second).post(`/procurement/orders/${order.id}/receipts`, { lines: [{ orderItemId: items.Laptop, accepted: 1 }] }));
    expectOk(await decide(principal, 'payable.approve'));
    const o = expectOk(await api(auditor).get(`/procurement/orders/${order.id}`));
    expect(o.match).toMatchObject({ ordered: 10_050, received: 10_050, billed: 10_050, paid: 0, complete: true, matched: false });
    expect(o.bills[0].matchWarning).toBeNull();
    expect((await api(lecturer).get(`/procurement/orders/${order.id}`)).status).toBe(403);
  });
});

test('policies are checked before they are saved', async () => {
  const owner = await makeUser({ role: 'super_admin' });
  const put = (key, value) => api(owner).put(`/settings/${key}`, { value, reason: 'Policy' });
  const bad = await put('procurement.approval_steps', { department: 100, finance: null, management: null });
  expect(bad.status).toBe(400);
});
