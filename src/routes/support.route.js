import { Router } from 'express';
import { body, query } from 'express-validator';
import * as c from '../controllers/support.controller.js';
import auth, { requireGlobalPermission as global } from '../middlewares/auth.js';
import { upload } from '../middlewares/upload.js';
import { check, ids, list, oneOf, optDateTime, optText, optUuid, text } from '../validators/common.js';

export const complaintRules = check(text('subject', 200), text('message', 10000), optText('name', 200), optText('phone', 30), optUuid('campusId'),
  body('email').optional({ values: 'falsy' }).isEmail().withMessage('Valid email required').bail().toLowerCase());

export const ticketRoutes = Router();
ticketRoutes.use(auth);
ticketRoutes.get('/categories', c.categories);
ticketRoutes.get('/mine', c.mine);
ticketRoutes.get('/', check(query('status').optional().isIn(['open', 'in_progress', 'waiting', 'resolved', 'closed'])), c.queue);
ticketRoutes.post('/', check(text('category', 50), text('subject', 200), text('message', 10000), optUuid('campusId'), optUuid('programmeId')), c.create);
ticketRoutes.get('/:id', ids('id'), c.get);
ticketRoutes.patch('/:id', ids('id'), check(oneOf('priority', ['low', 'normal', 'high', 'urgent']).optional(), optDateTime('dueAt'), body('category').optional().isString(), optUuid('campusId'), optUuid('programmeId')), c.update);
ticketRoutes.post('/:id/messages', ids('id'), upload.single('file'), check(text('message', 10000)), c.reply);
ticketRoutes.get('/:id/messages/:messageId/file', ids('id', 'messageId'), c.file);
ticketRoutes.put('/:id/assignee', ids('id'), check(optUuid('userId')), c.assign);
ticketRoutes.put('/:id/access', ids('id'), check(list('userIds', 20), body('userIds.*').isUUID().withMessage('Each user needs a valid id')), c.access);
ticketRoutes.post('/:id/escalate', ids('id'), check(text('reason')), c.escalate);
ticketRoutes.post('/:id/resolve', ids('id'), check(text('resolution', 5000)), c.resolve);
ticketRoutes.post('/:id/close', ids('id'), c.close);

const KINDS = ['access', 'correction', 'erasure', 'objection'];
export const privacyRoutes = Router();
privacyRoutes.use(auth);
privacyRoutes.get('/my-data', c.myData);
privacyRoutes.get('/requests/mine', c.myPrivacy);
privacyRoutes.post('/requests', check(oneOf('kind', KINDS), optText('details', 5000)), c.askPrivacy);
privacyRoutes.use(global('privacy.manage'));
privacyRoutes.get('/requests', check(query('status').optional().isIn(['open', 'fulfilled', 'refused'])), c.privacyList);
privacyRoutes.post('/requests/recorded', check(oneOf('kind', KINDS), optText('details', 5000), text('contactName', 200), body('contactEmail').optional({ values: 'falsy' }).isEmail().withMessage('Valid email required'),
  text('identityCheck', 1000), optUuid('leadId')), c.recordPrivacy);
privacyRoutes.get('/requests/:id/export', ids('id'), c.privacyExport);
privacyRoutes.post('/requests/:id/close', ids('id'), check(oneOf('status', ['fulfilled', 'refused']), text('note', 5000)), c.closePrivacy);
privacyRoutes.post('/requests/:id/erase', ids('id'), check(text('reason')), c.requestErasure);
