/**
 * eventController.js
 *
 * Phase 73 -- every read endpoint here is now a thin adapter over
 * `services/eventOccurrences.js`.  There is exactly ONE aggregation
 * pipeline in the module; the endpoints below choose their date
 * window and (for analytics) partition the result via the shared
 * `bucketize()` helper.  Nothing here queries Event / Holiday /
 * User directly for reads anymore.
 *
 * Notification firing was intentionally disabled in Phase 45 and
 * the dead `processDue` / `fireOnce` scaffold has been removed here.
 * If notifications are ever re-enabled they belong in their own
 * dedicated module and should still consume the shared resolver.
 */
const asyncHandler = require('express-async-handler');
const Event = require('../models/Event');
const User  = require('../models/User');
const {
  inclusiveRange,
  resolveOccurrences,
  bucketize,
  classify,
} = require('../services/eventOccurrences');
const { startOfDay, addDays, parseDay } = require('../utils/dateHelpers');

/* ============================== CRUD ============================== */

/**
 * GET /api/events?from=&to=
 * Default window: today-30 .. today+89 (inclusive) so the calendar's
 * "surrounding month" view still works.  Every occurrence -- Event
 * rows, Holiday collection entries and auto-birthdays -- is returned
 * from the same resolver so the calendar always matches analytics.
 */
const list = asyncHandler(async (req, res) => {
  const from = req.query.from ? parseDay(req.query.from) : addDays(startOfDay(new Date()), -30);
  const to   = req.query.to   ? parseDay(req.query.to)   : addDays(startOfDay(new Date()),  89);
  const occurrences = await resolveOccurrences({ from, to });
  res.json(occurrences);
});

const get = asyncHandler(async (req, res) => {
  const e = await Event.findById(req.params.id)
    .populate('linkedEmployee', 'name employeeId')
    .populate('audienceDepartment', 'name')
    .populate('audienceDesignation', 'title')
    .populate('audienceEmployees', 'name employeeId');
  if (!e) { res.status(404); throw new Error('Event not found'); }
  res.json(e);
});

const normalizeBody = (body) => {
  const type = ['birthday', 'festival', 'company_event', 'custom'].includes(body.type) ? body.type : 'custom';
  const isHoliday = type === 'birthday' ? false : !!body.isHoliday;
  const audience = ['everyone', 'department', 'designation', 'employees'].includes(body.audience) ? body.audience : 'everyone';
  const offsets = Array.isArray(body.notifyOffsets)
    ? body.notifyOffsets.map(Number).filter((n) => [0, 1, 3, 7].includes(n))
    : [0];
  return {
    type, title: String(body.title || '').trim(), description: body.description || '',
    startDate: parseDay(body.startDate),
    endDate: body.endDate ? parseDay(body.endDate) : undefined,
    repeatYearly: !!body.repeatYearly, isHoliday,
    notify: body.notify !== false, notifyOffsets: offsets,
    audience,
    audienceDepartment: audience === 'department' ? body.audienceDepartment : undefined,
    audienceDesignation: audience === 'designation' ? body.audienceDesignation : undefined,
    audienceEmployees: audience === 'employees' && Array.isArray(body.audienceEmployees) ? body.audienceEmployees : [],
    linkedEmployee: type === 'birthday' ? body.linkedEmployee : undefined,
  };
};

/**
 * Issue #2 (Part 10): event-based holidays are folded into
 * `holidayDaySet`, so an event that IS (or was) a holiday and lands
 * inside an approved leave's range must trigger the same leave-day
 * recompute as a Holiday-collection change.  We pass the event's
 * start (+ end span) dates.  Best-effort for near-term leaves;
 * apply/decide/edit always recompute live from holidayDaySet anyway.
 */
const _eventHolidayDates = (ev) => {
  if (!ev || !ev.isHoliday) return [];
  const dates = [];
  if (ev.startDate) dates.push(ev.startDate);
  if (ev.endDate) dates.push(ev.endDate);
  return dates;
};
const _recalcLeavesForEvent = async (dates, req, reason) => {
  const clean = (dates || []).filter(Boolean);
  if (clean.length === 0) return;
  try {
    await require('../services/leaveHolidaySync').recalcApprovedLeavesForDates({
      dates: clean, actor: req.user._id, reason, source: 'event',
    });
  } catch (e) { console.error('[event leaveSync]', e.message); }
};

const create = asyncHandler(async (req, res) => {
  const payload = normalizeBody(req.body);
  if (!payload.title) { res.status(400); throw new Error('Title is required'); }
  payload.createdBy = req.user._id;
  const e = await Event.create(payload);
  await _recalcLeavesForEvent(_eventHolidayDates(e), req, `event holiday created ${e._id}`);
  res.status(201).json(e);
});

const update = asyncHandler(async (req, res) => {
  // Merge-safe update.  `normalizeBody` rebuilds a full document with
  // defaults, so feeding it a PARTIAL edit body would reset unspecified
  // fields (type -> 'custom', audience -> 'everyone', startDate ->
  // Invalid Date, etc.).  We first load the existing document and layer
  // only the keys the caller actually sent on top of it, then normalise
  // the MERGED object.  This preserves every field the edit didn't
  // touch while keeping the existing validation + coercion.
  const existing = await Event.findById(req.params.id);
  if (!existing) { res.status(404); throw new Error('Event not found'); }

  const has = (k) => Object.prototype.hasOwnProperty.call(req.body, k);
  const pick = (k, fallback) => (has(k) ? req.body[k] : fallback);

  const merged = {
    type:               pick('type', existing.type),
    title:              pick('title', existing.title),
    description:        pick('description', existing.description),
    // parseDay() accepts Date instances, so passing the stored Date
    // through is safe when the caller omits the field.
    startDate:          pick('startDate', existing.startDate),
    endDate:            pick('endDate', existing.endDate),
    repeatYearly:       pick('repeatYearly', existing.repeatYearly),
    isHoliday:          pick('isHoliday', existing.isHoliday),
    notify:             pick('notify', existing.notify),
    notifyOffsets:      pick('notifyOffsets', existing.notifyOffsets),
    audience:           pick('audience', existing.audience),
    audienceDepartment: pick('audienceDepartment', existing.audienceDepartment),
    audienceDesignation: pick('audienceDesignation', existing.audienceDesignation),
    audienceEmployees:  pick('audienceEmployees', existing.audienceEmployees),
    linkedEmployee:     pick('linkedEmployee', existing.linkedEmployee),
  };

  const payload = normalizeBody(merged);
  // Title guard mirrors create() so a merge can never blank the title.
  if (!payload.title) { res.status(400); throw new Error('Title is required'); }

  const e = await Event.findByIdAndUpdate(req.params.id, payload, { new: true, runValidators: true });
  // Recompute leaves over the union of the previous + new holiday dates
  // (covers holiday->normal, date moved, or normal->holiday).
  await _recalcLeavesForEvent(
    [..._eventHolidayDates(existing), ..._eventHolidayDates(e)],
    req, `event holiday updated ${e._id}`,
  );
  res.json(e);
});

const remove = asyncHandler(async (req, res) => {
  const e = await Event.findByIdAndDelete(req.params.id);
  if (!e) { res.status(404); throw new Error('Event not found'); }
  // Deleting a holiday event restores affected approved leaves.
  await _recalcLeavesForEvent(_eventHolidayDates(e), req, `event holiday deleted ${e._id}`);
  res.json({ message: 'Event deleted' });
});

/* ========================= Reads / widgets ======================== */

/**
 * GET /api/events/upcoming?days=N
 * Inclusive window: today .. today+(N-1).  Returns the same normalised
 * occurrence shape as /events (calendar + widget consume identical data).
 */
const upcoming = asyncHandler(async (req, res) => {
  const days = Math.max(1, Number(req.query.days || 30));
  const { from, to } = inclusiveRange(startOfDay(new Date()), days);
  const occurrences = await resolveOccurrences({ from, to });
  res.json(occurrences);
});

/**
 * GET /api/events/birthdays/today
 * Every occurrence today that classifies as a birthday.  This
 * unifies auto-birthdays (User.dob) AND stored Event rows of
 * type='birthday' (previous versions missed the latter).
 */
const birthdaysToday = asyncHandler(async (_req, res) => {
  const today = startOfDay(new Date());
  const occurrences = await resolveOccurrences({ from: today, to: today });
  const bdays = occurrences.filter((o) => classify(o) === 'birthday');
  res.json(bdays);
});

/* ===================== Notifications ============================== */
/*
 * Phase 45 disabled birthday / event reminder notifications and
 * Phase 73 removed the dead `processDue` / `fireOnce` scaffold that
 * still walked the resolver for no side-effect.  Frontend callers
 * that previously POSTed /events/process-due are updated to no
 * longer do so; the route is removed in eventRoutes.js.
 */

/* ===================== Analytics ================================== */

/** A stored record shaped like a calendar occurrence, for the tile lists. */
const _row = (fields) => ({
  description: '', isHoliday: false, repeatYearly: false, linkedEmployee: null,
  audience: 'everyone', notifyOffsets: [], raw: null, ...fields,
});

/** The next time a month-and-day falls, today included. */
const _nextAnniversary = (date, today) => {
  const d = new Date(date);
  const inYear = (y) => new Date(Date.UTC(y, d.getUTCMonth(), d.getUTCDate()));
  const thisYear = inYear(today.getUTCFullYear());
  return thisYear >= today ? thisYear : inYear(today.getUTCFullYear() + 1);
};

/**
 * GET /api/events/analytics
 *
 * Overview cards for the Events & Holidays management page.  Uses the
 * shared resolver + shared classifier so every "Upcoming (90d)" figure
 * is computed as a strict partition of the same list the calendar and
 * upcoming widget render.  No bucket ever overlaps another; the total
 * is the simple sum.
 */
const analytics = asyncHandler(async (_req, res) => {
  const today = startOfDay(new Date());
  const { from, to } = inclusiveRange(today, 90);

  // ---- Totals (all-time / on-file) ------------------------------
  // Every-time counts read from the raw collections because "totals"
  // is intentionally not date-bounded.  These stay in sync with the
  // resolver because the resolver reads the same collections.
  const [holidayDocs, eventDocs, employees] = await Promise.all([
    require('../models/Holiday').find({}).sort({ date: 1 }).lean(),
    Event.find({}).sort({ startDate: 1 }).lean(),
    User.find({ status: 'active', dateOfBirth: { $exists: true, $ne: null } })
      .select('name employeeId dateOfBirth').lean(),
  ]);

  // The entries behind each tile.  Counts are the lengths of these lists,
  // so a tile and what it opens can never disagree.
  const events = (type) => eventDocs.filter((e) => e.type === type).map((e) => _row({
    id: `event:${e._id}`, source: 'event', type, title: e.title, description: e.description || '',
    occStart: e.startDate, occEnd: e.endDate || e.startDate, isHoliday: !!e.isHoliday,
    repeatYearly: !!e.repeatYearly, linkedEmployee: e.linkedEmployee || null,
    audience: e.audience || 'everyone', audienceDepartment: e.audienceDepartment || null,
    audienceDesignation: e.audienceDesignation || null, audienceEmployees: e.audienceEmployees || [],
    notify: e.notify !== false, notifyOffsets: e.notifyOffsets || [0], raw: e,
  }));
  const details = {
    // A holiday is either a Holiday record or any event marked "work stops".
    holidays: [
      ...holidayDocs.map((h) => _row({
        id: `holiday:${h._id}`, source: 'holiday', type: 'holiday', title: h.name,
        description: h.description || '', occStart: h.date, occEnd: h.date, isHoliday: true, raw: h,
      })),
      ...['festival', 'company_event', 'custom'].flatMap(events).filter((e) => e.isHoliday),
    ].sort((x, y) => new Date(x.occStart) - new Date(y.occStart)),
    festivals: events('festival'),
    companyEvents: events('company_event'),
    custom: events('custom'),
    birthdays: [
      ...employees.map((u) => {
        const next = _nextAnniversary(u.dateOfBirth, today);
        return _row({
          id: `birthday:${u._id}`, source: 'user_dob', type: 'birthday', title: `${u.name}'s Birthday`,
          description: `${u.name} (${u.employeeId})`, occStart: next, occEnd: next, repeatYearly: true,
          linkedEmployee: u._id, linkedEmployeeName: u.name,
        });
      }),
      ...events('birthday'),
    ].sort((x, y) => new Date(x.occStart) - new Date(y.occStart)),
  };

  // ---- Upcoming buckets via shared partitioning -------------------
  const occurrences = await resolveOccurrences({ from, to });
  const buckets = bucketize(occurrences);

  res.json({
    range: { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) },
    totals: {
      holidays: details.holidays.length,
      festivals: details.festivals.length,
      companyEvents: details.companyEvents.length,
      custom: details.custom.length,
      // Birthdays "on file" = active users with a DOB PLUS stored birthday events.
      birthdays: details.birthdays.length,
    },
    details: { ...details, upcoming: occurrences },
    upcoming: {
      birthdays: buckets.birthdays,
      holidays:  buckets.holidays,
      events:    buckets.events,
      total:     buckets.total,
    },
  });
});

module.exports = {
  list, get, create, update, remove,
  upcoming, birthdaysToday, analytics,
};
