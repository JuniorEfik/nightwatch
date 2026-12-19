import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { getEnv } from "../config/env.js";
import * as schema from "./schema/index.js";

const { Pool } = pg;

export type Database = ReturnType<typeof createDatabase>;

export function createDatabase(connectionString: string = getEnv().DATABASE_URL) {
  const pool = new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000
  });

  const db = drizzle(pool, { schema });
  return Object.assign(db, { pool });
}

let singletonDb: Database | undefined;

export function getDatabase(): Database {
  singletonDb ??= createDatabase();
  return singletonDb;
}

export async function closeDatabase(): Promise<void> {
  if (!singletonDb) return;
  await singletonDb.pool.end();
  singletonDb = undefined;
}
