import { MongoClient, type Collection, type Db } from 'mongodb';

export interface UserResultsDocument {
  firebase_uid: string;
  semesters_data: Record<string, unknown>;
  selected_semester_key: string | null;
  created_at?: Date;
  updated_at: Date;
}

const globalForMongo = globalThis as typeof globalThis & {
  _mongoClientPromise?: Promise<MongoClient>;
  _mongoIndexEnsured?: Promise<void>;
};

function getMongoClientPromise(): Promise<MongoClient> {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error('MONGODB_URI is not configured. Add it to .env.local.');
  }

  if (!globalForMongo._mongoClientPromise) {
    const client = new MongoClient(uri, {
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 10000,
      connectTimeoutMS: 10000,
    });
    globalForMongo._mongoClientPromise = client.connect().catch((err) => {
      // Clear cached promise on failure so subsequent requests can retry
      globalForMongo._mongoClientPromise = undefined;
      throw err;
    });
  }

  return globalForMongo._mongoClientPromise;
}

export async function getMongoDatabase(): Promise<Db> {
  const client = await getMongoClientPromise();
  const dbName = process.env.MONGODB_DB?.trim();
  return dbName ? client.db(dbName) : client.db();
}

export async function getUserResultsCollection(): Promise<Collection<UserResultsDocument>> {
  const db = await getMongoDatabase();
  const collection = db.collection<UserResultsDocument>('user_results');

  if (!globalForMongo._mongoIndexEnsured) {
    globalForMongo._mongoIndexEnsured = collection
      .createIndex({ firebase_uid: 1 }, { unique: true })
      .then(() => undefined)
      .catch((err) => {
        globalForMongo._mongoIndexEnsured = undefined;
        throw err;
      });
  }
  await globalForMongo._mongoIndexEnsured;

  return collection;
}
