import { body } from 'express-validator';
import { check, optText, text } from './common.js';

const email = () => body('email').isEmail().withMessage('Valid email required').bail().toLowerCase();
// bcrypt ignores everything after 72 bytes, so longer passwords are refused.
export const password = () => body('password').isString().isLength({ min: 10 }).withMessage('Password must be at least 10 characters')
  .custom((v) => Buffer.byteLength(v) <= 72).withMessage('Password is too long');
const code = () => body('code').matches(/^\d{6}$/).withMessage('Enter the 6-digit code');

export const loginRules = check(email(), body('password').isString().notEmpty().withMessage('Password is required'));
export const registerRules = check(text('firstName', 100), optText('middleName', 100), text('lastName', 100), email(), optText('phone', 30), password());
export const codeRules = check(code());
const currentPassword = () => body('password').isString().notEmpty().withMessage('Enter your password');
export const passwordRules = check(currentPassword());
export const mfaCodeRules = check(currentPassword(), code());
export const mfaVerifyRules = check(body('mfaToken').isString().notEmpty().withMessage('mfaToken is required'), optText('recoveryCode', 40),
  body('code').if((v, { req }) => !req.body.recoveryCode).matches(/^\d{6}$/).withMessage('Enter the 6-digit code'));
export const emailRules = check(email());
export const resetRules = check(email(), code(), password());
export const staffRules = check(text('firstName', 100), optText('middleName', 100), text('lastName', 100), email(), optText('phone', 30),
  body('portalRole').isIn(['admin', 'lecturer', 'super_admin']).withMessage('portalRole must be admin, lecturer or super_admin'));
export const accessRequestRules = check(
  body('fullName').isString().trim().matches(/\S+\s+\S+/).withMessage('Full name required'), email(), password());
