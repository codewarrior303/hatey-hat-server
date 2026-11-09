import { Router } from "express";
import { ObjectId, type Filter } from "mongodb";
import { getDb } from "../db/client.js";
import { verifyJwt, optionalVerifyJwt } from "../middleware/verifyJwt.js";
import { validateBody } from "../middleware/validate.js";
import { writeLimiter, searchLimiter, statsLimiter, getClientIp } from "../middleware/rateLimiter.js";
import { ApiError } from "../utils/ApiError.js";
import { escapeRegex, toObjectId, upgradeToHighResUrl, capitalizeFirst, slugify } from "../utils/helpers.js";
import { logSecurityAudit } from "../utils/auditLogger.js";
import { invalidateAdminMetricsCache } from "./admin.routes.js";
import type { EventDoc, JoinDoc } from "../types/models.js";
import {
  getOrganizerStatus,
  recordOrganizerEarlyCancellation,
  attachOrganizerRatings,
  calculateOrganizerRating,
} from "../services/organizerStrike.service.js";
import { createCancellationNotifications } from "../services/notificationService.js";
import {
  createEventSchema,
  listEventsQuerySchema,
  updateEventSchema,
  type CreateEventInput,
  type UpdateEventInput,
} from "../validators/event.validator.js";

const router = Router();

const events = async () => (await getDb()).collection<EventDoc>("events");
const joins = async () => (await getDb()).collection<JoinDoc>("joins");

// In-memory micro-cache for high-concurrency public stats (absorbs millions of hits in RAM)
let cachedStatsSummary: any = null;
let lastStatsSummaryTime = 0;
const STATS_CACHE_TTL_MS = 5000;

// High-concurrency in-memory cache for public upcoming event listings
const publicEventsCache = new Map<string, { time: number; data: any[]; count: number }>();
const EVENTS_CACHE_TTL_MS = 15000;

export function invalidateEventsListCache() {
  publicEventsCache.clear();
}

export function invalidatePublicStatsCache() {
  cachedStatsSummary = null;
  lastStatsSummaryTime = 0;
  publicEventsCache.clear();
}

/**
 * Attaches the actual count of joined volunteers to an array of event documents.
 * Queries the joins collection using a single fast MongoDB aggregation.
 */
async function attachParticipantCounts(eventList: any[]) {
  if (!eventList || !eventList.length) return eventList;
  const eventIds = eventList.map((e) => e._id).filter(Boolean);
  const eventIdStrings = eventIds.map((id) => id.toString());
  const allQueryIds = Array.from(new Set([...eventIds, ...eventIdStrings]));

  try {
    const joinsColl = await joins();
    const counts = await joinsColl
      .aggregate<{ _id: string; count: number }>([
        { $match: { eventId: { $in: allQueryIds } } },
        {
          $group: {
            _id: { $toString: "$eventId" },
            count: { $sum: 1 },
          },
        },
      ])
      .toArray();

    const countMap = new Map<string, number>();
    for (const item of counts) {
      if (item._id) {
        countMap.set(String(item._id), item.count);
      }
    }

    return eventList.map((e) => ({
      ...e,
      participants: countMap.get(e._id.toString()) || 0,
    }));
  } catch (err) {
    console.error("Failed to aggregate participant counts:", err);
    return eventList.map((e) => ({
      ...e,
      participants: (e as any).participants ?? 0,
    }));
  }
}

/** GET /api/events – upcoming events only. Supports ?search=&type=&limit= */
router.get(
  "/",
  // Apply search rate limiter dynamically if query has search terms
  (req, res, next) => {
    if (req.query.search) {
      return searchLimiter(req, res, next);
    }
    next();
  },
  async (req, res) => {
    const query = listEventsQuerySchema.parse(req.query);

    // High-concurrency RAM cache lookup
    const cacheKey = `${query.type || "all"}:${query.search || ""}:${query.limit || "all"}`;
    const nowTime = Date.now();
    const cached = publicEventsCache.get(cacheKey);

    if (cached && nowTime - cached.time < EVENTS_CACHE_TTL_MS) {
      res.setHeader("Cache-Control", "public, max-age=5, s-maxage=15, stale-while-revalidate=60");
      res.setHeader("X-Events-Cache", "HIT");
      return res.json({ success: true, count: cached.count, data: cached.data });
    }

    // Keep events active and visible throughout the day of the event (last 24 hours)
    // so ongoing drives and same-day initiatives don't vanish the moment midnight strikes
    const activeThreshold = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const filter: Filter<EventDoc> = { eventDate: { $gte: activeThreshold } };
    if (query.type) filter.eventType = query.type;
    if (query.search) {
      const pattern = new RegExp(escapeRegex(query.search), "i");
      filter.$or = [{ title: pattern }, { location: pattern }];
    }

    let cursor = (await events()).find(filter).sort({ eventDate: 1, _id: 1 });
    if (query.limit) cursor = cursor.limit(query.limit);
    const rawData = await cursor.toArray();
    const dataWithParticipants = await attachParticipantCounts(rawData);
    const data = await attachOrganizerRatings(dataWithParticipants);

    publicEventsCache.set(cacheKey, { time: nowTime, data, count: data.length });

    res.setHeader("Cache-Control", "public, max-age=5, s-maxage=15, stale-while-revalidate=60");
    res.setHeader("X-Events-Cache", "MISS");
    res.json({ success: true, count: data.length, data });
  },
);

/** GET /api/events/stats/summary – live metrics from real database (honest numbers) */
router.get("/stats/summary", statsLimiter, async (_req, res) => {
  const nowTime = Date.now();
  if (cachedStatsSummary && nowTime - lastStatsSummaryTime < STATS_CACHE_TTL_MS) {
    res.setHeader("Cache-Control", "public, max-age=5, s-maxage=10, stale-while-revalidate=30");
    res.setHeader("X-Stats-Cache", "HIT");
    return res.json({ success: true, data: cachedStatsSummary });
  }

  const now = new Date();
  const eventsColl = await events();
  const joinsColl = await joins();
  const db = await getDb();

  const [upcomingCount, liveJoinsCount, distinctTypes, distinctLocations, metricDoc] =
    await Promise.all([
      eventsColl.countDocuments({ eventDate: { $gt: now } }),
      joinsColl.countDocuments({}),
      eventsColl.distinct("eventType"),
      eventsColl.distinct("location"),
      db.collection("metrics").findOne({ _id: "all_time_joins" as any }),
    ]);

  // All-time joins count never decreases, always retaining the highest historical count
  const metricCount = typeof metricDoc?.count === "number" ? metricDoc.count : 0;
  const totalJoins = Math.max(metricCount, liveJoinsCount);

  // Sync upwards if metric was uninitialized or behind live join activity
  if (!metricDoc || metricCount < totalJoins) {
    await db
      .collection("metrics")
      .updateOne(
        { _id: "all_time_joins" as any },
        { $set: { count: totalJoins } },
        { upsert: true }
      )
      .catch(() => {});
  }

  const responseData = {
    upcomingEvents: upcomingCount,
    totalJoins,
    categoriesCount: distinctTypes.length,
    locationsCount: distinctLocations.length,
  };

  cachedStatsSummary = responseData;
  lastStatsSummaryTime = Date.now();

  res.setHeader("Cache-Control", "public, max-age=5, s-maxage=10, stale-while-revalidate=30");
  res.setHeader("X-Stats-Cache", "MISS");
  res.json({
    success: true,
    data: responseData,
  });
});

/** GET /api/events/my – events created by the logged-in user. Must be declared before /:id. */
router.get("/my", verifyJwt, async (req, res) => {
  const user = req.user!;
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  const rawData = await (await events())
    .find({
      creatorEmail: { $regex: new RegExp(`^${user.email.trim()}$`, "i") },
    })
    .sort({ eventDate: 1 })
    .toArray();
  const dataWithParticipants = await attachParticipantCounts(rawData);
  const data = await attachOrganizerRatings(dataWithParticipants);
  res.json({ success: true, count: data.length, data });
});

/** Resolves an event by ObjectId, unique slug (e.g. category/title/shortId), or 8-char short ID */
export async function findEventByIdOrSlug(idOrSlug: unknown) {
  const rawArray = Array.isArray(idOrSlug) ? idOrSlug : [String(idOrSlug || "")];
  const raw = rawArray.join("/").trim();
  if (!raw) return null;

  const eventsCol = await events();
  let filter: any;

  if (ObjectId.isValid(raw) && new ObjectId(raw).toHexString() === raw.toLowerCase()) {
    filter = { _id: new ObjectId(raw) };
  } else {
    const match24 = raw.match(/([a-fA-F0-9]{24})$/);
    if (match24) {
      filter = { _id: new ObjectId(match24[1]) };
    } else {
      filter = { slug: raw.toLowerCase() };
    }
  }

  let event = await eventsCol.findOne(filter);
  if (!event) {
    event = await eventsCol.findOne({ slug: raw.toLowerCase() });
  }
  if (!event) {
    const match8 = raw.match(/([a-fA-F0-9]{8})$/);
    if (match8 && match8[1]) {
      const shortId = match8[1].toLowerCase();
      event = await eventsCol.findOne({
        slug: { $regex: `${escapeRegex(shortId)}$`, $options: "i" },
      });
    }
  }
  return event;
}

/** GET /api/events/{*id}/participants – list of volunteers who joined this event (creator/admin only). Supports both multi-segment slug and ObjectId. */
router.get("/{*id}/participants", verifyJwt, async (req, res) => {
  const event = await findEventByIdOrSlug(req.params.id);
  if (!event) throw ApiError.notFound("Event not found");
  const _id = event._id!;

  const user = req.user!;
  const userEmail = user.email.toLowerCase().trim();
  const isCreator = event.creatorEmail.toLowerCase().trim() === userEmail;
  const isAdmin = user.role === "admin" || userEmail === "abirahnafshahriar@gmail.com";

  if (!isCreator && !isAdmin) {
    throw ApiError.forbidden("Only the event organizer has permission to view the volunteer roster.");
  }

  const participants = await (await joins())
    .find({
      $or: [{ eventId: _id }, { eventId: _id.toString() as any }],
    })
    .sort({ joinedAt: 1 })
    .project({
      _id: 1,
      userEmail: 1,
      userName: 1,
      joinedAt: 1,
    })
    .toArray();

  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.json({
    success: true,
    data: {
      event: {
        _id: event._id,
        slug: event.slug,
        title: event.title,
        eventType: event.eventType,
        eventDate: event.eventDate,
        location: event.location,
        creatorName: event.creatorName,
        creatorEmail: event.creatorEmail,
      },
      count: participants.length,
      participants,
    },
  });
});

/** GET /api/events/{*id} – single event (public). Supports both multi-segment slug and ObjectId. */
router.get("/{*id}", optionalVerifyJwt, async (req, res) => {
  const event = await findEventByIdOrSlug(req.params.id);
  if (!event) throw ApiError.notFound("Event not found");
  const participants = await (await joins()).countDocuments({
    $or: [{ eventId: event._id }, { eventId: event._id.toString() as any }],
  });

  let hasJoined = false;
  if (req.user?.email) {
    const emailRegex = new RegExp(`^${escapeRegex(req.user.email.trim())}$`, "i");
    const existing = await (await joins()).findOne({
      $or: [{ eventId: event._id }, { eventId: event._id.toString() as any }],
      userEmail: { $regex: emailRegex },
    });
    hasJoined = Boolean(existing);
  }

  const organizerRatingInfo = await calculateOrganizerRating(event.creatorEmail);

  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.json({
    success: true,
    data: {
      ...event,
      participants,
      hasJoined,
      organizerRating: organizerRatingInfo.rating,
      organizerConcludedEvents: organizerRatingInfo.concludedCount,
      organizerRatingReason: organizerRatingInfo.reason,
    },
  });
});

/**
 * Ensures that no other event exists with the same category (`eventType`)
 * at the same location on the same day & date/time.
 * Throws 409 Conflict if an overlapping event already exists.
 */
async function checkEventSchedulingConflict(
  eventType: string,
  location: string,
  eventDate: Date,
  excludeEventId?: ObjectId
) {
  const target = new Date(eventDate);
  // Full calendar day boundaries in UTC
  const dayStart = new Date(target);
  dayStart.setUTCHours(0, 0, 0, 0);
  const dayEnd = new Date(target);
  dayEnd.setUTCHours(23, 59, 59, 999);

  // Escaped regex for case-insensitive, whitespace-trimmed location comparison
  const escapedLocation = escapeRegex(location.trim());

  const filter: any = {
    eventType,
    location: { $regex: new RegExp(`^${escapedLocation}$`, "i") },
    $or: [
      { eventDate: { $gte: dayStart, $lte: dayEnd } },
      {
        eventDate: {
          $gte: new Date(target.getTime() - 8 * 3600 * 1000),
          $lte: new Date(target.getTime() + 8 * 3600 * 1000),
        },
      },
    ],
  };

  if (excludeEventId) {
    filter._id = { $ne: excludeEventId };
  }

  const existing = await (await events()).findOne(filter);
  if (existing) {
    const formattedDate = target.toLocaleDateString("en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    });
    throw ApiError.conflict(
      `An initiative ("${existing.title}") is already scheduled for "${eventType}" at "${existing.location}" on ${formattedDate}. Only 1 event per category and location is allowed on the same day.`
    );
  }
}

/** POST /api/events – create. Creator identity comes from the verified JWT only. */
router.post("/", writeLimiter, verifyJwt, validateBody(createEventSchema), async (req, res) => {
  const user = req.user!;
  const body = req.body as CreateEventInput;
  const now = new Date();
  const clientIp = getClientIp(req);

  // Check organizer eligibility & strikes
  const status = await getOrganizerStatus(user.email);
  if (!status.canCreate) {
    if (status.stage === "permanently_banned") {
      throw ApiError.forbidden(
        "Your account has been permanently prohibited from organizing initiatives due to repeated policy violations after reinstatement."
      );
    }
    throw ApiError.forbidden(
      "Your event creation privileges are currently suspended due to repeated cancellations before conclusion. Please submit an appeal to the administrator."
    );
  }

  // Enforce conflict protection: prevent multiple events with same category and location on the same day
  await checkEventSchedulingConflict(body.eventType, body.location, body.eventDate);

  const eventsCol = await events();

  // Enforce strict duplicate protection: same user cannot create more than 1 event with the same title, location, and date/time
  const eventDateObj = new Date(body.eventDate);
  const duplicate = await eventsCol.findOne({
    creatorEmail: { $regex: new RegExp(`^${escapeRegex(user.email.toLowerCase().trim())}$`, "i") },
    title: { $regex: new RegExp(`^${escapeRegex(body.title.trim())}$`, "i") },
    location: { $regex: new RegExp(`^${escapeRegex(body.location.trim())}$`, "i") },
    $or: [
      { eventDate: eventDateObj },
      {
        eventDate: {
          $gte: new Date(eventDateObj.getTime() - 30 * 60 * 1000), // Within 30 minutes
          $lte: new Date(eventDateObj.getTime() + 30 * 60 * 1000),
        },
      },
    ],
  });

  if (duplicate) {
    throw ApiError.conflict(
      "You have already created an initiative with the same title, location, and date/time. Duplicate event creation is not permitted."
    );
  }

  // Generate modern, conflict-free hierarchical slug matching PDF Event ID: category/title/shortId
  const categorySlug = slugify(body.eventType) || "event";
  const titleSlug = slugify(body.title) || "initiative";
  const eventId = new ObjectId();
  const shortId = eventId.toHexString().slice(-8).toLowerCase();
  const slug = `${categorySlug}/${titleSlug}/${shortId}`;

  const orgName =
    typeof body.organization === "string" && body.organization.trim()
      ? capitalizeFirst(body.organization.trim())
      : undefined;

  const doc: EventDoc = {
    ...body,
    _id: eventId,
    slug,
    title: capitalizeFirst(body.title),
    location: capitalizeFirst(body.location),
    description: capitalizeFirst(body.description),
    thumbnail: upgradeToHighResUrl(body.thumbnail) || body.thumbnail,
    creatorEmail: user.email,
    creatorName: orgName || user.name,
    organization: orgName,
    creatorPhone: body.creatorPhone.trim(),
    createdAt: now,
    updatedAt: now,
  };
  const result = await eventsCol.insertOne(doc);

  // Increment all-time created events counter in metrics collection
  getDb()
    .then((db) => {
      db.collection("metrics")
        .updateOne(
          { _id: "created_events" as any },
          { $inc: { count: 1 } },
          { upsert: true }
        )
        .catch(() => {});
    })
    .catch(() => {});

  await logSecurityAudit({
    action: "event_created",
    ip: clientIp,
    userId: user.id,
    userEmail: user.email,
    path: req.originalUrl,
    method: req.method,
    details: { eventId: result.insertedId.toString(), title: doc.title },
  });

  invalidateAdminMetricsCache();
  invalidatePublicStatsCache();

  res.status(201).json({ success: true, message: "Event created successfully", data: { ...doc, _id: result.insertedId } });
});

/** Loads an event and enforces ownership (404 if missing, 403 if not the creator). Supports slug and ObjectId. */
async function findOwnedEvent(id: unknown, email: string, req?: any) {
  const event = await findEventByIdOrSlug(id);
  if (!event) throw ApiError.notFound("Event not found");
  const normalizedEmail = email.toLowerCase().trim();
  const isAdmin = normalizedEmail === "abirahnafshahriar@gmail.com";
  if (event.creatorEmail.toLowerCase().trim() !== normalizedEmail && !isAdmin) {
    if (req) {
      await logSecurityAudit({
        action: "forbidden_access_attempt",
        ip: getClientIp(req),
        userId: req.user?.id,
        userEmail: email,
        path: req.originalUrl,
        method: req.method,
        details: { eventId: event._id.toString(), eventCreator: event.creatorEmail },
      });
    }
    throw ApiError.forbidden("Only the creator of this event or the administrator can modify it");
  }
  return event;
}

/** PATCH /api/events/{*id} – owner only. */
router.patch("/{*id}", writeLimiter, verifyJwt, validateBody(updateEventSchema), async (req, res) => {
  const event = await findOwnedEvent(req.params.id, req.user!.email, req);
  const body = req.body as UpdateEventInput;
  const clientIp = getClientIp(req);

  // If category, location, or eventDate changed, verify scheduling conflict against other events
  if (body.eventType || body.location || body.eventDate) {
    const checkType = body.eventType || event.eventType;
    const checkLocation = body.location || event.location;
    const checkDate = body.eventDate ? new Date(body.eventDate) : event.eventDate;
    await checkEventSchedulingConflict(checkType, checkLocation, checkDate, event._id);
  }

  if (body.thumbnail) {
    body.thumbnail = upgradeToHighResUrl(body.thumbnail) || body.thumbnail;
  }
  if (body.title) body.title = capitalizeFirst(body.title);
  if (body.location) body.location = capitalizeFirst(body.location);
  if (body.description) body.description = capitalizeFirst(body.description);
  if (body.organization !== undefined) {
    const org =
      typeof body.organization === "string" && body.organization.trim()
        ? capitalizeFirst(body.organization.trim())
        : undefined;
    body.organization = org;
    (body as any).creatorName = org || req.user!.name;
  }

  const updated = await (await events()).findOneAndUpdate(
    { _id: event._id },
    { $set: { ...body, updatedAt: new Date() } },
    { returnDocument: "after" },
  );

  // Keep denormalised event data on join records in sync.
  const joinPatch: Partial<JoinDoc> = {};
  if (body.title) joinPatch.eventTitle = body.title;
  if (body.eventDate) joinPatch.eventDate = body.eventDate;
  if (body.thumbnail) joinPatch.eventThumbnail = body.thumbnail;
  if (body.location) joinPatch.eventLocation = body.location;
  if (body.eventType) joinPatch.eventType = body.eventType;
  if (Object.keys(joinPatch).length) await (await joins()).updateMany({ eventId: event._id }, { $set: joinPatch });

  await logSecurityAudit({
    action: "event_updated",
    ip: clientIp,
    userId: req.user!.id,
    userEmail: req.user!.email,
    path: req.originalUrl,
    method: req.method,
    details: { eventId: event._id.toString(), updatedFields: Object.keys(body) },
  });

  invalidateAdminMetricsCache();
  invalidatePublicStatsCache();

  res.json({ success: true, message: "Event updated successfully", data: updated });
});

/** DELETE /api/events/{*id} – owner only. Also removes related joins from database. */
router.delete("/{*id}", writeLimiter, verifyJwt, async (req, res) => {
  const event = await findOwnedEvent(req.params.id, req.user!.email, req);
  const clientIp = getClientIp(req);

  const isCreator = event.creatorEmail.toLowerCase().trim() === req.user!.email.toLowerCase().trim();
  const isUnconcluded = new Date(event.eventDate).getTime() > Date.now();
  let strikeStatus = null;
  const cancellationReason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";

  if (isCreator && isUnconcluded) {
    const trimmedReason = cancellationReason.trim();
    const words = trimmedReason.split(/\s+/).filter(Boolean);
    const uniqueChars = new Set(trimmedReason.toLowerCase().replace(/\s+/g, "")).size;
    const uniqueWords = new Set(words.map((w: string) => w.toLowerCase())).size;

    if (trimmedReason.length < 15 || words.length < 3 || uniqueChars < 5 || uniqueWords < 2) {
      throw ApiError.badRequest(
        "Please provide a meaningful cancellation reason (at least 15 characters and 3 descriptive words) explaining why this initiative is being cancelled."
      );
    }
    strikeStatus = await recordOrganizerEarlyCancellation({
      userEmail: req.user!.email,
      userName: req.user!.name,
      eventId: event._id.toString(),
      eventTitle: event.title,
      eventDate: event.eventDate,
      reason: cancellationReason,
    });
  }

  // Dispatch cancellation notifications to all registered volunteers before deleting joins
  await createCancellationNotifications({
    event,
    reason: cancellationReason,
    cancelledByEmail: req.user!.email,
  });

  await (await events()).deleteOne({ _id: event._id });
  const removedJoins = await (await joins()).deleteMany({
    $or: [{ eventId: event._id }, { eventId: event._id.toString() as any }],
  });

  // Increment all-time deleted events counter in metrics collection
  getDb()
    .then((db) => {
      db.collection("metrics")
        .updateOne(
          { _id: "deleted_events" as any },
          { $inc: { count: 1 } },
          { upsert: true }
        )
        .catch(() => {});
    })
    .catch(() => {});

  await logSecurityAudit({
    action: "event_deleted",
    ip: clientIp,
    userId: req.user!.id,
    userEmail: req.user!.email,
    path: req.originalUrl,
    method: req.method,
    details: {
      eventId: event._id.toString(),
      removedJoins: removedJoins.deletedCount,
      wasUnconcluded: isUnconcluded,
      strikeStatus: strikeStatus ? strikeStatus.stage : "exempt",
    },
  });

  invalidateAdminMetricsCache();
  invalidatePublicStatsCache();

  res.json({
    success: true,
    message: "Event deleted successfully",
    data: { _id: event._id, removedJoins: removedJoins.deletedCount, strikeStatus },
  });
});

/** POST /api/events/{*id}/join – join an upcoming event. Duplicate joins return 409. Supports slug and ObjectId. */
router.post("/{*id}/join", writeLimiter, verifyJwt, async (req, res) => {
  const user = req.user!;
  const event = await findEventByIdOrSlug(req.params.id);
  const clientIp = getClientIp(req);

  if (!event) throw ApiError.notFound("Event not found");
  const _id = event._id!;

  if (new Date(event.eventDate).getTime() <= Date.now()) {
    throw ApiError.badRequest("Cannot join an event that has already occurred");
  }

  if (
    event.creatorEmail &&
    user.email &&
    event.creatorEmail.toLowerCase().trim() === user.email.toLowerCase().trim()
  ) {
    throw ApiError.badRequest("You are the organizer of this event and cannot join your own event");
  }

  const existing = await (await joins()).findOne({
    $or: [{ eventId: _id }, { eventId: _id.toString() as any }],
    userEmail: { $regex: new RegExp(`^${escapeRegex(user.email.trim())}$`, "i") },
  });
  if (existing) {
    throw ApiError.conflict("You have already joined this event");
  }

  const joinDoc: JoinDoc = {
    eventId: _id,
    eventSlug: event.slug,
    eventTitle: event.title,
    eventDate: event.eventDate,
    eventThumbnail: event.thumbnail,
    eventLocation: event.location,
    eventType: event.eventType,
    userEmail: user.email,
    userName: user.name,
    joinedAt: new Date(),
  };

  try {
    const result = await (await joins()).insertOne(joinDoc);

    // Run metrics increment and audit logging asynchronously in the background so HTTP response is instant
    getDb()
      .then((db) => {
        db.collection("metrics")
          .updateOne(
            { _id: "all_time_joins" as any },
            { $inc: { count: 1 } },
            { upsert: true }
          )
          .catch(() => {});
      })
      .catch(() => {});

    logSecurityAudit({
      action: "event_joined",
      ip: clientIp,
      userId: user.id,
      userEmail: user.email,
      path: req.originalUrl,
      method: req.method,
      details: { eventId: _id.toString(), eventTitle: event.title },
    }).catch(() => {});

    invalidateAdminMetricsCache();
  invalidatePublicStatsCache();

    res.status(201).json({
      success: true,
      message: "Joined event successfully",
      data: { ...joinDoc, _id: result.insertedId },
    });
  } catch (error: any) {
    if (error?.code === 11000) throw ApiError.conflict("You have already joined this event");
    throw error;
  }
});

export default router;
