import jwt from 'jsonwebtoken';
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { cleanHtml, isWebLink, plainText } from '../utils/html.js';
import { like, paginate, pick } from '../utils/rows.js';
import { registerApproval, requestApproval } from './approval.service.js';
import { audit } from './audit.service.js';
import { publicUrl, saveFile } from './file.service.js';

const found = (row, name) => { if (!row) throw new HttpError(404, `${name} not found`); return row; };
const isUuid = (v) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v);

// Extra fields for each type. `!` marks what must be filled in before publishing.
const DETAILS = {
  page: {},
  programme: { learningOutcomes: 'html', assessment: 'html', careerPathways: 'html', timetable: 'html', scholarships: 'html', fees: 'html', entryRequirements: 'html', prospectusMediaId: 'media' },
  news: { category: 'text' },
  event: { startsAt: 'date!', endsAt: 'date', location: 'text!', campusId: 'uuid', registrationUrl: 'link' },
  story: { personName: 'text!', programmeId: 'uuid', consentNote: 'text!' },
  leader: { position: 'text!' },
  faq: { category: 'text' },
  policy: { policyVersion: 'text', effectiveFrom: 'date' },
  resource: { category: 'text', mediaId: 'media', linkUrl: 'link' },
  announcement: { level: 'level', linkUrl: 'link' },
};
export const TYPES = Object.keys(DETAILS);
const CHECKS = {
  text: (v) => typeof v === 'string' && v.length <= 500, html: (v) => typeof v === 'string' && v.length <= 100_000, link: isWebLink, uuid: isUuid, media: isUuid,
  date: (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v)), level: (v) => ['info', 'important', 'emergency'].includes(v),
};
const cleanDetails = (type, details = {}) => {
  const clean = {};
  for (const [k, v] of Object.entries(details)) {
    const rule = Object.hasOwn(DETAILS[type], k) ? DETAILS[type][k].replace('!', '') : null;
    if (!rule) throw new HttpError(400, `"${k}" is not a field of ${type}`);
    if (v === null || v === '') continue;
    if (!CHECKS[rule](v)) throw new HttpError(400, `"${k}" is not valid`);
    clean[k] = rule === 'html' ? cleanHtml(v) : v;
  }
  return clean;
};

// Public address of each type on the website.
const FOLDERS = { page: '', programme: '/programmes', news: '/news', event: '/events', story: '/stories', leader: '/leadership', faq: '/faqs', policy: '/policies', resource: '/resources', announcement: '/announcements' };
export const pathOf = (c) => (c.type === 'page' && c.slug === 'home' ? '/' : `${FOLDERS[c.type]}/${c.slug}`);
const slugify = (s) => s.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80).replace(/-+$/, '');

const stateOf = (w, now = new Date()) => {
  if (w.archived_at) return 'archived';
  if (w.expires_at && w.expires_at <= now) return 'expired';
  if (w.live_version_id || (w.scheduled_for && w.scheduled_for <= now)) return 'published';
  return w.scheduled_for ? 'scheduled' : 'draft';
};

const versionRow = (type, body) => {
  const row = pick(body, ['title', 'summary', 'coverMediaId', 'seoTitle', 'seoDescription', 'noIndex']);
  if (body.body !== undefined) row.body = cleanHtml(body.body);
  if (body.details !== undefined) row.details = cleanDetails(type, body.details);
  return row;
};
const searchable = (v) => [v.title, v.summary, plainText(v.body), ...Object.values(v.details ?? {}).filter((d) => typeof d === 'string' && !isUuid(d)).map(plainText)].filter(Boolean).join(' ').slice(0, 200_000);
const write = (v) => ({ ...v, details: JSON.stringify(v.details ?? {}), search_text: searchable(v) });
const latest = (trx, id) => trx('web_content_versions').where({ content_id: id }).orderBy('version', 'desc').first();
const lock = async (trx, id) => found(await trx('web_content').where({ id }).forUpdate().first(), 'Content');

export const listContent = async (f) => {
  const q = db('web_content as w').joinRaw('JOIN LATERAL (SELECT * FROM web_content_versions WHERE content_id = w.id ORDER BY version DESC LIMIT 1) v ON true')
    .select('w.*', 'v.title', 'v.version', 'v.updated_at as edited_at', db.raw('v.released_at IS NULL AS has_draft'));
  if (f.type) q.where('w.type', f.type);
  if (f.search) q.whereILike('v.title', like(f.search));
  if (f.archived === 'true') q.whereNotNull('w.archived_at'); else q.whereNull('w.archived_at');
  const page = await paginate(q, f, ['w.type', 'w.sort_order', 'v.title', 'w.id']);
  return { ...page, data: page.data.map((w) => ({ ...w, status: stateOf(w), path: pathOf(w) })) };
};

export const getContent = async (id, conn = db) => {
  const w = found(await conn('web_content').where({ id }).first(), 'Content');
  const versions = await conn('web_content_versions as v').leftJoin('users as u', 'u.id', 'v.created_by').leftJoin('persons as p', 'p.id', 'u.person_id').where({ content_id: id })
    .orderBy('version', 'desc').select('v.id', 'v.version', 'v.title', 'v.released_at', 'v.created_at', conn.raw("p.first_name || ' ' || p.last_name as author"));
  const v = await latest(conn, id);
  return { ...v, ...w, status: stateOf(w), path: pathOf(w), version_id: v.id, has_draft: !v.released_at, versions };
};

export const createContent = (actor, body) => db.transaction(async (trx) => {
  const version = { ...versionRow(body.type, body) };
  const slug = body.slug || slugify(body.title);
  if (!slug) throw new HttpError(400, 'Give a web address (slug) made of letters, numbers and dashes');
  if (body.type === 'programme' && !body.programmeId) throw new HttpError(400, 'programmeId is required');
  if (await trx('web_content').where({ type: body.type, slug }).first()) throw new HttpError(409, 'Another item already uses this web address');
  const [w] = await trx('web_content').insert({
    type: body.type, slug, programme_id: body.type === 'programme' ? body.programmeId : null, sort_order: body.sortOrder ?? 0, created_by: actor.id,
  }).returning('*');
  await trx('web_content_versions').insert({ ...write(version), content_id: w.id, version: 1, created_by: actor.id });
  await audit(trx, actor, 'web_content.created', 'web_content', w.id, { after: { type: body.type, slug, title: body.title } });
  return getContent(w.id, trx);
});

// Changes go to a draft. The published version stays as it is until someone publishes the draft.
export const updateContent = (actor, id, body) => db.transaction(async (trx) => {
  const w = await lock(trx, id);
  if (w.archived_at) throw new HttpError(409, 'Restore this item before changing it');
  const v = await latest(trx, id);
  if (body.versionId && body.versionId !== v.id) throw new HttpError(409, 'Someone else has changed this since you opened it');
  const next = { title: v.title, summary: v.summary, body: v.body, cover_media_id: v.cover_media_id, seo_title: v.seo_title, seo_description: v.seo_description,
    no_index: v.no_index, details: v.details, ...versionRow(w.type, body) };
  if (v.released_at) await trx('web_content_versions').insert({ ...write(next), content_id: id, version: v.version + 1, created_by: actor.id });
  else await trx('web_content_versions').where({ id: v.id }).update(write(next));
  if (body.sortOrder !== undefined) await trx('web_content').where({ id }).update({ sort_order: body.sortOrder });
  await audit(trx, actor, 'web_content.edited', 'web_content', id, { before: { title: v.title, version: v.version }, after: { title: next.title, version: v.released_at ? v.version + 1 : v.version } });
  return getContent(id, trx);
});

// The address is live, so changing it needs the right to publish. Old links keep working.
export const changeSlug = (actor, id, slug) => db.transaction(async (trx) => {
  const w = await lock(trx, id);
  if (await trx('web_content').where({ type: w.type, slug }).whereNot({ id }).first()) throw new HttpError(409, 'Another item already uses this web address');
  if (slug === w.slug) return getContent(id, trx);
  const [from, to] = [pathOf(w), pathOf({ ...w, slug })];
  await trx('web_content').where({ id }).update({ slug });
  await trx('web_redirects').where({ from_path: to }).del();
  await trx('web_redirects').where({ to_path: from }).update({ to_path: to });
  if (w.live_version_id || w.scheduled_for) await trx('web_redirects').insert({ from_path: from, to_path: to, created_by: actor.id }).onConflict('from_path').merge();
  await audit(trx, actor, 'web_content.moved', 'web_content', id, { before: { path: from }, after: { path: to } });
  return getContent(id, trx);
});

const assertReady = async (trx, w, v) => {
  const d = v.details;
  const missing = Object.entries(DETAILS[w.type]).filter(([k, rule]) => rule.endsWith('!') && !d[k]).map(([k]) => ({ field: `details.${k}`, message: `${k} is required` }));
  if (!['programme', 'announcement', 'resource', 'leader'].includes(w.type) && !plainText(v.body) && !/<(img|iframe)/.test(v.body)) missing.push({ field: 'body', message: 'The text is empty' });
  const mediaIds = [v.cover_media_id, d.mediaId, d.prospectusMediaId].filter(Boolean);
  for (const m of mediaIds.length ? await trx('media_assets').whereIn('id', mediaIds) : []) {
    if (m.removed_at) missing.push({ field: 'media', message: `"${m.title}" has been removed from the media library` });
    if (m.shows_people && !m.consent_note) missing.push({ field: 'media', message: `"${m.title}" shows people. Record their consent first` });
    if (['photo', 'flyer', 'logo'].includes(m.kind) && !m.alt_text) missing.push({ field: 'media', message: `"${m.title}" needs a description for people who cannot see it` });
  }
  if (missing.length) throw new HttpError(400, 'This is not ready to publish', missing);
};

export const publish = (actor, id, { publishAt, expiresAt }) => db.transaction(async (trx) => {
  const w = await lock(trx, id);
  if (w.archived_at) throw new HttpError(409, 'Restore this item before publishing it');
  const v = await latest(trx, id);
  await assertReady(trx, w, v);
  const now = new Date();
  const when = publishAt ? new Date(publishAt) : now;
  if (expiresAt && new Date(expiresAt) <= when) throw new HttpError(400, 'The end date must be after the publishing date');
  const current = w.scheduled_for && w.scheduled_for <= now ? w.scheduled_version_id : w.live_version_id;
  const patch = when > now ? { live_version_id: current, scheduled_version_id: v.id, scheduled_for: when } : { live_version_id: v.id, scheduled_version_id: null, scheduled_for: null };
  await trx('web_content').where({ id }).update({ ...patch, ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}) });
  await trx('web_content_versions').where({ id: v.id }).update({ released_at: when });
  await audit(trx, actor, when > now ? 'web_content.scheduled' : 'web_content.published', 'web_content', id, { after: { version: v.version, when, expiresAt } });
  return getContent(id, trx);
});

export const unpublish = (actor, id) => db.transaction(async (trx) => {
  const w = await lock(trx, id);
  if (stateOf(w) === 'draft') throw new HttpError(409, 'This is not published');
  await trx('web_content').where({ id }).update({ live_version_id: null, scheduled_version_id: null, scheduled_for: null, expires_at: null });
  await audit(trx, actor, 'web_content.unpublished', 'web_content', id);
  return getContent(id, trx);
});
export const setArchived = (actor, id, archived) => db.transaction(async (trx) => {
  await lock(trx, id);
  // Restoring brings back a draft, not a page that is suddenly public again.
  await trx('web_content').where({ id }).update({ archived_at: archived ? trx.fn.now() : null, live_version_id: null, scheduled_version_id: null, scheduled_for: null });
  await audit(trx, actor, archived ? 'web_content.archived' : 'web_content.restored', 'web_content', id);
  return getContent(id, trx);
});
export const restoreVersion = async (actor, id, versionId) => {
  const v = found(await db('web_content_versions').where({ id: versionId, content_id: id }).first(), 'Version');
  return updateContent(actor, id, { title: v.title, summary: v.summary, body: v.body, coverMediaId: v.cover_media_id, seoTitle: v.seo_title, seoDescription: v.seo_description, noIndex: v.no_index, details: v.details });
};

// ---- Media library ----

const mediaView = (m) => m && !m.removed_at ? { id: m.id, kind: m.kind, title: m.title, altText: m.alt_text, url: m.video_url ?? publicUrl(m.file_id) } : null;
export const listMedia = async (f) => {
  const q = db('media_assets as m').leftJoin('files as f', 'f.id', 'm.file_id').whereNull('m.removed_at').select('m.*', 'f.mime_type', 'f.size_bytes');
  if (f.kind) q.where('m.kind', f.kind);
  if (f.search) q.whereILike('m.title', like(f.search));
  const page = await paginate(q, f, [{ column: 'm.created_at', order: 'desc' }, 'm.id']);
  return { ...page, data: page.data.map((m) => ({ ...m, url: mediaView(m).url })) };
};
const MEDIA_KEYS = ['title', 'altText', 'consentNote'];
export const addMedia = (actor, body, file) => db.transaction(async (trx) => {
  if (Boolean(file) === Boolean(body.videoUrl)) throw new HttpError(400, 'Send either a file or a video link');
  const saved = file && await saveFile(trx, file, actor.id, { imagesOnly: ['logo', 'photo'].includes(body.kind) });
  const [m] = await trx('media_assets').insert({
    ...pick(body, [...MEDIA_KEYS, 'kind']), shows_people: body.showsPeople === true || body.showsPeople === 'true', file_id: saved?.id ?? null, video_url: body.videoUrl || null, created_by: actor.id,
  }).returning('*');
  await audit(trx, actor, 'media.added', 'media_asset', m.id, { after: { kind: m.kind, title: m.title } });
  return { ...m, url: mediaView(m).url };
});
export const updateMedia = (actor, id, body) => db.transaction(async (trx) => {
  const before = found(await trx('media_assets').where({ id }).whereNull('removed_at').forUpdate().first(), 'Media');
  const patch = pick(body, [...MEDIA_KEYS, 'showsPeople']);
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  const [m] = await trx('media_assets').where({ id }).update(patch).returning('*');
  await audit(trx, actor, 'media.updated', 'media_asset', id, { before, after: m });
  return { ...m, url: mediaView(m).url };
});
// The file itself is deleted, so that its link stops working, for example when someone withdraws consent to a photo.
export const removeMedia = (actor, id) => db.transaction(async (trx) => {
  const m = found(await trx('media_assets').where({ id }).whereNull('removed_at').forUpdate().first(), 'Media');
  const url = m.file_id ? publicUrl(m.file_id) : m.video_url;
  const used = await trx('web_live').where((q) => q.where({ cover_media_id: id }).orWhereRaw("details->>'mediaId' = ?", [id]).orWhereRaw("details->>'prospectusMediaId' = ?", [id])
    .orWhereILike('body', like(m.file_id ?? m.video_url))).select('title', 'type', 'slug');
  if (used.length) throw new HttpError(409, 'This is used on published pages. Change them first', used.map((u) => ({ field: pathOf(u), message: u.title })));
  await trx('website_settings').where({ prospectus_media_id: id }).update({ prospectus_media_id: null });
  await trx('media_assets').where({ id }).update({ removed_at: trx.fn.now(), file_id: null, video_url: null });
  if (m.file_id) await trx('files').where({ id: m.file_id }).del();
  await audit(trx, actor, 'media.removed', 'media_asset', id, { before: { title: m.title, url } });
});

// ---- Site details, redirects, accreditation ----

export const siteSettings = async (conn = db) => {
  const s = await conn('website_settings').first();
  return { whatsappNumber: s.whatsapp_number, admissionsEmail: s.admissions_email, socialLinks: s.social_links, navigation: s.navigation, prospectusMediaId: s.prospectus_media_id };
};
export const updateSettings = (actor, body) => db.transaction(async (trx) => {
  const before = await siteSettings(trx);
  const patch = pick(body, ['whatsappNumber', 'admissionsEmail', 'prospectusMediaId']);
  if (body.socialLinks) {
    if (Object.values(body.socialLinks).some((v) => !/^https:\/\//.test(v) || !isWebLink(v))) throw new HttpError(400, 'Social links must start with https://');
    patch.social_links = JSON.stringify(body.socialLinks);
  }
  if (body.navigation) {
    if (body.navigation.some((i) => typeof i?.label !== 'string' || !i.label.trim() || !isWebLink(i.url))) throw new HttpError(400, 'Each menu item needs a label and a web address');
    patch.navigation = JSON.stringify(body.navigation.map(({ label, url }) => ({ label, url })));
  }
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  await trx('website_settings').update({ ...patch, updated_at: trx.fn.now() });
  const after = await siteSettings(trx);
  await audit(trx, actor, 'website.settings_updated', 'website_settings', null, { before, after });
  return after;
});

export const requestAccreditation = (actor, { text, evidence }) => db.transaction(async (trx) => {
  const i = await trx('institution').first('id');
  return requestApproval(trx, actor, { kind: 'web.accreditation', entityType: 'institution', entityId: i.id, reason: evidence, payload: { text } });
});
registerApproval('web.accreditation', {
  permission: 'approve.public_claim',
  apply: async (trx, r) => { await trx('institution').where({ id: r.entity_id }).update({ accreditation_text: r.payload.text || null, accreditation_verified_at: r.payload.text ? trx.fn.now() : null }); },
});

export const listRedirects = () => db('web_redirects').orderBy('from_path').select('from_path', 'to_path', 'permanent', 'created_at');
export const saveRedirect = (actor, { fromPath, toPath, permanent = true }) => db.transaction(async (trx) => {
  if (!isWebLink(toPath)) throw new HttpError(400, 'toPath must be a web address');
  if (await trx('web_redirects').where({ from_path: toPath, to_path: fromPath }).first()) throw new HttpError(409, 'These two addresses would redirect to each other');
  await trx('web_redirects').insert({ from_path: fromPath, to_path: toPath, permanent, created_by: actor.id }).onConflict('from_path').merge();
  await audit(trx, actor, 'web_redirect.saved', 'web_redirect', fromPath, { after: { toPath, permanent } });
});
export const removeRedirect = (actor, fromPath) => db.transaction(async (trx) => {
  if (!(await trx('web_redirects').where({ from_path: fromPath }).del())) throw new HttpError(404, 'Redirect not found');
  await audit(trx, actor, 'web_redirect.removed', 'web_redirect', fromPath);
});

// ---- What the public sees ----

const cards = async (rows, conn = db) => {
  const ids = rows.flatMap((r) => [r.cover_media_id, r.details.mediaId, r.details.prospectusMediaId]).filter(Boolean);
  const media = new Map((ids.length ? await conn('media_assets').whereIn('id', ids) : []).map((m) => [m.id, m]));
  return rows.map((r) => {
    const { consentNote, mediaId, prospectusMediaId, ...details } = r.details; // the consent note is for staff
    return {
      id: r.id, type: r.type, slug: r.slug, path: pathOf(r), title: r.title, summary: r.summary, cover: mediaView(media.get(r.cover_media_id)), file: mediaView(media.get(mediaId ?? prospectusMediaId)),
      details, publishedAt: r.published_at, programmeId: r.programme_id ?? undefined,
    };
  });
};
const full = async (r, conn = db) => ({
  ...(await cards([r], conn))[0], body: r.body,
  seo: { title: r.seo_title || r.title, description: r.seo_description || r.summary || r.search_text?.slice(0, 160) || '', noIndex: r.no_index },
});

export const publicList = async (type, f) => {
  const q = db('web_live').where({ type }).select('*');
  const order = { news: [{ column: 'published_at', order: 'desc' }], event: [{ column: db.raw("details->>'startsAt'"), order: f.when === 'past' ? 'desc' : 'asc' }] }[type] ?? ['sort_order', 'title'];
  if (f.category) q.whereRaw("details->>'category' = ?", [f.category]);
  if (type === 'event') q.whereRaw(`coalesce((details->>'endsAt')::timestamptz, (details->>'startsAt')::timestamptz + interval '12 hours') ${f.when === 'past' ? '<' : '>='} now()`);
  const page = await paginate(q, f, [...order, 'id']);
  // FAQs are read on one page, so their answers come with the list.
  const items = await cards(page.data);
  return { ...page, data: type === 'faq' ? items.map((c, i) => ({ ...c, body: page.data[i].body })) : items };
};
export const publicItem = async (type, slug) => {
  const r = await db('web_live').where({ type, slug }).first();
  if (r) return full(r);
  const moved = await db('web_redirects').where({ from_path: pathOf({ type, slug }) }).first('to_path');
  throw new HttpError(404, 'Page not found', moved && { redirectTo: moved.to_path });
};

const intakesFor = (programmeId) => db('intakes as i').join('campuses as c', 'c.id', 'i.campus_id').where({ 'i.programme_id': programmeId, 'i.status': 'open' }).where('i.applications_close_at', '>', db.fn.now())
  .orderBy('i.starts_on').select('i.id', 'i.name', 'i.starts_on', 'i.applications_open_at', 'i.applications_close_at', 'i.delivery_modes', 'i.application_fee', 'i.currency', 'c.name as campus', db.raw('i.applications_open_at <= now() AS open_now'));
const PROGRAMME = ['p.id', 'p.code', 'p.name', 'p.award_level', 'p.duration_text', 'p.entry_requirements_text', 'd.name as department'];
const programmeQuery = () => db('programmes as p').leftJoin('departments as d', 'd.id', 'p.department_id').where('p.status', 'active').select(PROGRAMME);

export const publicProgrammes = async (f) => {
  const q = programmeQuery().join('web_live as w', 'w.programme_id', 'p.id').select('w.slug', 'w.summary', 'w.cover_media_id', 'w.title', 'w.id as content_id', 'w.details', 'w.type', 'w.published_at');
  if (f.awardLevel) q.where('p.award_level', f.awardLevel);
  if (f.search) q.where((w) => w.whereILike('p.name', like(f.search)).orWhereILike('w.search_text', like(f.search)));
  if (f.campusId || f.deliveryMode) {
    q.whereExists(db('intakes as i').whereRaw('i.programme_id = p.id').where('i.status', 'open').where('i.applications_close_at', '>', db.fn.now())
      .modify((x) => { if (f.campusId) x.where('i.campus_id', f.campusId); if (f.deliveryMode) x.whereRaw('? = ANY(i.delivery_modes)', [f.deliveryMode]); }));
  }
  const page = await paginate(q, f, ['p.name', 'p.id']);
  const media = await cards(page.data);
  return { ...page, data: page.data.map((r, i) => ({
    id: r.id, code: r.code, name: r.name, awardLevel: r.award_level, duration: r.duration_text, department: r.department, slug: r.slug, path: media[i].path, summary: r.summary, cover: media[i].cover,
  })) };
};
// Facts come from the academic catalogue, so the website cannot disagree with the registry.
export const publicProgramme = async (slug) => {
  const page = await publicItem('programme', slug);
  const p = await programmeQuery().where('p.id', page.programmeId).first();
  const curriculum = await db('curriculum_versions').where({ programme_id: p.id, status: 'approved' }).orderBy('version', 'desc').first('id');
  const modules = curriculum ? await db('curriculum_courses as cc').join('courses as c', 'c.id', 'cc.course_id').where('cc.curriculum_version_id', curriculum.id)
    .orderBy(['cc.stage', 'cc.term_number', 'c.code']).select('c.code', 'c.title', 'c.description', 'cc.credits', 'cc.stage', 'cc.term_number', 'cc.is_core') : [];
  return { ...page, programme: p, modules, intakes: await intakesFor(p.id) };
};

export const publicSite = async () => {
  const i = await db('institution').first();
  const { prospectusMediaId, ...s } = await siteSettings();
  const prospectus = prospectusMediaId && await db('media_assets').where({ id: prospectusMediaId }).first();
  const wa = (number) => number && `https://wa.me/${number.replace(/\D/g, '')}`;
  const campuses = await db('campuses').where({ status: 'active' }).orderBy('name').select('id', 'name', 'address', 'phone', 'email', 'whatsapp', 'map_url');
  return {
    name: i.name, tagline: i.target_line, logo: i.logo, address: i.address, phone: i.phone_number, email: i.email, country: i.country,
    accreditation: i.accreditation_verified_at ? i.accreditation_text : null,
    ...s, whatsappLink: wa(s.whatsappNumber), prospectus: mediaView(prospectus),
    campuses: campuses.map(({ map_url: mapUrl, ...c }) => ({ ...c, mapUrl, whatsappLink: wa(c.whatsapp) })), // only campuses management has confirmed
    announcements: await cards(await db('web_live').where({ type: 'announcement' }).orderBy('published_at', 'desc').limit(5)),
  };
};

export const search = async (text, f) => {
  const q = db('web_live').whereRaw("to_tsvector('english', search_text) @@ websearch_to_tsquery('english', ?)", [text]).where({ no_index: false }).select('*');
  const page = await paginate(q, f, [{ column: db.raw("ts_rank(to_tsvector('english', search_text), websearch_to_tsquery('english', ?))", [text]), order: 'desc' }, 'id']);
  return { ...page, data: await cards(page.data) };
};
export const sitemap = async () => {
  const base = (process.env.WEBSITE_URL || 'http://localhost:3000').replace(/\/$/, '');
  const rows = await db('web_live').where({ no_index: false }).whereNotIn('type', ['announcement', 'leader']).orderBy(['type', 'slug']).select('type', 'slug', 'published_at');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows.map((r) =>
    `<url><loc>${base}${pathOf(r)}</loc><lastmod>${r.published_at.toISOString()}</lastmod></url>`).join('\n')}\n</urlset>`;
};

// A link that shows the draft to someone without an account for a day.
export const previewToken = async (actor, id) => {
  found(await db('web_content').where({ id }).first('id'), 'Content');
  return jwt.sign({ content: id }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '24h', audience: 'preview' });
};
export const preview = async (token) => {
  let content;
  try { ({ content } = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'], audience: 'preview' })); } catch { throw new HttpError(404, 'This preview link has expired'); }
  const w = found(await db('web_content').where({ id: content }).first(), 'Content');
  return { ...(await full({ ...(await latest(db, content)), ...w })), preview: true };
};

// ---- Analytics ----

export const recordEvents = (events) => db('web_events').insert(events.map((e) => ({
  type: e.type, path: e.path.split(/[?#]/)[0], programme_id: e.programmeId ?? null, metric: e.metric ?? null, value: e.value ?? null,
  utm_source: e.utm?.source ?? null, utm_medium: e.utm?.medium ?? null, utm_campaign: e.utm?.campaign ?? null, referrer_host: e.referrerHost ?? null, device: e.device ?? null,
  visit_id: e.consent === true ? e.visitId ?? null : null,
})));

export const analytics = async ({ from, to }) => {
  const range = (q, col) => { if (from) q.where(col, '>=', from); if (to) q.whereRaw('?? < ?::date + 1', [col, to]); return q; };
  const ev = (types) => range(db('web_events').whereIn('type', types), 'occurred_at');
  const top = (q, col) => q.whereNotNull(col).groupBy(col).select(`${col} as name`).count({ count: '*' }).orderBy('count', 'desc').limit(20);
  const [totals, pages, sources, campaigns, devices, programmes, vitals, enquiries] = await Promise.all([
    range(db('web_events').whereNot('type', 'web_vital'), 'occurred_at').groupBy('type').select('type as name').count({ count: '*' }),
    top(ev(['page_view', 'programme_view']), 'path'),
    top(ev(['page_view', 'programme_view']), 'utm_source'),
    top(ev(['page_view', 'programme_view']), 'utm_campaign'),
    top(ev(['page_view', 'programme_view']), 'device'),
    range(db('web_events as e').join('programmes as p', 'p.id', 'e.programme_id'), 'e.occurred_at').groupBy('p.id', 'p.name').select('p.id', 'p.name')
      .select(db.raw("count(*) FILTER (WHERE e.type = 'programme_view') AS views"), db.raw("count(*) FILTER (WHERE e.type = 'apply_click') AS apply_clicks")).orderBy('views', 'desc').limit(50),
    ev(['web_vital']).groupBy('metric').select('metric as name').select(db.raw('percentile_cont(0.75) WITHIN GROUP (ORDER BY value)::float AS p75')).count({ samples: '*' }),
    range(db('leads').whereNull('merged_into'), 'created_at').groupBy('source').select('source as name').count({ enquiries: '*' })
      .select(db.raw("count(*) FILTER (WHERE application_id IS NOT NULL) AS applications"), db.raw("count(*) FILTER (WHERE stage = 'registered') AS registered")),
  ]);
  return { generatedAt: new Date(), from: from ?? null, to: to ?? null, totals, pages, sources, campaigns, devices, programmes, vitals, enquiries };
};
