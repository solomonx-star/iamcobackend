// The slot a video class service plugs into. A provider is { name, isReady(), createMeeting({ sessionId, title, startsAt, endsAt }) -> { link, reference } }.
// Pasting a link by hand always works. VIDEO_PROVIDER picks the one that makes links.
import { randomBase32 } from '../utils/crypto.js';
import HttpError from '../utils/httpError.js';

// Jitsi Meet is open source (Apache-2.0) and needs no account: a room opens at any name on the College's own server.
// The name is the only key to the room, so it is random and learners get it only through POST /timetable/sessions/:id/join.
const jitsi = {
  name: 'jitsi',
  isReady: () => /^https:\/\//.test(process.env.JITSI_BASE_URL ?? ''),
  createMeeting: async () => {
    const reference = `class-${randomBase32(20).toLowerCase()}`;
    return { link: `${process.env.JITSI_BASE_URL.replace(/\/+$/, '')}/${reference}`, reference };
  },
};
const providers = { jitsi };
export const registerVideoProvider = (p) => { providers[p.name] = p; };
const chosen = () => providers[process.env.VIDEO_PROVIDER];
export const videoStatus = () => ({ service: 'video_classes', connected: Boolean(chosen()), ready: Boolean(chosen()?.isReady()), provider: chosen()?.name ?? null });

export const createMeeting = async (details) => {
  if (!videoStatus().ready) throw new HttpError(409, 'No video class service is connected. Paste a class link instead');
  const p = chosen();
  return { provider: p.name, ...(await p.createMeeting(details)) };
};
