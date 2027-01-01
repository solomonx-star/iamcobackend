import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { api, at, db, expectOk, makeIntake, makeUser, resetDb } from './helpers.js';

let editor; let principal;
const site = api();
const PNG = Buffer.from('89504e470d0a1a0a00', 'hex');
const make = async (body) => expectOk(await api(editor).post('/website/content', body));
const publish = (c, body = {}) => api(editor).post(`/website/content/${c.id}/publish`, body);

beforeAll(async () => {
  await resetDb();
  editor = await makeUser({ role: 'communications_officer' });
  principal = await makeUser({ role: 'principal' });
});
afterAll(() => db.destroy());

describe('content', () => {
  it('shows nothing until it is published, and keeps the live text while a change is drafted', async () => {
    const c = await make({ type: 'news', title: 'New Lab Opens!', body: '<p onclick="x()">Hello</p><script>alert(1)</script><a href="javascript:x">l</a>' });
    expect(c).toMatchObject({ slug: 'new-lab-opens', status: 'draft', path: '/news/new-lab-opens' });
    expect(c.body).toBe('<p>Hello</p><a href>l</a>');
    expect((await site.get('/public/news/new-lab-opens')).status).toBe(404);
    expectOk(await publish(c));
    expect((await site.get('/public/news/new-lab-opens')).body.data).toMatchObject({ title: 'New Lab Opens!', body: '<p>Hello</p><a href>l</a>' });

    const edited = expectOk(await api(editor).patch(`/website/content/${c.id}`, { title: 'Lab open' }));
    expect(edited).toMatchObject({ version: 2, hasDraft: true, status: 'published' });
    expect((await site.get('/public/news/new-lab-opens')).body.data.title).toBe('New Lab Opens!');
    expect((await api(editor).patch(`/website/content/${c.id}`, { title: 'x', versionId: c.versionId })).status).toBe(409);
    const { token } = expectOk(await api(editor).post(`/website/content/${c.id}/preview-link`));
    expect((await site.get(`/public/preview/${token}`)).body.data.title).toBe('Lab open');
    expect((await api({ token }).get('/auth/me')).status).toBe(401);
  });

  it('publishes a change by the clock and stops at the end date', async () => {
    const c = await make({ type: 'faq', title: 'Old question', body: '<p>Answer</p>' });
    expectOk(await publish(c));
    expectOk(await api(editor).patch(`/website/content/${c.id}`, { title: 'New question' }));
    expectOk(await publish(c, { publishAt: at(1), expiresAt: at(3) }));
    const titles = async () => (await site.get('/public/faqs')).body.data.map((x) => x.title);
    expect(await titles()).toEqual(['Old question']);
    await db('web_content').where({ id: c.id }).update({ scheduled_for: at(-1) });
    expect(await titles()).toEqual(['New question']);
    await db('web_content').where({ id: c.id }).update({ expires_at: at(-0.5) });
    expect(await titles()).toEqual([]);
  });

  it('redirects old addresses', async () => {
    const c = await make({ type: 'page', title: 'Our story', body: '<p>x</p>' });
    expectOk(await publish(c));
    expectOk(await api(editor).put(`/website/content/${c.id}/slug`, { slug: 'history' }));
    expect((await site.get('/public/pages/our-story')).body.errors).toEqual({ redirectTo: '/history' });
    expect((await site.get('/public/pages/history')).status).toBe(200);
  });

  it('refuses to publish what is incomplete, and leaves empty standard pages private', async () => {
    const e = await make({ type: 'event', title: 'Open day', body: '<p>Come</p>', details: { location: 'Hall' } });
    expect((await publish(e)).body.errors[0].field).toBe('details.startsAt');
    expectOk(await api(editor).patch(`/website/content/${e.id}`, { details: { location: 'Hall', startsAt: at(2) } }));
    expectOk(await publish(e));
    expect((await site.get('/public/events')).body.total).toBe(1);
    expect((await site.get('/public/events?when=past')).body.total).toBe(0);
    expect((await site.get('/public/pages/privacy-notice')).status).toBe(404);
    const about = (await api(editor).get('/website/content?type=page&search=About')).body.data[0];
    expect((await publish(about)).status).toBe(400);
  });

  it('archives and restores as a draft', async () => {
    const c = await make({ type: 'news', title: 'Temporary', body: '<p>x</p>' });
    expectOk(await publish(c));
    expectOk(await api(editor).post(`/website/content/${c.id}/archive`));
    expect((await site.get('/public/news/temporary')).status).toBe(404);
    expect(expectOk(await api(editor).post(`/website/content/${c.id}/restore`)).status).toBe('draft');
  });

  it('builds programme pages from the catalogue', async () => {
    const { programme, intake } = await makeIntake({ fee: 50 });
    const c = await make({ type: 'programme', title: programme.name, programmeId: programme.id, summary: 'Learn accounting', details: { careerPathways: '<p>Accountant</p>' } });
    expectOk(await publish(c));
    const p = (await site.get(`/public/programmes/${c.slug}`)).body.data;
    expect(p.modules).toHaveLength(2);
    expect(p.intakes[0]).toMatchObject({ id: intake.id, applicationFee: 50, openNow: true });
    expect((await site.get('/public/programmes?search=accounting')).body.total).toBe(1);
    expect((await site.get('/public/search?q=accountants')).body.data[0].path).toBe(c.path);
    expect((await site.get('/public/sitemap.xml')).text).toContain(c.path);
    await db('programmes').where({ id: programme.id }).update({ status: 'paused' });
    expect((await site.get(`/public/programmes/${c.slug}`)).status).toBe(404);
  });
});

describe('media and public claims', () => {
  it('needs a description and consent before a photo goes public, and deletes it on removal', async () => {
    const add = await api(editor).post('/website/media').field('kind', 'photo').field('title', 'Students').field('showsPeople', 'true').attach('file', PNG, 'a.png');
    const m = expectOk(add);
    const c = await make({ type: 'news', title: 'Photo story', body: '<p>x</p>', coverMediaId: m.id });
    expect((await publish(c)).body.errors).toHaveLength(2);
    expectOk(await api(editor).patch(`/website/media/${m.id}`, { altText: 'Students in a lab', consentNote: 'Signed forms, 5 Jan' }));
    expectOk(await publish(c));
    const { cover } = (await site.get('/public/news/photo-story')).body.data;
    expect(cover).not.toHaveProperty('consentNote');
    const path = new URL(cover.url, 'http://x').pathname.replace('/api/v1', '');
    expect((await site.get(path)).status).toBe(200);
    expect((await api(editor).delete(`/website/media/${m.id}`)).status).toBe(409);
    await api(editor).post(`/website/content/${c.id}/unpublish`);
    expectOk(await api(editor).delete(`/website/media/${m.id}`));
    expect((await site.get(path)).status).toBe(404);
  });

  it('shows accreditation only after management confirms it, and only confirmed campuses', async () => {
    const r = expectOk(await api(editor).post('/website/accreditation', { text: 'Accredited by X', evidence: 'Letter 12' }));
    expect((await site.get('/public/site')).body.data.accreditation).toBeNull();
    expect((await site.get('/institution')).body.data.accreditationText).toBeNull();
    expectOk(await api(principal).post(`/approvals/${r.id}/decision`, { approve: true }));
    const { data } = (await site.get('/public/site')).body;
    expect(data.accreditation).toBe('Accredited by X');
    expect(data.campuses.map((c) => c.name)).toEqual(['Tengbeh Town / Main Campus']); // made active by the programme test
  });

  it('validates site details', async () => {
    expect((await api(editor).put('/website/settings', { socialLinks: { facebook: 'javascript:alert(1)' } })).status).toBe(400);
    expectOk(await api(editor).put('/website/settings', { whatsappNumber: '+232 79 000000', socialLinks: { facebook: 'https://facebook.com/x' } }));
    expect((await site.get('/public/site')).body.data.whatsappLink).toBe('https://wa.me/23279000000');
    expect((await api(await makeUser({ role: 'registrar' })).put('/website/settings', {})).status).toBe(403);
  });
});

describe('analytics', () => {
  it('counts visits without keeping who visited', async () => {
    const visitId = '5f0c8a52-6b0e-4d5e-9d5a-0d4a4c0b7a11';
    const events = [{ type: 'page_view', path: '/?email=a@b.c', visitId, device: 'mobile', utm: { source: 'facebook' } }, { type: 'web_vital', path: '/', metric: 'LCP', value: 2100 }];
    expect((await site.post('/public/events', { events })).status).toBe(202);
    expect((await site.post('/public/events', { events: [{ type: 'hack', path: '/' }] })).status).toBe(400);
    expect(await db('web_events').where({ type: 'page_view' }).first()).toMatchObject({ path: '/', visit_id: null });
    const a = expectOk(await api(editor).get('/website/analytics'));
    expect(a.sources).toEqual([{ name: 'facebook', count: 1 }]);
    expect(a.vitals[0]).toMatchObject({ name: 'LCP', p75: 2100 });
  });
});
