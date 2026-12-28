// Replaces the old unique index {bookId, segmentIndex}, which blocks a second
// ingestion version of the same book. Dry run by default; pass --apply to change the database.
import mongoose from "mongoose";
import { connectToDatabase } from "../mongoose";

const OLD_INDEX = "bookId_1_segmentIndex_1";

async function main() {
  const apply = process.argv.includes("--apply");
  await connectToDatabase();
  const collection = mongoose.connection.collection("booksegments");
  const names = (await collection.indexes()).map((index) => index.name);
  console.log(`Database: ${mongoose.connection.name}`);
  console.log(`Current indexes: ${names.join(", ")}`);

  if (!names.includes(OLD_INDEX)) {
    console.log("Old index not present. Nothing to do.");
  } else if (!apply) {
    console.log(`Dry run: would create the versioned unique index, then drop ${OLD_INDEX}.`);
  } else {
    await collection.createIndex(
      { bookId: 1, ingestionVersion: 1, segmentIndex: 1 },
      { unique: true },
    );
    await collection.dropIndex(OLD_INDEX);
    console.log(`Dropped ${OLD_INDEX}. No documents were changed.`);
  }
  await mongoose.disconnect();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
