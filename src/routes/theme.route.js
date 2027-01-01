import { Router } from 'express';
import * as c from '../controllers/theme.controller.js';
import auth, { requireGlobalPermission as global } from '../middlewares/auth.js';
import { ids } from '../validators/common.js';
import { themeRules, themeUpdateRules } from '../validators/template.validator.js';

const router = Router();
const manage = [auth, global('config.manage')];

router.get('/active', c.getActiveTheme); // public: the sign-in page uses it
router.get('/', auth, c.getThemes);
router.post('/', manage, themeRules, c.createTheme);
router.get('/:id', auth, ids('id'), c.getThemeById);
router.put('/:id', manage, ids('id'), themeUpdateRules, c.updateTheme);
router.delete('/:id', manage, ids('id'), c.deleteTheme);

export default router;
