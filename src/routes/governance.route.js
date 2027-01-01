import { Router } from 'express';
import * as c from '../controllers/governance.controller.js';
import auth, { requireGlobalPermission as global } from '../middlewares/auth.js';
import { bool, check, ids, optText } from '../validators/common.js';

const router = Router();

router.get('/approvals', auth, c.listApprovals);
router.post('/approvals/:id/decision', auth, ids('id'), check(bool('approve'), optText('note')), c.decideApproval);
router.post('/approvals/:id/cancel', auth, ids('id'), c.cancelApproval);

router.get('/audit-logs', auth, global('audit.read'), c.listAudit);
router.get('/audit-logs/user/:userId', auth, global('audit.read'), ids('userId'), c.listAudit);

router.get('/institution', c.getInstitution);
router.put('/institution', auth, global('config.manage'), c.updateInstitution);
router.get('/settings', auth, global('config.manage'), c.listSettings);
router.put('/settings/:key', auth, global('config.manage'), c.updateSetting);

export default router;
