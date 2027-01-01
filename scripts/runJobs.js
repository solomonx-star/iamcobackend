// Run every few minutes: releases group messages, sends queued email, follows up payments and refunds, expires offers, hands in quizzes whose time is up, sends reminders, ends the access of staff who have left, plans maintenance and applies retention periods.
import 'dotenv/config';
import db from '../src/config/db.js';
import { sendFeeReminders } from '../src/finance/adjustments.js';
import { checkWaitingPayments } from '../src/finance/payments.js';
import { checkWaitingRefunds } from '../src/finance/refunds.js';
import { runJob } from '../src/monitoring/jobRuns.js';
import { endDueAccess } from '../src/hr/lifecycle.js';
import { expireHolds, remindBorrowers } from '../src/resources/library.js';
import { planScheduledWork } from '../src/resources/maintenance.js';
import { sendQualityReminders } from '../src/quality/common.js';
import { expireAllOffers } from '../src/services/application.service.js';
import { remindFollowUps } from '../src/services/lead.service.js';
import { dropStaleUploads } from '../src/services/learningFile.service.js';
import { releaseBroadcasts } from '../src/services/messaging.service.js';
import { sendQueued } from '../src/services/notification.service.js';
import { applyRetention } from '../src/services/privacy.service.js';
import { sendWorkReminders } from '../src/services/progress.service.js';
import { closeOverdueAttempts } from '../src/services/quiz.service.js';
import { sendExpiryAlerts } from '../src/services/reminder.service.js';
import { runSimilarityChecks } from '../src/services/similarity.service.js';
import { remindOverdue } from '../src/services/support.service.js';

const jobs = {
  'online payments checked': checkWaitingPayments, 'refunds checked': checkWaitingRefunds, 'fee reminders': sendFeeReminders,
  'quiz attempts closed': closeOverdueAttempts, 'work reminders': sendWorkReminders, 'unfinished uploads dropped': dropStaleUploads,
  'offers expired': expireAllOffers, 'follow-up reminders': remindFollowUps, 'overdue requests': remindOverdue, 'records past retention': applyRetention, 'quality reminders': sendQualityReminders,
  'access of leavers ended': endDueAccess, 'expiry alerts': sendExpiryAlerts, 'library holds ended': expireHolds, 'library reminders': remindBorrowers, 'planned maintenance': planScheduledWork,
  'similarity checks': runSimilarityChecks,
  'group messages released': releaseBroadcasts, 'messages processed': () => sendQueued(500),
};
for (const [name, run] of Object.entries(jobs)) {
  const { ok, result, error } = await runJob(name, run);
  if (ok) console.log(`${name}: ${JSON.stringify(result)}`);
  else {
    console.error(`${name} failed: ${error.message}`);
    process.exitCode = 1;
  }
}
await db.destroy();
