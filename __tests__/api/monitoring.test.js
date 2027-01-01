import { afterAll, beforeAll, expect, it } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { runJob } from '../../src/monitoring/jobRuns.js';
import { api, db, makeUser, resetDb } from './helpers.js';

beforeAll(resetDb);
afterAll(() => db.destroy());

it('gives figures only with the token, and never names a person or an address', async () => {
  const get = (token) => request(app).get('/metrics').set('Authorization', `Bearer ${token}`);
  delete process.env.METRICS_TOKEN;
  expect((await get('')).status).toBe(404);
  process.env.METRICS_TOKEN = 'a-long-enough-metrics-token';
  expect((await get('wrong')).status).toBe(401);
  const user = await makeUser({ role: 'registrar' });
  await api(user).get(`/students/${user.id}?search=someone@example.test`);
  expect(await runJob('works', async () => 1)).toEqual({ ok: true, result: 1 });
  expect((await runJob('breaks', async () => { throw new Error('no'); })).ok).toBe(false);
  const { text, status } = await get(process.env.METRICS_TOKEN);
  expect(status).toBe(200);
  expect(text).toContain('route="/api/v1/students/:id"');
  expect(text).not.toContain(user.id);
  expect(text).not.toContain('example.test');
  expect(text).toContain('iamco_job_failures{job="breaks"} 1');
  expect(text).toContain('iamco_job_last_success_timestamp_seconds{job="backup"} 0');
  delete process.env.METRICS_TOKEN;
});
