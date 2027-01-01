import { Router } from 'express';
import * as c from '../controllers/upload.controller.js';
import auth, { requireGlobalPermission as global } from '../middlewares/auth.js';
import { upload } from '../middlewares/upload.js';

const router = Router();
router.use(auth);

router.post('/profile-photo', upload.single('file'), c.uploadProfilePhoto);
router.get('/profile-photo', c.getProfilePhoto);
router.post('/institute-logo', global('config.manage'), upload.single('file'), c.uploadLogo);
router.post('/assignment-file', upload.single('file'), c.uploadAssignmentFile);

export default router;
