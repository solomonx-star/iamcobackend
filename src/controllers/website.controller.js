import HttpError from '../utils/httpError.js';
import { out, outAll } from '../utils/rows.js';
import * as s from '../services/website.service.js';

const page = (p) => ({ ...p, data: outAll(p.data) });
const content = (c) => ({ ...out(c), versions: outAll(c.versions) });
const PUBLIC = (res) => res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');

export const list = async (req, res) => res.json(page(await s.listContent(req.query)));
export const get = async (req, res) => res.json({ data: content(await s.getContent(req.params.id)) });
export const create = async (req, res) => res.status(201).json({ data: content(await s.createContent(req.user, req.body)) });
export const update = async (req, res) => res.json({ data: content(await s.updateContent(req.user, req.params.id, req.body)) });
export const slug = async (req, res) => res.json({ data: content(await s.changeSlug(req.user, req.params.id, req.body.slug)) });
export const publish = async (req, res) => res.json({ data: content(await s.publish(req.user, req.params.id, req.body ?? {})) });
export const unpublish = async (req, res) => res.json({ data: content(await s.unpublish(req.user, req.params.id)) });
export const archive = async (req, res) => res.json({ data: content(await s.setArchived(req.user, req.params.id, true)) });
export const restore = async (req, res) => res.json({ data: content(await s.setArchived(req.user, req.params.id, false)) });
export const restoreVersion = async (req, res) => res.json({ data: content(await s.restoreVersion(req.user, req.params.id, req.params.versionId)) });
export const previewLink = async (req, res) => res.json({ data: { token: await s.previewToken(req.user, req.params.id) } });

export const listMedia = async (req, res) => res.json(page(await s.listMedia(req.query)));
export const addMedia = async (req, res) => res.status(201).json({ data: out(await s.addMedia(req.user, req.body, req.file)) });
export const updateMedia = async (req, res) => res.json({ data: out(await s.updateMedia(req.user, req.params.id, req.body)) });
export const removeMedia = async (req, res) => { await s.removeMedia(req.user, req.params.id); res.json({ message: 'Removed from the media library' }); };

export const settings = async (req, res) => res.json({ data: await s.siteSettings() });
export const updateSettings = async (req, res) => res.json({ data: await s.updateSettings(req.user, req.body) });
export const accreditation = async (req, res) => res.status(202).json({ message: 'Sent to management to confirm', data: out(await s.requestAccreditation(req.user, req.body)) });
export const redirects = async (req, res) => res.json({ data: outAll(await s.listRedirects()) });
export const saveRedirect = async (req, res) => { await s.saveRedirect(req.user, req.body); res.json({ message: 'Redirect saved' }); };
export const removeRedirect = async (req, res) => { await s.removeRedirect(req.user, String(req.query.fromPath ?? '')); res.json({ message: 'Redirect removed' }); };
export const analytics = async (req, res) => res.json({ data: await s.analytics(req.query) });

// ---- Public ----

const TYPE_OF = { pages: 'page', news: 'news', events: 'event', stories: 'story', leadership: 'leader', faqs: 'faq', policies: 'policy', resources: 'resource', announcements: 'announcement' };
const typeOf = (req) => {
  if (!Object.hasOwn(TYPE_OF, req.params.collection)) throw new HttpError(404, 'Not found');
  return TYPE_OF[req.params.collection];
};
export const site = async (req, res) => PUBLIC(res).json({ data: await s.publicSite() });
export const programmes = async (req, res) => PUBLIC(res).json(await s.publicProgrammes(req.query));
export const programme = async (req, res) => {
  const { programme: p, modules, intakes, ...rest } = await s.publicProgramme(req.params.slug);
  PUBLIC(res).json({ data: { ...rest, programme: out(p), modules: outAll(modules), intakes: outAll(intakes) } });
};
export const collection = async (req, res) => PUBLIC(res).json(await s.publicList(typeOf(req), req.query));
export const item = async (req, res) => PUBLIC(res).json({ data: await s.publicItem(typeOf(req), req.params.slug) });
export const search = async (req, res) => {
  const q = String(req.query.q ?? '').trim().slice(0, 200);
  if (!q) throw new HttpError(400, 'Type something to search for');
  res.json(await s.search(q, req.query));
};
export const publicRedirects = async (req, res) => PUBLIC(res).json({ data: outAll(await s.listRedirects()) });
export const sitemap = async (req, res) => PUBLIC(res).type('application/xml').send(await s.sitemap());
export const preview = async (req, res) => res.set('Cache-Control', 'private, no-store').json({ data: await s.preview(req.params.token) });
export const events = async (req, res) => { await s.recordEvents(req.body.events); res.status(202).json({ message: 'Recorded' }); };
