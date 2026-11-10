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

async function runRestore() {
  const backupRootDir = path.resolve(__dirname, "../../backups");

  try {
    const backupDirs = await fs.readdir(backupRootDir);
    const validBackups = backupDirs
      .filter((d) => d.startsWith("backup_"))
      .sort()
      .reverse();

    if (validBackups.length === 0) {
      console.error(`❌ No backups found in ${backupRootDir}. Please run backup first.`);
      process.exit(1);
    }

    // Pick target backup (default to newest or passed as argument)
    const argBackup = process.argv.find((a) => a.startsWith("--backup="))?.split("=")[1];
    const targetBackupDirName = argBackup || validBackups[0]!;
    const targetDir = path.join(backupRootDir, targetBackupDirName);

    console.log(`\n======================================================`);
    console.log(`♻️  HATEY HAT DATABASE RESTORE UTILITY`);
    console.log(`======================================================`);
    console.log(`📂 Restoring from: ${targetDir}`);
    console.log(`🔌 Target Database: ${dbName}`);

    // Read manifest
    const manifestRaw = await fs.readFile(path.join(targetDir, "manifest.json"), "utf-8");
    const manifest = JSON.parse(manifestRaw);

    console.log(`📅 Backup Creation Date: ${manifest.timestamp}`);
    console.log(`📊 Total Documents in Backup: ${manifest.totalDocuments}`);
    console.log(`⏳ Connecting to MongoDB...`);

    const client = new MongoClient(uri!, { serverSelectionTimeoutMS: 10000 });
    await client.connect();
    const db = client.db(dbName);

    console.log(`✅ Connected. Beginning restoration...\n`);

    for (const [colName, count] of Object.entries(manifest.collections)) {
      const filePath = path.join(targetDir, `${colName}.json`);
      const fileContent = await fs.readFile(filePath, "utf-8");

      // Parse Extended JSON back into full BSON objects
      const documents: any[] = BSON.EJSON.parse(fileContent) as any[];

      if (documents.length > 0) {
        const col = db.collection(colName);
        // Clean replace collection documents with backed up data
        await col.deleteMany({});
        await col.insertMany(documents, { ordered: false });
        console.log(`  📥 [RESTORED] ${colName.padEnd(22)} -> ${String(documents.length).padStart(6)} documents restored`);
      } else {
        console.log(`  ℹ️  [RESTORED] ${colName.padEnd(22)} ->      0 documents (empty collection)`);
      }
    }

    console.log(`\n======================================================`);
    console.log(`✅ DATABASE RESTORE COMPLETED SUCCESSFULLY!`);
    console.log(`======================================================\n`);
    await client.close();
  } catch (err: any) {
    console.error(`\n❌ Restore failed:`, err?.message || err);
    process.exit(1);
  }
}

runRestore();
