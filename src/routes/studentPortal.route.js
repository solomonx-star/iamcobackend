// What a signed-in student sees about themselves.
import { Router } from 'express';
import * as f from '../controllers/fee.controller.js';
import * as t from '../controllers/teaching.controller.js';
import auth from '../middlewares/auth.js';
import { ids } from '../validators/common.js';
import { classQuery } from '../validators/template.validator.js';

const router = Router();
router.use(auth);

router.get('/my-results', classQuery, t.myResults);
router.get('/my-fees', f.myInvoices);
router.get('/my-payments', f.myPayments);
router.get('/my-payments/:paymentId/receipt', ids('paymentId'), f.receipt);

export default router;
