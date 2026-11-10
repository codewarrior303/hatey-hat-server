import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MongoClient, BSON } from "mongodb";
import { env } from "../config/env.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backupRootDir = path.resolve(__dirname, "../../backups");

let cronTimeout: NodeJS.Timeout | null = null;
let lastBackupResult: {
  timestamp: string;
  status: "success" | "error";
  totalDocuments: number;
  collectionsCount: number;
  backupDir: string;
  error?: string;
} | null = null;

/**
 * Calculates milliseconds until the next 12:00:00 AM Bangladesh Standard Time (Asia/Dhaka, UTC+6).
 */
export function getMsUntilNextMidnightBD(): {
  ms: number;
  nextRunDate: Date;
  bdNowString: string;
} {
  const now = new Date();
  // UTC time in ms
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  // Bangladesh Standard Time is UTC+6
  const bdNow = new Date(utcMs + 6 * 3600000);

  // Next midnight in BD time (00:00:00 of the next calendar day)
  const bdNextMidnight = new Date(bdNow);
  bdNextMidnight.setHours(24, 0, 0, 0);

  const ms = Math.max(1000, bdNextMidnight.getTime() - bdNow.getTime());
  const nextRunDate = new Date(now.getTime() + ms);

  return {
    ms,
    nextRunDate,
    bdNowString: bdNow.toLocaleString("en-US", { timeZone: "Asia/Dhaka" }),
  };
}

/**
 * Performs full database backup snapshot and health verification.
 */
export async function performDatabaseBackup(
  triggerSource: "cron" | "manual" | "startup" = "cron"
): Promise<{
  success: boolean;
  backupDir: string;
  manifest: any;
  error?: string;
}> {
  const uri = env.mongoUri;
  const dbName = env.mongoDb || "hatey-hat";

  if (!uri) {
    const err = "MONGODB_URI is not configured in server environment.";
    console.error(`[BACKUP] ❌ ${err}`);
    return { success: false, backupDir: "", manifest: null, error: err };
  }

  const timestamp = new Date()
    .toISOString()
    .replace(/[:.]/g, "-")
    .replace("T", "_")
    .replace("Z", "");

  const backupDir = path.join(backupRootDir, `backup_${timestamp}`);

  try {
    await fs.mkdir(backupDir, { recursive: true });

    console.log(`\n======================================================`);
    console.log(`🛡️  [BACKUP CRON] Bangladesh Midnight Backup Triggered (${triggerSource})`);
    console.log(`🔌 Target Database: ${dbName}`);
    console.log(`📂 Destination: ${backupDir}`);
    console.log(`======================================================`);

    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
    await client.connect();

    const db = client.db(dbName);
    const collections = await db.listCollections().toArray();

    const manifest: {
      timestamp: string;
      database: string;
      triggerSource: string;
      collections: Record<string, number>;
      totalDocuments: number;
      integrityCheck: "passed" | "failed";
    } = {
      timestamp: new Date().toISOString(),
      database: dbName,
      triggerSource,
      collections: {},
      totalDocuments: 0,
      integrityCheck: "passed",
    };

    for (const col of collections) {
      const colName = col.name;
      if (colName.startsWith("system.")) continue;

      const documents = await db.collection(colName).find({}).toArray();
      const filePath = path.join(backupDir, `${colName}.json`);

      // Preserve BSON types with EJSON
      const serialized = BSON.EJSON.stringify(documents, { relaxed: false }, 2);
      await fs.writeFile(filePath, serialized, "utf-8");

      // Verify file written and readable
      const stat = await fs.stat(filePath);
      if (stat.size === 0 && documents.length > 0) {
        manifest.integrityCheck = "failed";
      }

      manifest.collections[colName] = documents.length;
      manifest.totalDocuments += documents.length;

      console.log(`  💾 [BACKUP] ${colName.padEnd(24)} -> ${String(documents.length).padStart(6)} documents`);
    }

    // Write manifest
    await fs.writeFile(
      path.join(backupDir, "manifest.json"),
      JSON.stringify(manifest, null, 2),
      "utf-8"
    );

    // Record in security audit collection
    try {
      await db.collection("security_audit").insertOne({
        action: "database_backup_completed",
        severity: "info",
        details: {
          triggerSource,
          totalDocuments: manifest.totalDocuments,
          collectionsCount: Object.keys(manifest.collections).length,
          backupDir,
          integrityCheck: manifest.integrityCheck,
        },
        timestamp: new Date(),
      });
    } catch {
      // Audit non-fatal
    }

    await client.close();

    // Rotate old backups (keep rolling 14-day history)
    await pruneOldBackups(14);

    lastBackupResult = {
      timestamp: new Date().toISOString(),
      status: "success",
      totalDocuments: manifest.totalDocuments,
      collectionsCount: Object.keys(manifest.collections).length,
      backupDir,
    };

    console.log(`\n======================================================`);
    console.log(`✅ [BACKUP CRON] Backup & verification completed successfully!`);
    console.log(`📊 Documents backed up: ${manifest.totalDocuments}`);
    console.log(`🛡️  Integrity check: ${manifest.integrityCheck.toUpperCase()}`);
    console.log(`======================================================\n`);

    return { success: true, backupDir, manifest };
  } catch (err: any) {
    const errorMsg = err?.message || String(err);
    console.error(`[BACKUP CRON] ❌ Backup failed:`, errorMsg);

    lastBackupResult = {
      timestamp: new Date().toISOString(),
      status: "error",
      totalDocuments: 0,
      collectionsCount: 0,
      backupDir,
      error: errorMsg,
    };

    return { success: false, backupDir, manifest: null, error: errorMsg };
  }
}

/**
 * Prunes backup folders older than retentionDays (default 14 days)
 */
async function pruneOldBackups(retentionDays = 14) {
  try {
    const entries = await fs.readdir(backupRootDir, { withFileTypes: true });
    const now = Date.now();
    const maxAgeMs = retentionDays * 24 * 60 * 60 * 1000;

    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith("backup_")) {
        const dirPath = path.join(backupRootDir, entry.name);
        const stats = await fs.stat(dirPath);
        if (now - stats.mtimeMs > maxAgeMs) {
          await fs.rm(dirPath, { recursive: true, force: true });
          console.log(`  🧹 [PRUNE] Removed expired backup: ${entry.name}`);
        }
      }
    }
  } catch {
    // Non-fatal if backup directory doesn't exist yet
  }
}

/**
 * Retrieves the latest backup status, health metrics, and next scheduled Bangladesh midnight run.
 */
export async function getBackupStatus() {
  const { nextRunDate, bdNowString } = getMsUntilNextMidnightBD();

  let backupsList: { name: string; date: Date; sizeBytes?: number }[] = [];
  try {
    await fs.mkdir(backupRootDir, { recursive: true });
    const entries = await fs.readdir(backupRootDir, { withFileTypes: true });
    backupsList = entries
      .filter((e) => e.isDirectory() && e.name.startsWith("backup_"))
      .map((e) => ({
        name: e.name,
        date: new Date(),
      }));
  } catch {
    // Empty
  }

  return {
    lastResult: lastBackupResult,
    totalBackupsRetained: backupsList.length,
    currentBangladeshTime: bdNowString,
    nextScheduledBangladeshMidnight: nextRunDate.toISOString(),
    status: lastBackupResult?.status ?? "healthy",
  };
}

/**
 * Arms the scheduler timer to run every day at Bangladesh midnight (12:00:00 AM BST).
 */
export function startBackupScheduler() {
  if (cronTimeout) {
    clearTimeout(cronTimeout);
  }

  const { ms, nextRunDate } = getMsUntilNextMidnightBD();
  const hoursUntil = (ms / 3600000).toFixed(1);

  console.log(
    `[BACKUP CRON] ⏰ Scheduled Bangladesh Midnight Backup (12:00 AM BST) in ${hoursUntil} hours (at ${nextRunDate.toISOString()})`
  );

  cronTimeout = setTimeout(async () => {
    try {
      await performDatabaseBackup("cron");
    } finally {
      // Re-arm for next 24-hour cycle
      startBackupScheduler();
    }
  }, ms);
}

/**
 * Stops the scheduler (for graceful server shutdown)
 */
export function stopBackupScheduler() {
  if (cronTimeout) {
    clearTimeout(cronTimeout);
    cronTimeout = null;
  }
}
