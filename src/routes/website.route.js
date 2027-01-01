import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { body, query } from 'express-validator';
import * as c from '../controllers/website.controller.js';
import * as leads from '../controllers/lead.controller.js';
import * as support from '../controllers/support.controller.js';
import auth, { requireGlobalPermission as global } from '../middlewares/auth.js';
import { upload } from '../middlewares/upload.js';
import { TYPES } from '../services/website.service.js';
import { bool, check, ids, list, oneOf, optDateTime, optList, optText, optUuid, text } from '../validators/common.js';
import { enquiryRules } from './lead.route.js';
import { complaintRules } from './support.route.js';

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const slug = (b) => b.isString().isLength({ max: 120 }).matches(SLUG).withMessage('Use lower-case letters, numbers and dashes');
const path = (f) => body(f).isString().isLength({ max: 500 }).matches(/^\/[^\s]*$/).withMessage(`${f} must start with /`);
const contentFields = [optText('summary', 1000), body('body').optional().isString().isLength({ max: 500_000 }).withMessage('body must be text'), optUuid('coverMediaId'),
  optText('seoTitle', 200), optText('seoDescription', 400), bool('noIndex').optional(), body('details').optional().isObject().withMessage('details must be an object'),
  body('sortOrder').optional().isInt({ min: 0, max: 100_000 }).withMessage('sortOrder must be a whole number').toInt()];
const day = (f) => query(f).optional().isDate({ format: 'YYYY-MM-DD', strictMode: true }).withMessage(`${f} must be a date (YYYY-MM-DD)`);
export const dateRange = check(day('from'), day('to'));

// Staff side: /api/v1/website
export const websiteRoutes = Router();
const edit = [auth, global('web.edit')];
const publish = [auth, global('web.publish')];
websiteRoutes.get('/content', edit, check(query('type').optional().isIn(TYPES)), c.list);
websiteRoutes.post('/content', edit, check(oneOf('type', TYPES), text('title', 300), slug(body('slug').optional()), optUuid('programmeId'), ...contentFields), c.create);
websiteRoutes.get('/content/:id', edit, ids('id'), c.get);
websiteRoutes.patch('/content/:id', edit, ids('id'), check(text('title', 300).optional(), optUuid('versionId'), ...contentFields), c.update);
websiteRoutes.post('/content/:id/preview-link', edit, ids('id'), c.previewLink);
websiteRoutes.post('/content/:id/versions/:versionId/restore', edit, ids('id', 'versionId'), c.restoreVersion);
websiteRoutes.put('/content/:id/slug', publish, ids('id'), check(slug(body('slug'))), c.slug);
websiteRoutes.post('/content/:id/publish', publish, ids('id'), check(optDateTime('publishAt'), optDateTime('expiresAt')), c.publish);
websiteRoutes.post('/content/:id/unpublish', publish, ids('id'), c.unpublish);
websiteRoutes.post('/content/:id/archive', publish, ids('id'), c.archive);
websiteRoutes.post('/content/:id/restore', publish, ids('id'), c.restore);

websiteRoutes.get('/media', edit, c.listMedia);
websiteRoutes.post('/media', edit, upload.single('file'), check(oneOf('kind', ['logo', 'photo', 'flyer', 'video', 'prospectus', 'form', 'document']), text('title', 200), optText('altText', 500),
  optText('consentNote', 1000), body('videoUrl').optional({ values: 'falsy' }).matches(/^https:\/\/\S+$/).withMessage('videoUrl must start with https://')), c.addMedia);
websiteRoutes.patch('/media/:id', edit, ids('id'), check(text('title', 200).optional(), optText('altText', 500), optText('consentNote', 1000), bool('showsPeople').optional()), c.updateMedia);
websiteRoutes.delete('/media/:id', publish, ids('id'), c.removeMedia);

websiteRoutes.get('/settings', edit, c.settings);
websiteRoutes.put('/settings', publish, check(
  body('whatsappNumber').optional({ values: 'null' }).matches(/^\+[\d ]{8,20}$/).withMessage('whatsappNumber must start with + and the country code'),
  body('admissionsEmail').optional({ values: 'null' }).isEmail().withMessage('Valid email required'), body('socialLinks').optional().isObject().withMessage('socialLinks must be an object'),
  optList('navigation', 30), optUuid('prospectusMediaId')), c.updateSettings);
websiteRoutes.post('/accreditation', publish, check(body('text').isString().trim().isLength({ max: 1000 }).withMessage('text is required'), text('evidence')), c.accreditation);
websiteRoutes.get('/redirects', edit, c.redirects);
websiteRoutes.put('/redirects', publish, check(path('fromPath'), text('toPath', 2000), bool('permanent').optional()), c.saveRedirect);
websiteRoutes.delete('/redirects', publish, c.removeRedirect);
websiteRoutes.get('/analytics', auth, global('web.analytics'), dateRange, c.analytics);

// Public side: /api/v1/public. No sign-in.
const limited = (limit) => rateLimit({ windowMs: 15 * 60 * 1000, limit: Number(process.env.PUBLIC_FORM_LIMIT_MAX || limit), message: { message: 'Too many messages from this connection. Try again in a few minutes.' } });
export const publicRoutes = Router();
publicRoutes.get('/site', c.site);
publicRoutes.get('/programmes', check(query('campusId').optional().isUUID().withMessage('Invalid campusId')), c.programmes);
publicRoutes.get('/programmes/:slug', c.programme);
publicRoutes.get('/search', c.search);
publicRoutes.get('/redirects', c.publicRedirects);
publicRoutes.get('/sitemap.xml', c.sitemap);
publicRoutes.get('/preview/:token', c.preview);
publicRoutes.post('/enquiries', limited(20), enquiryRules, leads.publicEnquiry);
publicRoutes.post('/complaints', limited(20), complaintRules, support.publicComplaint);
publicRoutes.post('/events', rateLimit({ windowMs: 15 * 60 * 1000, limit: 300 }), check(list('events', 20), body('events').notEmpty().withMessage('events cannot be empty'),
  oneOf('events.*.type', ['page_view', 'programme_view', 'whatsapp_click', 'apply_click', 'enquiry_start', 'download', 'web_vital']),
  body('events.*.path').isString().isLength({ max: 300 }).matches(/^\//).withMessage('path must start with /'), optUuid('events.*.programmeId'), optUuid('events.*.visitId'),
  body('events.*.metric').optional().isIn(['LCP', 'INP', 'CLS', 'FCP', 'TTFB']).withMessage('Unknown metric'), body('events.*.value').optional().isFloat({ min: 0, max: 1_000_000 }).withMessage('value must be a number').toFloat(),
  body('events.*.device').optional().isIn(['mobile', 'tablet', 'desktop']).withMessage('Unknown device'),
  ...['utm.source', 'utm.medium', 'utm.campaign'].map((f) => optText(`events.*.${f}`, 100)), body('events.*.referrerHost').optional().matches(/^[a-z0-9.-]{1,200}$/i).withMessage('referrerHost must be a host name')), c.events);
publicRoutes.get('/:collection', c.collection);
publicRoutes.get('/:collection/:slug', c.item);
