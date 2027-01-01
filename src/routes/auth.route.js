import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import * as c from '../controllers/auth.controller.js';
import * as mfa from '../controllers/mfa.controller.js';
import auth from '../middlewares/auth.js';
import { codeRules, emailRules, loginRules, mfaCodeRules, mfaVerifyRules, passwordRules, registerRules, resetRules } from '../validators/auth.validator.js';

const router = Router();

// Accounts also lock after repeated failures. This limit is per address and allows for shared campus networks.
export const credentialLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.AUTH_RATE_LIMIT_MAX || 60),
  message: { message: 'Too many attempts. Try again in a few minutes.' },
});

router.post('/login', credentialLimiter, loginRules, c.login);
router.post('/logout', auth, c.logout);
router.get('/me', auth, c.getMe);
router.post('/register', credentialLimiter, registerRules, c.register);
router.post('/verify-email', credentialLimiter, auth, codeRules, c.verifyEmail);
router.post('/resend-code', credentialLimiter, auth, c.resendCode);
router.post('/phone/send-code', credentialLimiter, auth, c.sendPhoneCode);
router.post('/phone/verify', credentialLimiter, auth, codeRules, c.verifyPhone);
router.post('/forgot-password', credentialLimiter, emailRules, c.forgotPassword);
router.post('/reset-password', credentialLimiter, resetRules, c.resetPassword);

router.post('/mfa/verify', credentialLimiter, mfaVerifyRules, mfa.verify);
router.post('/mfa/setup', credentialLimiter, auth, passwordRules, mfa.setup);
router.post('/mfa/enable', credentialLimiter, auth, codeRules, mfa.enable);
router.post('/mfa/recovery-codes', credentialLimiter, auth, codeRules, mfa.recoveryCodes);
router.post('/mfa/disable', credentialLimiter, auth, mfaCodeRules, mfa.disable);

export default router;
