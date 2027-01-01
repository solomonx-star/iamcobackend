// Roles from section 3 of the brief, their starting permissions, and default settings.
const PERMISSIONS = {
  'config.manage': 'Manage institution, campuses, departments and settings',
  'users.read': 'View user accounts',
  'users.manage': 'Create, suspend and reset user accounts',
  'roles.request': 'Request a role grant and revoke roles',
  'audit.read': 'Read the audit trail',
  'catalogue.manage': 'Manage programmes, courses and draft curricula',
  'calendar.manage': 'Manage academic years and terms',
  'intakes.manage': 'Manage intakes, cohorts and application forms',
  'offerings.manage': 'Manage course offerings and meeting times',
  'applications.read': 'View applications and admissions statistics',
  'applications.documents': 'Open applicant documents',
  'applications.review': 'Review applications, check documents and hold interviews',
  'applications.decide': 'Decide applications and issue offers',
  'applications.export': 'Export applications',
  'application_fees.record': 'Record application fee payments',
  'application_fees.verify': 'Verify application fee payments',
  'students.read': 'View student records',
  'students.update': 'Update student records and link duplicates',
  'enrolments.register': 'Register accepted applicants as students',
  'enrolments.request_change': 'Request status changes and transfers',
  'courses.register': 'Register students on courses',
  'id_cards.issue': 'Issue and revoke student ID cards',
  'imports.manage': 'Import legacy student records',
  'approve.role_grant': 'Approve role grants',
  'approve.fee_waiver': 'Approve application fee waivers',
  'approve.intake_change': 'Approve moving an application to another intake',
  'approve.enrolment_change': 'Approve enrolment status changes and transfers',
  'approve.curriculum': 'Approve curricula',
};

const ROLES = {
  super_admin: ['System Owner', ['config.manage', 'users.read', 'users.manage', 'roles.request', 'audit.read', 'catalogue.manage',
    'calendar.manage', 'intakes.manage', 'offerings.manage', 'imports.manage', 'approve.role_grant']],
  principal: ['Principal / Management', ['users.read', 'audit.read', 'applications.read', 'applications.documents', 'applications.decide',
    'applications.export', 'students.read', 'approve.role_grant', 'approve.fee_waiver', 'approve.intake_change', 'approve.enrolment_change',
    'approve.curriculum']],
  registrar: ['Registrar / Registry', ['catalogue.manage', 'calendar.manage', 'intakes.manage', 'offerings.manage', 'applications.read',
    'applications.documents', 'students.read', 'students.update', 'enrolments.register', 'enrolments.request_change', 'courses.register',
    'id_cards.issue', 'imports.manage', 'approve.intake_change', 'approve.enrolment_change']],
  admissions_officer: ['Admissions', ['applications.read', 'applications.documents', 'applications.review', 'applications.export']],
  admissions_manager: ['Admissions Manager', ['applications.read', 'applications.documents', 'applications.review', 'applications.decide',
    'applications.export', 'intakes.manage']],
  finance_manager: ['Finance Manager / Accountant', ['applications.read', 'application_fees.record', 'application_fees.verify',
    'approve.fee_waiver', 'students.read']],
  cashier: ['Cashier / Bursar', ['applications.read', 'application_fees.record']],
  hod: ['HOD / Programme Coordinator', ['catalogue.manage', 'offerings.manage', 'applications.read', 'applications.review', 'students.read',
    'courses.register']],
  lecturer: ['Lecturer', []],
  examinations_officer: ['Examinations Officer', ['students.read']],
  hr_officer: ['HR / Staff Administrator', ['users.read']],
  librarian: ['Librarian / Resource Officer', []],
  it_support: ['IT Support', ['users.read']],
  auditor: ['Auditor / QA', ['audit.read', 'applications.read', 'students.read']],
};

const SETTINGS = [
  ['student_number.format', 'IAM/{YYYY}/{SEQ:5}', 'Student number format. {YYYY} is the intake start year.'],
  ['application_reference.format', 'APP-{YYYY}-{SEQ:6}', 'Application reference format.'],
  ['offer_letter.format', 'OFR-{YYYY}-{SEQ:6}', 'Offer letter number format.'],
  ['offer.accept_days', 14, 'Days an applicant has to accept an offer when no date is given.'],
  ['admissions.separate_decider', true, 'The person deciding an application must differ from at least one reviewer.'],
  ['registration.max_credits', null, 'Most credits a student may register per term. null means no limit.'],
];

export const up = async (knex) => {
  await knex('permissions').insert(Object.entries(PERMISSIONS).map(([code, description]) => ({ code, description })));
  await knex('roles').insert(Object.entries(ROLES).map(([code, [name]]) => ({ code, name })));
  await knex('role_permissions').insert(
    Object.entries(ROLES).flatMap(([role_code, [, perms]]) => perms.map((permission_code) => ({ role_code, permission_code }))),
  );
  await knex('settings').insert(SETTINGS.map(([key, value, description]) => ({ key, value: JSON.stringify(value), description })));
  // Campuses stay "unverified" until management confirms them.
  await knex('institution').insert({
    name: 'I AM Community College',
    address: '24C Luke Lane, Tengbeh Town, Freetown, Sierra Leone',
    phone_number: '+232 79 424282',
    website: 'https://iamcommunitycollegeiamco.com/',
    target_line: 'Building Knowledge. Developing Skills. Transforming Lives.',
  });
  await knex('campuses').insert([
    { code: 'MAIN', name: 'Tengbeh Town / Main Campus', address: '24C Luke Lane, Tengbeh Town, Freetown' },
    { code: 'GOD', name: 'Godrich Campus' },
    { code: 'WAT', name: 'Waterloo Campus' },
  ]);
};

export const down = async (knex) => {
  for (const t of ['role_permissions', 'roles', 'permissions', 'settings', 'campuses', 'institution']) await knex(t).del();
};
