import { Router } from 'express';
import * as p from '../controllers/people.controller.js';
import auth, { requireGlobalPermission as global } from '../middlewares/auth.js';
import { can } from '../services/access.service.js';
import { ids } from '../validators/common.js';
import * as v from '../validators/template.validator.js';

const router = Router();
router.use(auth);
const manage = global('payroll.manage');
// Whoever pays salaries must also be able to see them.
const see = (req, res, next) => (can(req.user, 'payroll.manage') || can(req.user, 'payroll.pay') ? next() : res.status(403).json({ message: 'Access denied' }));

router.post('/pay-salary', manage, v.salaryRules, p.addSalary);
router.get('/salary-slips', see, p.listSalaries);
router.get('/summary/:salaryMonth', see, v.monthParam, p.salarySummary);
router.get('/lecturer/:lecturerId', ids('lecturerId'), p.lecturerSalaries); // staff can open their own
router.get('/:id', see, ids('id'), p.getSalary);
router.put('/:id', manage, ids('id'), v.salaryUpdateRules, p.updateSalary);
router.patch('/:id/mark-paid', global('payroll.pay'), ids('id'), p.paySalary);
router.delete('/:id', manage, ids('id'), p.cancelSalary);

export default router;
