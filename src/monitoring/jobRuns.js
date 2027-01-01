import db from '../config/db.js';

// Runs one job and keeps when it last ran and last succeeded. One failing job must not stop the rest, so it never throws.
export const runJob = async (name, run) => {
  await db('job_runs').insert({ name, last_started_at: db.fn.now() }).onConflict('name').merge({ last_started_at: db.fn.now() });
  try {
    const result = await run();
    await db('job_runs').where({ name }).update({ last_succeeded_at: db.fn.now(), last_error: null, failures: 0 });
    return { ok: true, result };
  } catch (error) {
    await db('job_runs').where({ name }).update({ last_error: String(error.message).slice(0, 500) }).increment('failures', 1);
    return { ok: false, error };
  }
};
