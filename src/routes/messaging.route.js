import { Router } from 'express';
import { body } from 'express-validator';
import * as c from '../controllers/messaging.controller.js';
import auth, { requireGlobalPermission as global, requirePermission as need } from '../middlewares/auth.js';
import { bool, check, ids, oneOf, optDateTime, optText, optUuid, text } from '../validators/common.js';

const router = Router();
const CHANNELS = ['email', 'in_app', 'sms', 'whatsapp'];
const CATEGORIES = ['admissions', 'academic', 'results', 'finance', 'service', 'announcement', 'marketing'];
const audience = [
  body('audience').isObject().withMessage('audience is required'),
  oneOf('audience.type', ['students', 'applicants', 'staff', 'leads', 'alumni', 'everyone']),
  ...['campusId', 'programmeId', 'intakeId', 'cohortId'].map((f) => optUuid(`audience.${f}`)),
  optText('audience.role', 50), optText('audience.stage', 50),
];
const channel = oneOf('channel', CHANNELS).optional();
const message = [text('title', 200), oneOf('category', CATEGORIES), text('subject', 200), text('body', 20000), channel, optDateTime('scheduledAt'), ...audience];

router.get('/notifications/unsubscribe/:address/:signature', c.unsubscribePage);
router.post('/notifications/unsubscribe/:address/:signature', c.unsubscribe);

router.get('/notifications/mine', auth, c.inbox);
router.post('/notifications/mine/read', auth, c.read);
router.post('/notifications/mine/:id/read', auth, ids('id'), c.read);
router.get('/notifications/preferences', auth, c.preferences);
router.put('/notifications/preferences', auth, check(text('category', 50), bool('email')), c.setPreference);
router.get('/consents/mine', auth, c.consents);
router.put('/consents/mine', auth, check(oneOf('purpose', ['sponsor_access', 'photo_testimonial', 'alumni_contact']), bool('granted'),
  body('details').optional().isObject().custom((v) => JSON.stringify(v).length <= 2000).withMessage('details must be a short object')), c.setConsent);

router.get('/notifications', auth, global('messages.read'), c.log);
router.get('/notifications/channels', auth, need('messages.read'), c.channels);
router.get('/integrations', auth, need('messages.read'), c.integrations);
router.post('/notifications/:id/retry', auth, global('messages.read'), ids('id'), c.retry);

const staff = (req, res, next) => (req.user.grants.length ? next() : res.status(403).json({ message: 'Access denied' }));
router.get('/message-templates', auth, staff, c.templates);
router.post('/message-templates', auth, need('templates.manage'), check(body('code').matches(/^[a-z][a-z0-9_]{2,59}$/).withMessage('code must be lower-case letters, numbers and underscores'),
  text('name', 200), oneOf('category', CATEGORIES), text('subject', 200), text('body', 20000), optText('reason')), c.createTemplate);
router.patch('/message-templates/:id', auth, need('templates.manage'), ids('id'),
  check(text('name', 200).optional(), text('subject', 200).optional(), text('body', 20000).optional(), oneOf('status', ['retired']).optional(), text('reason')), c.changeTemplate);

router.get('/broadcasts', auth, staff, c.broadcasts);
router.post('/broadcasts', auth, need('messages.send'), check(...message), c.createBroadcast);
router.post('/broadcasts/preview', auth, need('messages.send'), check(channel, ...audience), c.previewAudience);
router.post('/broadcasts/emergency', auth, need('messages.emergency'), check(text('subject', 200), text('body', 20000), optText('title', 200), channel, ...audience), c.emergency);
router.put('/broadcasts/:id', auth, need('messages.send'), ids('id'), check(...message), c.updateBroadcast);
router.post('/broadcasts/:id/submit', auth, need('messages.send'), ids('id'), check(text('reason')), c.submitBroadcast);
router.post('/broadcasts/:id/cancel', auth, need('messages.send'), ids('id'), c.cancelBroadcast);

export default router;
