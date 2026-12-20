import { migrationsThrough29 } from "./migrationsThrough29.js";
import { migrations30To63 } from "./migrations30To63.js";
import { migrationsFrom64 } from "./migrationsFrom64.js";

// The runner in db.js owns version tracking and transaction boundaries.
export const migrations = [...migrationsThrough29, ...migrations30To63, ...migrationsFrom64];
