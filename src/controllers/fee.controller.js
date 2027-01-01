import * as f from '../services/fee.service.js';
import { ownStudent } from '../services/people.service.js';
import { out } from '../utils/rows.js';

export const createFeeItems = async (req, res) =>
  res.status(201).json({ message: 'Fee particulars created successfully', data: await f.createFeeItems(req.user, req.body.fees) });
export const listFeeItems = async (req, res) => res.json({ data: await f.listFeeItems() });

// Without a list of fees, this bills the class for the approved fees or structure it already has.
export const assignToClass = async (req, res) => {
  const { approval, ...result } = await f.assignClassFees(req.user, req.body);
  if (approval) return res.status(202).json({ message: 'Sent for approval. The class is billed once someone else approves these fees', data: out(approval), assigned: 0, skipped: 0 });
  return res.status(201).json({ message: 'Fees assigned to class successfully', ...result });
};
export const assignToStudent = async (req, res) => {
  const data = await f.billStudent(req.user, req.body);
  res.status(201).json({ message: 'Student fees generated successfully', data, studentFee: data });
};
export const allInvoices = async (req, res) => res.json(await f.allInvoices());
export const studentInvoices = async (req, res) => res.json(await f.invoicesOf(req.params.studentId));
export const myInvoices = async (req, res) => res.json(await f.invoicesOf((await ownStudent(req.user)).id));

export const recordPayment = async (req, res) => {
  const payment = await f.recordPayment(req.user, req.params.studentId, req.body);
  const waiting = payment.status === 'pending';
  res.status(waiting ? 202 : 201).json({ message: waiting ? 'Payment recorded. A receipt follows once someone else verifies it' : 'Payment recorded', data: payment, payment });
};
export const studentPayments = async (req, res) => res.json(await f.paymentsOf(req.params.studentId));
export const myPayments = async (req, res) => res.json(await f.paymentsOf((await ownStudent(req.user)).id));
export const receipt = async (req, res) => res.json(await f.receipt(req.user, req.params.paymentId));
export const requestReversal = async (req, res) =>
  res.status(202).json({ message: 'Sent for approval', data: out(await f.requestReversal(req.user, req.params.paymentId, req.body.reason)) });

export const listStructures = async (req, res) => {
  const { data, page, limit, total } = await f.listStructures(req.query);
  res.json({ success: true, data, meta: { page, limit, total } });
};
export const getStructure = async (req, res) => res.json({ success: true, data: await f.getStructure(req.params.id) });
export const createStructure = async (req, res) => res.status(201).json({ success: true, message: 'Sent for approval', data: await f.createStructure(req.user, req.body) });
export const updateStructure = async (req, res) => res.json({ success: true, message: 'Sent for approval', data: await f.updateStructure(req.user, req.params.id, req.body) });
export const archiveStructure = async (req, res) => res.json({ success: true, data: await f.archiveStructure(req.user, req.params.id), message: 'Deleted' });

export const listAccounts = (onlyActive) => async (req, res) => {
  const data = await f.listAccounts(onlyActive);
  res.json({ statusCode: 200, count: data.length, data });
};
export const getAccount = async (req, res) => res.json({ statusCode: 200, data: await f.getAccount(req.params.id) });
export const createAccount = async (req, res) => res.status(201).json({ message: 'Bank account created successfully', data: await f.createAccount(req.user, req.body) });
export const updateAccount = async (req, res) => res.json({ message: 'Account updated successfully', data: await f.updateAccount(req.user, req.params.id, req.body) });
export const toggleAccount = async (req, res) => {
  const data = await f.updateAccount(req.user, req.params.id, 'toggle');
  res.json({ message: `Account ${data.isActive ? 'activated' : 'deactivated'} successfully`, data });
};
export const deleteAccount = async (req, res) => {
  await f.deleteAccount(req.user, req.params.id);
  res.json({ message: 'Account deleted successfully' });
};
