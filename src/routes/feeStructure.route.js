import { Router } from 'express';
import * as f from '../controllers/fee.controller.js';
import auth, { requireGlobalPermission as global } from '../middlewares/auth.js';
import { ids } from '../validators/common.js';
import * as v from '../validators/template.validator.js';

const router = Router();
router.use(auth);

router.post('/', global('fees.manage'), v.structureRules, f.createStructure);
router.get('/', global('fees.read'), v.classQuery, f.listStructures);
router.get('/:id', global('fees.read'), ids('id'), f.getStructure);
router.put('/:id', global('fees.manage'), ids('id'), v.structureUpdateRules, f.updateStructure);
router.delete('/:id', global('fees.manage'), ids('id'), f.archiveStructure);

export default router;
