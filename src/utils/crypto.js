import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'crypto';

const key = () => Buffer.from(hkdfSync('sha256', process.env.DATA_ENCRYPTION_KEY, '', 'iamco field encryption', 32));

export const encrypt = (text) => {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
};
export const decrypt = (value) => {
  const b = Buffer.from(value, 'base64');
  const d = createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
};

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const randomBase32 = (bytes) => {
  let bits = '';
  for (const b of randomBytes(bytes)) bits += b.toString(2).padStart(8, '0');
  return bits.match(/.{5}/g).map((g) => ALPHABET[parseInt(g, 2)]).join('');
};
const fromBase32 = (s) => {
  const bits = [...s].map((c) => ALPHABET.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from(bits.match(/.{8}/g).map((g) => parseInt(g, 2)));
};

export const sameText = (a, b) => {
  const [x, y] = [Buffer.from(String(a)), Buffer.from(String(b))];
  return x.length === y.length && timingSafeEqual(x, y);
};

// Time-based codes as in RFC 6238: SHA-1, 30 seconds, 6 digits. Every authenticator app supports these.
export const currentStep = (now = Date.now()) => Math.floor(now / 30_000);
export const totp = (secret, step = currentStep()) => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', fromBase32(secret)).update(counter).digest();
  const o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
};
// Returns the matching time step, allowing one step of clock drift, or null.
export const matchTotp = (secret, code, afterStep = 0) => {
  const now = currentStep();
  return [now, now - 1, now + 1].find((s) => s > afterStep && sameText(totp(secret, s), code)) ?? null;
};
