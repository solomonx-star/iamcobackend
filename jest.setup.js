process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-key-that-is-long-enough-123';
process.env.TEST_DATABASE_URL ??= 'postgres://iamco:iamco@localhost:5432/iamco_test';
process.env.AUTH_RATE_LIMIT_MAX = '10000';
process.env.SMTP_HOST = '';
process.env.DATA_ENCRYPTION_KEY = 'test-encryption-key-that-is-long-enough';
process.env.PUBLIC_FORM_LIMIT_MAX = '10000';
