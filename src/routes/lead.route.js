import { Router } from 'express';
import { body, query } from 'express-validator';
import * as c from '../controllers/lead.controller.js';
import auth, { requireGlobalPermission as global, requirePermission as need } from '../middlewares/auth.js';
import { MANUAL_STAGES } from '../services/lead.service.js';
import { bool, check, ids, oneOf, optDate, optDateTime, optText, optUuid, text, uuid } from '../validators/common.js';

const SOURCES = ['website', 'whatsapp', 'phone', 'social_media', 'school_visit', 'event', 'walk_in', 'referral', 'other'];
const email = () => body('email').optional({ values: 'falsy' }).isEmail().withMessage('Valid email required').bail().toLowerCase();
const interest = [optText('phone', 30), optText('interests', 1000), optUuid('programmeId'), optUuid('campusId'), optUuid('intakeId')];

export const enquiryRules = check(text('firstName', 100), text('lastName', 100), email(), ...interest, optText('message', 4000), bool('marketingConsent').optional(),
  body('privacyAccepted').custom((v) => v === true).withMessage('Please accept the privacy notice'),
  body('email').custom((v, { req }) => Boolean(v || req.body.phone)).withMessage('Give an email address or a phone number'),
  body('utm').optional().isObject(), ...['source', 'medium', 'campaign'].map((f) => optText(`utm.${f}`, 100)));

const queryId = (f) => query(f).optional().isUUID().withMessage(`Invalid ${f}`);
const day = (f) => query(f).optional().isDate({ format: 'YYYY-MM-DD', strictMode: true }).withMessage(`${f} must be a date (YYYY-MM-DD)`);
const filters = check(queryId('programmeId'), queryId('campusId'), queryId('intakeId'), queryId('campaignId'), day('from'), day('to'),
  query('assignedTo').optional().custom((v) => ['me', 'nobody'].includes(v) || /^[0-9a-f-]{36}$/i.test(v)).withMessage('assignedTo must be me, nobody or a user id'));

const router = Router();
router.use(auth);
const manage = need('leads.manage');
router.get('/campaigns', need('leads.read'), c.campaigns);
const campaign = [body('budget').optional({ values: 'null' }).isFloat({ min: 0 }).withMessage('budget must be a number'), optDate('startsOn'), optDate('endsOn'), optText('notes')];
const code = () => body('code').matches(/^[A-Za-z0-9_-]{2,60}$/).withMessage('code must be letters, numbers, dashes or underscores, as used in utm_campaign');
router.post('/campaigns', global('campaigns.manage'), check(code(), text('name', 200), text('channel', 100), ...campaign), c.saveCampaign);
router.patch('/campaigns/:id', global('campaigns.manage'), ids('id'), check(code().optional(), text('name', 200).optional(), text('channel', 100).optional(), oneOf('status', ['active', 'ended']).optional(), ...campaign), c.saveCampaign);

router.get('/', need('leads.read'), filters, c.list);
router.get('/stats', need('leads.read'), filters, c.stats);
router.get('/export', need('leads.export'), filters, c.exportCsv);
router.post('/', manage, check(text('firstName', 100), text('lastName', 100), email(), ...interest, oneOf('source', SOURCES), optText('sourceDetail', 300), optUuid('campaignId'), optText('message', 4000),
  bool('marketingConsent').optional(), bool('assignToMe').optional()), c.create);
router.get('/:id', need('leads.read'), ids('id'), c.get);
router.patch('/:id', manage, ids('id'), check(text('firstName', 100).optional(), text('lastName', 100).optional(), email(), ...interest, optText('sourceDetail', 300), optUuid('campaignId'), optDateTime('followUpAt'), optText('followUpNote', 1000)), c.update);
router.put('/:id/stage', manage, ids('id'), check(oneOf('stage', MANUAL_STAGES), optText('reason')), c.stage);
router.post('/:id/activities', manage, ids('id'), check(oneOf('type', ['note', 'call', 'whatsapp', 'email', 'sms', 'meeting']), oneOf('direction', ['in', 'out']).optional(), optText('outcome', 300), optText('body', 5000),
  optDateTime('occurredAt'), optDateTime('followUpAt'), optText('followUpNote', 1000)), c.activity);
router.put('/:id/assignee', need('leads.assign'), ids('id'), check(optUuid('userId')), c.assign);
router.post('/:id/messages', manage, ids('id'), check(text('template', 60), oneOf('channel', ['email', 'whatsapp'])), c.message);
router.post('/:id/merge', need('leads.assign'), ids('id'), check(uuid('intoId')), c.merge);

export default router;
