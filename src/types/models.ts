import type { ObjectId } from "mongodb";
import type { EventType } from "../validators/event.validator.js";

export interface EventDoc {
  _id?: ObjectId;
  title: string;
  description: string;
  eventType: EventType;
  thumbnail: string;
  location: string;
  eventDate: Date;
  creatorEmail: string;
  creatorName: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface JoinDoc {
  _id?: ObjectId;
  eventId: ObjectId;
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

export interface OrganizerStrikeDoc {
  _id?: ObjectId;
  userEmail: string;
  userName?: string;
  stage: "normal" | "suspended" | "probation" | "permanently_banned";
  earlyCancellations: number;
  probationStrikes: number;
  cancellationHistory: CancellationRecord[];
  appealRequest?: {
    message: string;
    requestedAt: Date;
    status: "pending" | "approved" | "rejected";
    reviewedAt?: Date;
    reviewNote?: string;
  } | null;
  unlockedAt?: Date;
  unlockedBy?: string;
  bannedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}
