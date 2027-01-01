import { body, param, validationResult } from 'express-validator';

export const validate = (req, res, next) => {
  const errors = validationResult(req);
  if (errors.isEmpty()) return next();
  const list = errors.array().map((e) => ({ field: e.path, message: e.msg }));
  return res.status(400).json({ success: false, message: list[0].message, errors: list });
};

export const check = (...rules) => [...rules, validate];
export const ids = (...names) => check(...names.map((n) => param(n).isUUID().withMessage(`Invalid ${n}`)));

export const text = (f, max = 2000) => body(f).isString().bail().trim().notEmpty().isLength({ max }).withMessage(`${f} is required (at most ${max} characters)`);
export const optText = (f, max = 2000) => body(f).optional({ values: 'null' }).isString().trim().isLength({ max }).withMessage(`${f} must be text of at most ${max} characters`);
export const uuid = (f) => body(f).isUUID().withMessage(`${f} must be a valid id`);
export const optUuid = (f) => body(f).optional({ values: 'null' }).isUUID().withMessage(`${f} must be a valid id`);
export const oneOf = (f, values) => body(f).isIn(values).withMessage(`${f} must be one of: ${values.join(', ')}`);
export const date = (f) => body(f).isDate({ format: 'YYYY-MM-DD', strictMode: true }).withMessage(`${f} must be a date (YYYY-MM-DD)`);
export const optDate = (f) => body(f).optional({ values: 'null' }).isDate({ format: 'YYYY-MM-DD', strictMode: true }).withMessage(`${f} must be a date (YYYY-MM-DD)`);
export const dateTime = (f) => body(f).isISO8601().withMessage(`${f} must be a date and time`);
export const optDateTime = (f) => body(f).optional({ values: 'null' }).isISO8601().withMessage(`${f} must be a date and time`);
export const bool = (f) => body(f).isBoolean({ strict: true }).withMessage(`${f} must be true or false`);
export const list = (f, max = 500) => body(f).isArray({ max }).withMessage(`${f} must be a list of at most ${max}`);
export const optList = (f, max = 500) => body(f).optional().isArray({ max }).withMessage(`${f} must be a list of at most ${max}`);
