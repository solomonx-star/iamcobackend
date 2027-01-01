// The slot a real payment provider plugs into. To add one, write a file with the functions below, add it to ADAPTERS
// and insert its row in payment_providers through a migration.
//
//   isConfigured()                    true when its secrets are in the environment
//   createCheckout({ reference, amount, currency, description, returnUrl })
//                                     -> { providerReference, checkoutUrl }. Must be safe to repeat for one reference.
//   parseCallback({ rawBody, headers })
//                                     -> { eventId, type: 'payment', reference, providerReference, status, amount, currency }
//                                     or { eventId, type: 'refund', refundNumber, providerReference, status, refundReference }.
//                                     Must check the signature and throw CallbackRejected (errors.js) when it is wrong. Throw ProviderRefused when the
//                                     provider itself says no; any other error is treated as an unknown outcome.
//   fetchStatus({ reference, providerReference })
//                                     -> { status, amount, currency, providerReference } or null when the provider never saw it
//   refund({ refundNumber, providerReference, amount, currency })
//                                     -> { status: 'pending' | 'successful' | 'failed', refundReference }. Must be safe to repeat.
//   fetchRefund({ refundNumber, providerReference })   -> the same, or null
//
// status is one of: pending, successful, failed, cancelled, reversed, disputed.
import HttpError from '../../utils/httpError.js';
import simulator from './simulator.js';

const ADAPTERS = { simulator };

export { CallbackRejected, ProviderRefused } from './errors.js';

const TIMEOUT_MS = Number(process.env.PAYMENT_PROVIDER_TIMEOUT_MS || 15_000);
export const withTimeout = (promise) => {
  let timer;
  return Promise.race([promise, new Promise((_, no) => { timer = setTimeout(() => no(new Error('The payment provider did not answer in time')), TIMEOUT_MS); })]).finally(() => clearTimeout(timer));
};

export const adapterFor = (code) => {
  const a = ADAPTERS[code];
  if (!a || !a.isConfigured()) throw new HttpError(409, 'This payment provider is not set up');
  return a;
};
export const isUsable = (code) => Boolean(ADAPTERS[code]?.isConfigured());
