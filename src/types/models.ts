import type { ObjectId } from "mongodb";
import type { EventType } from "../validators/event.validator.js";

export interface EventDoc {
  _id?: ObjectId;
  slug?: string;
  title: string;
  description: string;
  eventType: EventType;
  thumbnail: string;
  location: string;
  eventDate: Date;
  creatorEmail: string;
  creatorName: string;
  creatorPhone?: string;
  organization?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface JoinDoc {
  _id?: ObjectId;
  eventId: ObjectId;
  eventSlug?: string;
  eventTitle: string;
  eventDate: Date;
  eventThumbnail: string;
  eventLocation: string;
  eventType: EventType;
  userEmail: string;
  userName: string;
  joinedAt: Date;
}

export interface CancellationRecord {
  eventId: string;
  eventTitle: string;
  eventDate: Date;
  cancelledAt: Date;
  reason: string;
}

export type NotificationType =
  | "event_cancelled"
  | "event_reminder_24h"
  | "event_reminder_12h"
  | "event_reminder_1h"
  | "appeal_submitted"
  | "appeal_approved"
  | "appeal_rejected"
  | "account_unbanned";

export interface NotificationDoc {
  _id?: ObjectId;
  userEmail: string;
  userName?: string;
  type: NotificationType;
  title: string;
  message: string;
  eventId?: string;
  eventTitle?: string;
  eventDate?: Date;
  eventLocation?: string;
  eventThumbnail?: string;
  cancellationReason?: string;
  organizerName?: string;
  organizerEmail?: string;
  isRead: boolean;
  createdAt: Date;
}

export interface OrganizerStrikeDoc {
  _id?: ObjectId;
  userEmail: string;
  userName?: string;
  stage: "normal" | "suspended" | "probation" | "permanently_banned";
  earlyCancellations: number;
  probationStrikes: number;
  cancellationHistory: CancellationRecord[];
  allTimeConcluded?: number;
  concludedSinceProbation?: number;
  appealRequest?: {
    message: string;
    requestedAt: Date;
    status: "pending" | "approved" | "rejected";
    reviewedAt?: Date;
    reviewNote?: string;
  } | null;
  unlockedAt?: Date;
  unlockedBy?: string;
  probationBaseRating?: number;
  probationWaitUntil?: Date;
  probationEarlyApproved?: boolean;
  bannedAt?: Date;
  hasTwoMonthBanHistory?: boolean;
  createdAt: Date;
  updatedAt: Date;
}
