import express, { json } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import morgan from 'morgan';
import { rateLimit } from 'express-rate-limit';
import db from './config/db.js';
import errorHandler from './middlewares/errorHandler.js';
import applicationRoutes from './routes/application.route.js';
import authRoutes from './routes/auth.route.js';
import catalogueRoutes from './routes/catalogue.route.js';
import governanceRoutes from './routes/governance.route.js';
import studentRoutes from './routes/student.route.js';
import superAdminRoutes from './routes/superAdmin.route.js';
import userRoutes from './routes/user.route.js';
import { requestAccess } from './controllers/user.controller.js';
import { accessRequestRules } from './validators/auth.validator.js';

const app = express();

// Number of proxies in front of the app. Without it every visitor shares one address and one rate limit.
app.set('trust proxy', Number(process.env.TRUST_PROXY || 0));

app.use(helmet());
app.use(cors({ origin: process.env.CORS_ORIGINS ? process.env.CORS_ORIGINS.split(',').map((o) => o.trim()) : true }));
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
app.post('/api/v1/admin/admin-request', accessRequestRules, requestAccess);
app.use('/api/v1/users', userRoutes);
app.use('/api/v1/applications', applicationRoutes);
app.use('/api/v1/students', studentRoutes);
app.use('/api/v1', governanceRoutes);
app.use('/api/v1', catalogueRoutes);

app.use((req, res) => res.status(404).json({ message: 'Not found' }));
app.use(errorHandler);

export default app;
