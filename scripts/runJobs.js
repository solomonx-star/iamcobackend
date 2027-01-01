// Run every few minutes: sends queued email and expires offers whose deadline has passed.
import 'dotenv/config';
import db from '../src/config/db.js';
import { expireAllOffers } from '../src/services/application.service.js';
import { sendQueued } from '../src/services/notification.service.js';

try {
  console.log(`Expired ${await expireAllOffers()} offers, processed ${await sendQueued(100)} messages`);
} finally {
  await db.destroy();
}
