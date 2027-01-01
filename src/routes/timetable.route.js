import { Router } from 'express';
import auth from '../middlewares/auth.js';
import { sessionRegister } from '../services/attendance.service.js';
import * as t from '../services/timetable.service.js';
import { handle } from '../utils/handle.js';
import { ids } from '../validators/common.js';
import * as v from '../validators/teaching.validator.js';

const router = Router();
const created = { status: 201 };
const staff = (req, res, next) => (req.user.grants.length || req.user.role === 'lecturer' ? next() : res.status(403).json({ message: 'Access denied' }));
router.use(auth);

for (const [path, type, rules, update] of [['/rooms', 'room', v.room, v.roomUpdate], ['/equipment', 'equipment', v.equipment, v.equipmentUpdate], ['/closures', 'closure', v.closure, null]]) {
  router.get(path, type === 'closure' ? [] : staff, v.campusQuery, handle((u, r) => t.listPlaces(type, r.query)));
  router.post(path, rules, handle((u, r) => t.savePlace(u, type, null, r.body), created));
  if (update) router.patch(`${path}/:id`, ids('id'), update, handle((u, r) => t.savePlace(u, type, r.params.id, r.body)));
}
router.delete('/closures/:id', ids('id'), handle((u, r) => t.removeClosure(u, r.params.id)));
router.get('/rooms/free', staff, v.freeRoomQuery, handle((u, r) => t.freeRooms(r.query)));
router.get('/rooms/:id/bookings', staff, ids('id'), v.periodQuery, handle((u, r) => t.roomBookings(r.params.id, r.query)));
router.post('/rooms/:id/bookings', ids('id'), v.booking, handle((u, r) => t.bookRoom(u, r.params.id, r.body), created));
router.delete('/bookings/:id', ids('id'), handle((u, r) => t.cancelBooking(u, r.params.id)));

router.get('/me', v.periodQuery, handle((u, r) => t.myTimetable(u, r.query)));
router.get('/sessions', staff, v.periodQuery, handle((u, r) => t.listSessions(u, r.query)));
router.post('/sessions', v.session, handle((u, r) => t.createSession(u, r.body), { ...created, notifies: true }));
router.post('/sessions/series', v.series, handle((u, r) => t.createSeries(u, r.body), { ...created, notifies: true }));
router.post('/sessions/series/:seriesId/cancel', ids('seriesId'), v.seriesCancel, handle((u, r) => t.cancelSeries(u, r.params.seriesId, r.body), { notifies: true }));
router.get('/sessions/:id', ids('id'), handle((u, r) => t.getSession(u, r.params.id)));
router.patch('/sessions/:id', ids('id'), v.sessionUpdate, handle((u, r) => t.updateSession(u, r.params.id, r.body), { notifies: true }));
router.post('/sessions/:id/cancel', ids('id'), v.reason, handle((u, r) => t.cancelSession(u, r.params.id, r.body.reason), { notifies: true }));
router.post('/sessions/:id/meeting', ids('id'), handle((u, r) => t.makeMeeting(u, r.params.id), { ...created, notifies: true }));
router.post('/sessions/:id/join', ids('id'), handle((u, r) => t.joinSession(u, r.params.id)));
router.put('/sessions/:id/delivery', ids('id'), v.delivery, handle((u, r) => t.recordDelivery(u, r.params.id, r.body)));
router.get('/sessions/:id/register', ids('id'), handle((u, r) => sessionRegister(u, r.params.id)));

export default router;
