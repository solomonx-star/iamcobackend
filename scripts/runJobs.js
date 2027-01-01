// Run every few minutes: releases group messages, sends queued email, expires offers, hands in quizzes whose time is up, sends reminders and applies retention periods.
import 'dotenv/config';
import db from '../src/config/db.js';
import { expireAllOffers } from '../src/services/application.service.js';
import { remindFollowUps } from '../src/services/lead.service.js';
import { dropStaleUploads } from '../src/services/learningFile.service.js';
import { releaseBroadcasts } from '../src/services/messaging.service.js';
import { sendQueued } from '../src/services/notification.service.js';
import { applyRetention } from '../src/services/privacy.service.js';
import { sendWorkReminders } from '../src/services/progress.service.js';
import { closeOverdueAttempts } from '../src/services/quiz.service.js';
import { remindOverdue } from '../src/services/support.service.js';

const jobs = {
  'quiz attempts closed': closeOverdueAttempts, 'work reminders': sendWorkReminders, 'unfinished uploads dropped': dropStaleUploads,
  'offers expired': expireAllOffers, 'follow-up reminders': remindFollowUps, 'overdue requests': remindOverdue, 'records past retention': applyRetention,
  'group messages released': releaseBroadcasts, 'messages processed': () => sendQueued(500),
};
// One failing job must not stop the rest.
for (const [name, run] of Object.entries(jobs)) {
  try {
    console.log(`${name}: ${JSON.stringify(await run())}`);
  } catch (error) {
    console.error(`${name} failed: ${error.message}`);
    process.exitCode = 1;
  }
}
await db.destroy();
