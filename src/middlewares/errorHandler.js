import logger from '../utils/logger.js';

// PostgreSQL error codes that mean the request was at fault.
const PG = {
  23505: [409, 'This record already exists'],
  23503: [409, 'A linked record does not exist or is still in use'],
  23514: [400, 'A value is outside the allowed range'],
  23502: [400, 'A required value is missing'],
  23001: [409, null],
  '22P02': [400, 'A value has the wrong format'],
  22007: [400, 'A date has the wrong format'],
  22008: [400, 'A date is out of range'],
  22003: [400, 'A number is out of range'],
};

const errorHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  const pg = PG[err.code];
  const status = pg?.[0] ?? err.status ?? (err.name === 'MulterError' ? 400 : 500);
  if (status >= 500) logger.error(`${req.id ?? ''} ${err.stack || err}`.trim());
  res.status(status).json({
    success: false,
    message: status >= 500 ? 'Server Error' : pg ? (pg[1] ?? err.message.split(' - ').pop()) : err.message,
    ...(err.details ? { errors: err.details } : {}),
  });
};

export default errorHandler;
