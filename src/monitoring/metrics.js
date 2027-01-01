// Figures for Prometheus (Apache-2.0) at GET /metrics, and one log line for each request.
// Both name the route, such as /students/:id, never the address that was asked for: addresses hold ids, searches and signed links.
import { randomUUID } from 'crypto';
import client from 'prom-client';
import db from '../config/db.js';
import { sameText } from '../utils/crypto.js';
import logger from '../utils/logger.js';

const register = new client.Registry();
client.collectDefaultMetrics({ register });
const requests = new client.Histogram({ name: 'http_request_duration_seconds', help: 'Time to answer a request', labelNames: ['method', 'route', 'status'], buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10], registers: [register] });
const gauge = (name, help, labelNames = []) => new client.Gauge({ name, help, labelNames, registers: [register] });

const waiting = gauge('iamco_messages_waiting', 'Messages waiting to be sent', ['channel']);
const oldest = gauge('iamco_messages_oldest_waiting_seconds', 'Age of the oldest message that should have gone out');
const undelivered = gauge('iamco_messages_failed', 'Messages that failed for good in the last 24 hours', ['channel']);
const payments = gauge('iamco_payments_stuck', 'Online payments without an answer for over an hour');
const callbacks = gauge('iamco_payments_to_check', 'Payments that need a person to look at them');
const similarity = gauge('iamco_similarity_checks_failed', 'Similarity checks that failed in the last 24 hours');
const lastRun = gauge('iamco_job_last_success_timestamp_seconds', 'When a job or backup last succeeded. 0 means never', ['job']);
const failures = gauge('iamco_job_failures', 'Failures in a row', ['job']);

const readDatabase = async () => {
  const day = db.raw("now() - interval '1 day'");
  const count = (q) => q.count({ n: '*' }).first().then((r) => r.n);
  const [queue, age, failed, stuck, unclear, checks, jobs] = await Promise.all([
    db('notifications').where({ status: 'queued' }).groupBy('channel').select('channel').count({ n: '*' }),
    db('notifications').where({ status: 'queued' }).where('next_attempt_at', '<=', db.fn.now()).first(db.raw('coalesce(extract(epoch FROM now() - min(next_attempt_at)), 0)::float AS s')),
    db('notifications').where({ status: 'failed' }).where('next_attempt_at', '>', day).groupBy('channel').select('channel').count({ n: '*' }),
    count(db('payments').whereIn('status', ['initiated', 'pending']).whereNotNull('provider_code').where('initiated_at', '<', db.raw("now() - interval '1 hour'"))),
    count(db('payments').whereNotNull('exception').whereNotIn('status', ['successful', 'failed', 'cancelled'])),
    count(db('similarity_checks').where({ status: 'failed' }).where('finished_at', '>', day)),
    db('job_runs').select('name', 'last_succeeded_at', 'failures'),
  ]);
  for (const g of [waiting, undelivered, lastRun, failures]) g.reset();
  for (const r of queue) waiting.set({ channel: r.channel }, r.n);
  for (const r of failed) undelivered.set({ channel: r.channel }, r.n);
  oldest.set(age.s); payments.set(stuck); callbacks.set(unclear); similarity.set(checks);
  lastRun.set({ job: 'backup' }, 0); // shown even before the first backup, so that a missing one raises an alert
  for (const j of jobs) { lastRun.set({ job: j.name }, (j.last_succeeded_at?.getTime() ?? 0) / 1000); failures.set({ job: j.name }, j.failures); }
};

export const metrics = async (req, res) => {
  const token = process.env.METRICS_TOKEN ?? '';
  if (token.length < 16) return res.status(404).json({ message: 'Not found' });
  if (!sameText(req.get('authorization') ?? '', `Bearer ${token}`)) return res.status(401).json({ message: 'Not authenticated' });
  await readDatabase();
  return res.type(register.contentType).send(await register.metrics());
};

// Express forgets where a router is mounted once an error passes through it, so that part is taken from the address.
// No router here is mounted under a path with a parameter, so it never holds an id.
const parts = (path) => path.split('/').filter(Boolean);
const nameOf = (req) => {
  if (!req.route) return 'unmatched';
  const inner = parts(req.route.path);
  const asked = parts(req.originalUrl.split('?')[0]);
  return `/${[...asked.slice(0, asked.length - inner.length), ...inner].join('/')}`;
};

export const watchRequests = (req, res, next) => {
  req.id = randomUUID();
  res.set('X-Request-Id', req.id);
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const seconds = Number(process.hrtime.bigint() - started) / 1e9;
    const route = nameOf(req);
    requests.observe({ method: req.method, route, status: res.statusCode }, seconds);
    if (process.env.NODE_ENV !== 'test' && route !== '/health' && route !== '/metrics') {
      logger.info(`${req.method} ${route} ${res.statusCode} ${Math.round(seconds * 1000)}ms ${req.id}`);
    }
  });
  next();
};
