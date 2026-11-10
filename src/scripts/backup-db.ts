import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MongoClient, BSON } from "mongodb";
import dotenv from "dotenv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load server .env
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB || "hatey-hat";

if (!uri) {
  console.error("❌ MONGODB_URI is not set in environment or .env file.");
  process.exit(1);
}

async function runBackup() {
  const timestamp = new Date()
    .toISOString()
    .replace(/[:.]/g, "-")
    .replace("T", "_")
    .replace("Z", "");

  const backupRootDir = path.resolve(__dirname, "../../backups");
  const backupDir = path.join(backupRootDir, `backup_${timestamp}`);

  await fs.mkdir(backupDir, { recursive: true });

  console.log(`\n======================================================`);
  console.log(`🛡️  HATEY HAT DATABASE BACKUP UTILITY`);
  console.log(`======================================================`);
  console.log(`📦 Target Directory: ${backupDir}`);
  console.log(`🔌 Database: ${dbName}`);
  console.log(`⏳ Connecting to MongoDB Atlas cluster...`);

  const client = new MongoClient(uri!, {
    serverSelectionTimeoutMS: 10000,
  });

  try {
    await client.connect();
    const db = client.db(dbName);
    const collections = await db.listCollections().toArray();

    if (collections.length === 0) {
      console.warn("⚠️  No collections found in database.");
      return;
    }

    console.log(`✅ Connected successfully. Found ${collections.length} collections.\n`);

    const manifest: {
      timestamp: string;
      database: string;
      collections: Record<string, number>;
      totalDocuments: number;
    } = {
      timestamp: new Date().toISOString(),
      database: dbName,
      collections: {},
      totalDocuments: 0,
    };

    for (const col of collections) {
      const colName = col.name;
      // Skip system collections if any
      if (colName.startsWith("system.")) continue;

      const documents = await db.collection(colName).find({}).toArray();
      const filePath = path.join(backupDir, `${colName}.json`);

      // Use MongoDB Extended JSON (EJSON) to preserve exact BSON types (ObjectId, Date, etc.)
      const serializedData = BSON.EJSON.stringify(documents, { relaxed: false }, 2);
      await fs.writeFile(filePath, serializedData, "utf-8");

      manifest.collections[colName] = documents.length;
      manifest.totalDocuments += documents.length;

      console.log(`  💾 [BACKUP] ${colName.padEnd(22)} -> ${String(documents.length).padStart(6)} documents`);
    }

    // Save manifest file
    await fs.writeFile(
      path.join(backupDir, "manifest.json"),
      JSON.stringify(manifest, null, 2),
      "utf-8"
    );

    console.log(`\n======================================================`);
    console.log(`✅ BACKUP COMPLETED SUCCESSFULLY!`);
    console.log(`📊 Total Documents Saved: ${manifest.totalDocuments}`);
    console.log(`📂 Location: ${backupDir}`);
    console.log(`======================================================\n`);
  } catch (err: any) {
    console.error(`\n❌ Backup failed with error:`, err?.message || err);
    process.exit(1);
  } finally {
    await client.close();
  }
}

runBackup();
