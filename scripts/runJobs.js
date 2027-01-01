// Run every few minutes: sends queued email, expires offers, hands in quizzes whose time is up and reminds learners about work.
import 'dotenv/config';
import db from '../src/config/db.js';
import { expireAllOffers } from '../src/services/application.service.js';
import { dropStaleUploads } from '../src/services/learningFile.service.js';
import { sendQueued } from '../src/services/notification.service.js';
import { sendWorkReminders } from '../src/services/progress.service.js';
import { closeOverdueAttempts } from '../src/services/quiz.service.js';

try {
  console.log(`Closed ${await closeOverdueAttempts()} quiz attempts, sent ${await sendWorkReminders()} work reminders, dropped ${await dropStaleUploads()} unfinished uploads`);
  console.log(`Expired ${await expireAllOffers()} offers, processed ${await sendQueued(100)} messages`);
} finally {
  await db.destroy();
}
