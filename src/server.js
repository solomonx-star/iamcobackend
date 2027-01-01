import 'dotenv/config';
import { createServer } from 'http';
import app from './app.js';
import db from './config/db.js';
import logger from './utils/logger.js';

// Fly.io sets PORT to 8080 by default
const PORT = process.env.PORT || 8080;

(async () => {
  try {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
    if ((process.env.JWT_SECRET ?? '').length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
    if ((process.env.DATA_ENCRYPTION_KEY ?? '').length < 32) throw new Error('DATA_ENCRYPTION_KEY must be at least 32 characters');
    await db.raw('select 1');
    const server = createServer(app);

    server.listen(PORT, '0.0.0.0', () => {
      logger.info(`Server running on port ${PORT} in ${process.env.NODE_ENV || 'development'}`);
    });

    // Graceful shutdown
    const shutdown = (signal) => {
      logger.info(`${signal} received, shutting down gracefully`);
      server.close(async () => {
        await db.destroy();
        logger.info('HTTP server closed');
        process.exit(0);
      });

      // Force shutdown after 10 seconds
      setTimeout(() => {
        logger.error('Forced shutdown after timeout');
        process.exit(1);
      }, 10000);
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));

  } catch (error) {
    logger.error(`Failed to start server: ${error.message}`);
    process.exit(1);
  }
})();


