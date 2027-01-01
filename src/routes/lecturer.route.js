import { Router } from 'express';
import * as p from '../controllers/people.controller.js';
import auth, { requireGlobalPermission as global } from '../middlewares/auth.js';
import { ids } from '../validators/common.js';

const router = Router();
router.use(auth);

router.get('/employee', global('staff.manage'), p.listLecturers);
router.get('/get-lecturer/:id', global('staff.manage'), ids('id'), p.getLecturer);

export default router;
