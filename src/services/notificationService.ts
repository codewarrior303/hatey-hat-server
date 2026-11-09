import { ObjectId } from "mongodb";
import { getDb } from "../db/client.js";
import type { EventDoc, JoinDoc, NotificationDoc, NotificationType } from "../types/models.js";

/**
 * Creates cancellation notifications for all participants who joined an event.
 */
export async function createCancellationNotifications(params: {
  event: EventDoc;
  reason: string;
  cancelledByEmail?: string;
}): Promise<number> {
  const { event, reason, cancelledByEmail } = params;
  if (!event || !event._id) return 0;

  const db = await getDb();
  const joinsColl = db.collection<JoinDoc>("joins");
  const notifsColl = db.collection<NotificationDoc>("notifications");

  const participants = await joinsColl
    .find({
      $or: [{ eventId: event._id }, { eventId: event._id.toString() as any }],
    })
    .toArray();

  if (!participants.length) return 0;

  const creatorEmail = (event.creatorEmail || "").toLowerCase().trim();
  const actorEmail = (cancelledByEmail || "").toLowerCase().trim();

  // Exclude the event creator and whoever performed the cancellation
  const recipients = participants.filter((p) => {
    const pEmail = (p.userEmail || "").toLowerCase().trim();
    if (!pEmail) return false;
    if (pEmail === creatorEmail || pEmail === actorEmail) return false;
    return true;
  });

  if (!recipients.length) return 0;

  const now = new Date();
  const formattedDate = new Date(event.eventDate).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });

  const formattedTime = new Date(event.eventDate).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
  });

  const cleanReason = reason.trim() || "No specific cancellation reason provided by the organizer.";

  const docsToInsert: NotificationDoc[] = recipients.map((p) => ({
    userEmail: p.userEmail.toLowerCase().trim(),
    userName: p.userName,
    type: "event_cancelled",
    title: `Event Cancelled: ${event.title}`,
    message: `The initiative "${event.title}" scheduled for ${formattedDate} at ${formattedTime} has been cancelled by the organizer.`,
    eventId: event._id!.toString(),
    eventTitle: event.title,
    eventDate: new Date(event.eventDate),
    eventLocation: event.location,
    eventThumbnail: event.thumbnail,
    cancellationReason: cleanReason,
    organizerName: event.creatorName || "Event Organizer",
    organizerEmail: event.creatorEmail,
    isRead: false,
    createdAt: now,
  }));

  const result = await notifsColl.insertMany(docsToInsert);
  return result.insertedCount;
}

// In-memory cooldown cache: prevent querying joins collection on every 10-15s poll
const remindersThrottleMap = new Map<string, number>();

/**
 * Checks all active joined initiatives for a user and automatically creates
 * 24h, 12h, and 1h milestone reminders intelligently.
 * 
 * Smart Logic:
 * - Takes into account both the user's join time (`joinedAt`) and the event start time (`eventDate`).
 * - Only sends a milestone reminder if the milestone was in the FUTURE when the user joined.
 *   (e.g., if a user joins 8 hours before an event, they will NOT receive the past 24h or 12h reminders,
 *   only the upcoming 1h reminder when the event approaches).
 * - Verifies the event is still active in the database (not deleted or cancelled).
 */
export async function checkAndCreateEventReminders(userEmail: string): Promise<void> {
  const email = (userEmail || "").toLowerCase().trim();
  if (!email) return;

  // Throttle to once every 60 seconds per user to eliminate redundant DB calls on polling
  const nowMs = Date.now();
  const lastRun = remindersThrottleMap.get(email) || 0;
  if (nowMs - lastRun < 60000) {
    return;
  }
  remindersThrottleMap.set(email, nowMs);

  const db = await getDb();
  const joinsColl = db.collection<JoinDoc>("joins");
  const eventsColl = db.collection<EventDoc>("events");
  const notifsColl = db.collection<NotificationDoc>("notifications");

  const now = new Date();
  const emailRegex = new RegExp(`^${email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");

  // Find all joins for this user (case-insensitive)
  const allUserJoins = await joinsColl
    .find({
      userEmail: { $regex: emailRegex },
    })
    .toArray();

  if (!allUserJoins.length) return;

  // Filter for upcoming joins safely handling Date or string
  const upcomingJoins = allUserJoins.filter((j) => {
    const time = new Date(j.eventDate).getTime();
    return !isNaN(time) && time > now.getTime();
  });

  if (!upcomingJoins.length) return;

  for (const join of upcomingJoins) {
    const eventDate = new Date(join.eventDate);
    const msRemaining = eventDate.getTime() - now.getTime();
    const hoursRemaining = msRemaining / (1000 * 60 * 60);

    // Event has already passed or started
    if (hoursRemaining <= 0) continue;

    // Verify the event is still active in the events collection (not cancelled/deleted)
    const eventIdObj = typeof join.eventId === "string" ? new ObjectId(join.eventId) : join.eventId;
    const activeEvent = await eventsColl.findOne({
      $or: [{ _id: eventIdObj }, { _id: join.eventId }],
    });
    if (!activeEvent) continue;

    // Calculate how many hours were remaining at the exact moment the user joined
    const joinDate = join.joinedAt ? new Date(join.joinedAt) : null;
    const hoursRemainingAtJoin =
      joinDate && !isNaN(joinDate.getTime())
        ? (eventDate.getTime() - joinDate.getTime()) / (1000 * 60 * 60)
        : hoursRemaining;

    const milestones: { type: NotificationType; hoursLabel: string; title: string; message: string }[] = [];

    // Milestone 1: 24h reminder
    // Only eligible if the user joined MORE than 24 hours before the event,
    // and the event is now within 24 hours (and more than 12 hours remaining, or hasn't received it yet)
    if (hoursRemainingAtJoin > 24 && hoursRemaining <= 24 && hoursRemaining > 0) {
      milestones.push({
        type: "event_reminder_24h",
        hoursLabel: "24 hours",
        title: `Reminder: "${join.eventTitle}" starts in 24 hours`,
        message: `Your registered initiative "${join.eventTitle}" is scheduled for tomorrow at ${eventDate.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" })} at ${join.eventLocation}. Please prepare accordingly!`,
      });
    }

    // Milestone 2: 12h reminder
    // Only eligible if the user joined MORE than 12 hours before the event,
    // and the event is now within 12 hours
    if (hoursRemainingAtJoin > 12 && hoursRemaining <= 12 && hoursRemaining > 0) {
      milestones.push({
        type: "event_reminder_12h",
        hoursLabel: "12 hours",
        title: `Reminder: "${join.eventTitle}" starts in 12 hours`,
        message: `Your registered initiative "${join.eventTitle}" starts in 12 hours at ${join.eventLocation}. Remember to check directions and guidelines ahead of time.`,
      });
    }

    // Milestone 3: 1h urgent reminder
    // Only eligible if the user joined MORE than 1 hour before the event,
    // and the event is now within 1 hour
    if (hoursRemainingAtJoin > 1 && hoursRemaining <= 1 && hoursRemaining > 0) {
      milestones.push({
        type: "event_reminder_1h",
        hoursLabel: "1 hour",
        title: `Urgent: "${join.eventTitle}" starts in 1 hour!`,
        message: `Your registered initiative "${join.eventTitle}" begins in 1 hour at ${join.eventLocation}. Please arrive 30 minutes before the scheduled time!`,
      });
    }

    for (const milestone of milestones) {
      const eventIdStr = join.eventId.toString();
      // Check if this specific reminder was already created for this user and event
      const existing = await notifsColl.findOne({
        userEmail: { $regex: emailRegex },
        eventId: eventIdStr,
        type: milestone.type,
      });

      if (!existing) {
        await notifsColl.insertOne({
          userEmail: email,
          userName: join.userName,
          type: milestone.type,
          title: milestone.title,
          message: milestone.message,
          eventId: eventIdStr,
          eventTitle: join.eventTitle,
          eventDate: new Date(join.eventDate),
          eventLocation: join.eventLocation,
          eventThumbnail: join.eventThumbnail,
          isRead: false,
          createdAt: new Date(),
        });
      }
    }
  }
}

/**
 * Creates an appeal notification targeted to platform administrator
 * when an organizer submits an appeal after being suspended.
 */
export async function createAppealNotificationForAdmin(params: {
  organizerEmail: string;
  organizerName: string;
  appealMessage: string;
}): Promise<void> {
  const db = await getDb();
  const notifsColl = db.collection<NotificationDoc>("notifications");
  const now = new Date();
  const adminEmail = "abirahnafshahriar@gmail.com";

  await notifsColl.insertOne({
    userEmail: adminEmail,
    userName: "Platform Admin",
    type: "appeal_submitted",
    title: `Organizer Appeal: ${params.organizerName}`,
    message: `${params.organizerName} (${params.organizerEmail}) submitted an appeal: "${params.appealMessage}"`,
    eventId: "",
    eventTitle: "Organizer Reinstatement Appeal",
    organizerEmail: params.organizerEmail,
    organizerName: params.organizerName,
    cancellationReason: params.appealMessage,
    isRead: false,
    createdAt: now,
  });
}

/**
 * Creates an unban notification targeted to the organizer
 * when an administrator lifts a permanent ban and restores probation.
 */
export async function createUnbanNotification(params: {
  organizerEmail: string;
  organizerName?: string;
  adminEmail: string;
}): Promise<void> {
  const db = await getDb();
  const notifsColl = db.collection<NotificationDoc>("notifications");
  const now = new Date();

  await notifsColl.insertOne({
    userEmail: params.organizerEmail.toLowerCase().trim(),
    userName: params.organizerName,
    type: "account_unbanned",
    title: "Account Unbanned!",
    message: "Your organizer privileges have been restored by administrator on probation. You can now organize events again.",
    eventId: "",
    eventTitle: "Account Unbanned",
    organizerEmail: "support@hateyhat.com",
    organizerName: "Platform Administration",
    isRead: false,
    createdAt: now,
  });
}

/**
 * Creates an appeal decision notification targeted to the organizer
 * when an administrator approves or rejects their reinstatement appeal.
 */
export async function createAppealDecisionNotification(params: {
  organizerEmail: string;
  organizerName?: string;
  decision: "approved" | "rejected";
  adminEmail: string;
}): Promise<void> {
  const db = await getDb();
  const notifsColl = db.collection<NotificationDoc>("notifications");
  const now = new Date();
  const isApproved = params.decision === "approved";

  await notifsColl.insertOne({
    userEmail: params.organizerEmail.toLowerCase().trim(),
    userName: params.organizerName,
    type: isApproved ? "appeal_approved" : "appeal_rejected",
    title: isApproved ? "Organizer Appeal Approved!" : "Organizer Appeal Rejected",
    message: isApproved
      ? "Your organizer appeal has been approved by administrator. You have been placed on probation and can now organize initiatives."
      : "Your organizer appeal was reviewed and rejected by administrator.",
    eventId: "",
    eventTitle: "Organizer Appeal Decision",
    organizerEmail: "support@hateyhat.com",
    organizerName: "Platform Administration",
    isRead: false,
    createdAt: now,
  });
}
