// A pretend provider for development and tests. It moves no money, is off unless PAYMENT_SIMULATOR=on,
// and never runs with NODE_ENV=production, because anyone signed in can play the payer.
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import db from '../../config/db.js';
import { CallbackRejected, ProviderRefused } from './errors.js';

// Tests set these to act out an outage: 'timeout' or 'refuse'.
export const faults = { createCheckout: null, fetchStatus: null, refund: null };
const act = (name) => {
  if (faults[name] === 'timeout') throw new Error('Simulated timeout');
  if (faults[name] === 'refuse') throw new ProviderRefused('Simulated refusal');
};

const secret = () => process.env.PAYMENT_SIMULATOR_SECRET || process.env.JWT_SECRET;
export const signBody = (body, at = Math.floor(Date.now() / 1000)) => ({
  'x-simulator-timestamp': String(at), 'x-simulator-signature': createHmac('sha256', secret()).update(`simulator:${at}.${body}`).digest('hex'),
});
const charge = (reference, providerReference) => db('simulator_charges').where(providerReference ? { provider_reference: providerReference } : { reference }).first();
const report = (c) => c && { status: c.status, amount: c.amount, currency: c.currency, providerReference: c.provider_reference };

export const simulatorOn = () => process.env.PAYMENT_SIMULATOR === 'on' && process.env.NODE_ENV !== 'production';

export default {
  isConfigured: simulatorOn,

  async createCheckout({ reference, amount, currency, returnUrl }) {
    act('createCheckout');
    await db('simulator_charges').insert({ provider_reference: `SIM-${randomUUID()}`, reference, amount, currency }).onConflict('reference').ignore();
    const c = await charge(reference);
    const base = (process.env.PUBLIC_API_URL || '').replace(/\/$/, '');
    return { providerReference: c.provider_reference, checkoutUrl: `${returnUrl || base}?simulatedPayment=${c.provider_reference}` };
  },

  parseCallback({ rawBody, headers }) {
    const at = Number(headers['x-simulator-timestamp']);
    const given = Buffer.from(String(headers['x-simulator-signature'] ?? ''));
    const expected = Buffer.from(signBody(rawBody.toString('utf8'), at)['x-simulator-signature']);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new CallbackRejected('Wrong signature');
    if (!(Math.abs(Date.now() / 1000 - at) < 300)) throw new CallbackRejected('Too old');
    return JSON.parse(rawBody.toString('utf8'));
  },

  async fetchStatus({ reference, providerReference }) {
    act('fetchStatus');
    return report(await charge(reference, providerReference)) ?? null;
  },

  async refund({ refundNumber, providerReference, amount }) {
    act('refund');
    const c = await charge(null, providerReference);
    if (!c || c.status !== 'successful') throw new ProviderRefused('That payment cannot be refunded');
    const r = c.refunds[refundNumber] ?? { amount, status: 'pending', refundReference: `SIMR-${randomUUID()}` };
    await db('simulator_charges').where({ provider_reference: providerReference }).update({ refunds: JSON.stringify({ ...c.refunds, [refundNumber]: r }) });
    return r;
  },

  async fetchRefund({ refundNumber, providerReference }) {
    act('fetchStatus');
    return (await charge(null, providerReference))?.refunds[refundNumber] ?? null;
  },
};

// Acts as the payer or the provider's staff. Returns the callback the provider would send.
export const simulate = async (providerReference, { outcome, refundNumber, amount }) => {
  const c = await charge(null, providerReference);
  if (!c) return null;
  const eventId = `SIME-${randomUUID()}`;
  if (refundNumber) {
    const r = c.refunds[refundNumber];
    if (!r) return null;
    r.status = outcome;
    await db('simulator_charges').where({ provider_reference: providerReference }).update({ refunds: JSON.stringify(c.refunds) });
    return { eventId, type: 'refund', refundNumber, providerReference, status: outcome, refundReference: r.refundReference };
  }
  await db('simulator_charges').where({ provider_reference: providerReference }).update({ status: outcome === 'disputed' ? c.status : outcome, ...(amount ? { amount } : {}) });
  return { eventId, type: 'payment', reference: c.reference, providerReference, status: outcome, amount: amount ?? c.amount, currency: c.currency };
};
