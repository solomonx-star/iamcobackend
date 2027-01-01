import express, { json } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import morgan from 'morgan';
import { rateLimit } from 'express-rate-limit';
import db from './config/db.js';
import errorHandler from './middlewares/errorHandler.js';
import academicsRoutes from './routes/academics.route.js';
import accountRoutes from './routes/account.route.js';
import adminRoutes from './routes/admin.route.js';
import applicationRoutes from './routes/application.route.js';
import assignmentRoutes from './routes/assignment.route.js';
import attendanceRoutes from './routes/attendance.route.js';
import authRoutes from './routes/auth.route.js';
import catalogueRoutes from './routes/catalogue.route.js';
import classRoutes from './routes/class.route.js';
import feeStructureRoutes from './routes/feeStructure.route.js';
import governanceRoutes from './routes/governance.route.js';
import learningRoutes from './routes/learning.route.js';
import lecturerRoutes from './routes/lecturer.route.js';
import leadRoutes from './routes/lead.route.js';
import messagingRoutes from './routes/messaging.route.js';
import salaryRoutes from './routes/salary.route.js';
import studentPortalRoutes from './routes/studentPortal.route.js';
import studentRoutes from './routes/student.route.js';
import subjectRoutes from './routes/subject.route.js';
import submissionRoutes from './routes/submission.route.js';
import superAdminRoutes from './routes/superAdmin.route.js';
import teachingRoutes from './routes/teaching.route.js';
import { privacyRoutes, ticketRoutes } from './routes/support.route.js';
import themeRoutes from './routes/theme.route.js';
import timetableRoutes from './routes/timetable.route.js';
import uploadRoutes from './routes/upload.route.js';
import userRoutes from './routes/user.route.js';
import { publicRoutes, websiteRoutes } from './routes/website.route.js';
import { callbackRouter, financeRouter, paymentsRouter } from './finance/routes.js';
import { openFile } from './controllers/upload.controller.js';
import { ids } from './validators/common.js';

const app = express();

// Number of proxies in front of the app. Without it every visitor shares one address and one rate limit.
app.set('trust proxy', Number(process.env.TRUST_PROXY || 0));

app.use(helmet());
app.use(cors({ origin: process.env.CORS_ORIGINS ? process.env.CORS_ORIGINS.split(',').map((o) => o.trim()) : true }));
app.use('/api/v1/payments/callbacks', rateLimit({ windowMs: 60 * 1000, limit: 600 }), callbackRouter);
app.use(json({ limit: '10mb' }));
app.use(compression());
if (process.env.NODE_ENV !== 'test') app.use(morgan('dev'));
app.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: Number(process.env.RATE_LIMIT_MAX || 2000) }));

app.get('/', (req, res) => res.json({ message: 'API is running' }));
app.get('/health', async (req, res) => {
  await db.raw('select 1');
  res.json({ status: 'ok' });
});

app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/super-admin', superAdminRoutes);
app.use('/api/v1/users', userRoutes);
app.use('/api/v1/applications', applicationRoutes);
app.use('/api/v1/students', studentRoutes);
app.use('/api/v1/academics', academicsRoutes);
app.use('/api/v1/account', accountRoutes);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/assignment', assignmentRoutes);
app.use('/api/v1/attendance', attendanceRoutes);
app.use('/api/v1/class', classRoutes);
app.use('/api/v1/fees-structure', feeStructureRoutes);
app.use('/api/v1/learning', learningRoutes);
app.use('/api/v1/finance', financeRouter);
app.use('/api/v1/lecturer', lecturerRoutes);
app.use('/api/v1/payments', paymentsRouter);
app.use('/api/v1/salary', salaryRoutes);
app.use('/api/v1/student', studentPortalRoutes);
app.use('/api/v1/subject', subjectRoutes);
app.use('/api/v1/submission', submissionRoutes);
app.use('/api/v1/teaching', teachingRoutes);
app.use('/api/v1/theme', themeRoutes);
app.use('/api/v1/timetable', timetableRoutes);
app.use('/api/v1/upload', uploadRoutes);
app.use('/api/v1/public', publicRoutes);
app.use('/api/v1/website', websiteRoutes);
app.use('/api/v1/leads', leadRoutes);
app.use('/api/v1/tickets', ticketRoutes);
app.use('/api/v1/privacy', privacyRoutes);
app.get('/api/v1/files/:id/:signature', ids('id'), openFile);
app.use('/api/v1', governanceRoutes);
app.use('/api/v1', messagingRoutes);
app.use('/api/v1', catalogueRoutes);

app.use((req, res) => res.status(404).json({ message: 'Not found' }));
app.use(errorHandler);

export default app;
