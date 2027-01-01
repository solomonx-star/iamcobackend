import { Router } from 'express';
import * as f from '../controllers/fee.controller.js';
import auth, { requireGlobalPermission as global } from '../middlewares/auth.js';
import { ids } from '../validators/common.js';
import * as v from '../validators/template.validator.js';

const router = Router();
router.use(auth);
const manage = global('fees.manage');

router.post('/create-account', manage, v.accountRules, f.createAccount);
router.get('/get-accounts', global('fees.read'), f.listAccounts(false));
router.get('/active', f.listAccounts(true)); // students need these to pay
router.get('/:id', global('fees.read'), ids('id'), f.getAccount);
router.put('/:id', manage, ids('id'), v.accountUpdateRules, f.updateAccount);
router.patch('/:id/toggle-status', manage, ids('id'), f.toggleAccount);
router.delete('/:id', manage, ids('id'), f.deleteAccount);

export default router;
