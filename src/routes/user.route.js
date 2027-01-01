import { Router } from 'express';
import * as c from '../controllers/user.controller.js';
import { requestReset, requireForRole } from '../controllers/mfa.controller.js';
import auth, { requireGlobalPermission as global, requirePermission as need } from '../middlewares/auth.js';
import { staffRules } from '../validators/auth.validator.js';
import { check, ids, optDateTime, optUuid, text } from '../validators/common.js';

const router = Router();
router.use(auth);

router.get('/', global('users.read'), c.list);
router.get('/roles', global('users.read'), c.listRoles);
router.put('/roles/:code/require-mfa', global('config.manage'), requireForRole);
router.post('/', global('users.manage'), staffRules, c.createStaff);
router.get('/:id', global('users.read'), ids('id'), c.get);
router.patch('/:id/suspend', global('users.manage'), ids('id'), c.setStatus('suspended'));
router.patch('/:id/activate', global('users.manage'), ids('id'), c.setStatus('active'));
router.post('/:id/send-reset', global('users.manage'), ids('id'), c.sendReset);
router.post('/:id/mfa-reset', global('users.manage'), ids('id'), check(text('reason')), requestReset);
router.post('/:id/roles', need('roles.request'), ids('id'),
  check(text('role', 50), text('reason'), optUuid('campusId'), optUuid('departmentId'), optUuid('programmeId'), optUuid('cohortId'), optDateTime('expiresAt')),
  c.requestRole);
router.delete('/:id/roles/:grantId', need('roles.request'), ids('id', 'grantId'), c.revokeRole);

export default router;
