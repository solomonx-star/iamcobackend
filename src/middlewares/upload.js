import multer from 'multer';

// Content is checked in file.service.js, which reads the bytes instead of trusting the browser.
export const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });
