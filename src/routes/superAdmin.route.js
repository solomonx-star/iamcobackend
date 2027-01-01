import { Router } from 'express';
import { superAdminLogin } from '../controllers/auth.controller.js';
import { pending, setStatus } from '../controllers/user.controller.js';
import auth, { requireGlobalPermission } from '../middlewares/auth.js';
import { loginRules } from '../validators/auth.validator.js';
import { ids } from '../validators/common.js';
import { credentialLimiter } from './auth.route.js';

const router = Router();

router.post('/super-admin/login', credentialLimiter, loginRules, superAdminLogin);
router.get('/pending-admins', auth, requireGlobalPermission('users.manage'), pending);
router.patch('/approve-admin/:id', auth, requireGlobalPermission('users.manage'), ids('id'), setStatus('active'));

export default router;
