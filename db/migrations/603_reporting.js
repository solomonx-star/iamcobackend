// Dashboards, KPIs and exports (brief, section 20). Figures are worked out from the records each time, so there is nothing to keep in step.
import { grant, ungrant } from '../permissions.js';

const AREAS = ['admissions', 'academic', 'finance', 'operations', 'marketing', 'careers', 'quality'];
const PERMISSIONS = {
  ...Object.fromEntries(AREAS.map((a) => [`dashboards.${a}`, `View the ${a} dashboard`])),
  'reports.export': 'Export dashboards and reports to PDF, Excel and CSV',
};
const all = (...areas) => areas.map((a) => `dashboards.${a}`);
const GRANTS = {
  principal: [...all(...AREAS), 'reports.export'],
  auditor: [...all(...AREAS), 'reports.export'],
  registrar: [...all('admissions', 'academic', 'careers', 'quality'), 'reports.export'],
  admissions_manager: [...all('admissions', 'marketing'), 'reports.export'],
  admissions_officer: all('admissions'),
  hod: [...all('admissions', 'academic', 'operations', 'careers'), 'reports.export'],
  examinations_officer: all('academic'),
  finance_manager: [...all('finance'), 'reports.export'],
  communications_officer: all('marketing'),
  hr_officer: all('operations'),
  facilities_officer: all('operations'),
  careers_officer: [...all('careers'), 'reports.export'],
  quality_officer: [...all('academic', 'operations', 'careers', 'quality'), 'reports.export'],
};
const SETTINGS = [
  ['reporting.minimum_group', 5, 'Fewest people behind an average or percentage about people before it is shown. Smaller groups are hidden so nobody can be recognised.'],
  ['reporting.room_hours', { hoursPerDay: 10, weekdays: [1, 2, 3, 4, 5, 6] }, 'Hours a day, and weekdays (1 is Monday), that rooms can be used. Room use is measured against this.'],
];

export const up = async (knex) => {
  await grant(knex, PERMISSIONS, GRANTS);
  await knex('settings').insert(SETTINGS.map(([key, value, description]) => ({ key, value: JSON.stringify(value), description })));
  await knex.raw(`
CREATE INDEX IF NOT EXISTS applications_submitted_at ON applications (submitted_at);
CREATE INDEX IF NOT EXISTS results_published_at ON results (published_at);
CREATE INDEX IF NOT EXISTS attendance_registers_date ON attendance_registers (date);`);
};
export const down = async (knex) => {
  await knex.raw('DROP INDEX applications_submitted_at, results_published_at, attendance_registers_date');
  await knex('settings').whereIn('key', SETTINGS.map(([k]) => k)).del();
  await ungrant(knex, PERMISSIONS);
};
