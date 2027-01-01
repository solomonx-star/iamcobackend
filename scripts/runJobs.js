// Run every few minutes: follows up online payments and refunds, queues fee reminders, sends queued email and expires offers whose deadline has passed.
import 'dotenv/config';
import db from '../src/config/db.js';
import { sendFeeReminders } from '../src/finance/adjustments.js';
import { checkWaitingPayments } from '../src/finance/payments.js';
import { checkWaitingRefunds } from '../src/finance/refunds.js';
import { expireAllOffers } from '../src/services/application.service.js';
import { sendQueued } from '../src/services/notification.service.js';

try {
  console.log(`Asked providers about ${await checkWaitingPayments()} payments and ${await checkWaitingRefunds()} refunds, queued ${await sendFeeReminders()} fee reminders`);
  console.log(`Expired ${await expireAllOffers()} offers, processed ${await sendQueued(100)} messages`);
} finally {
  await db.destroy();
}
