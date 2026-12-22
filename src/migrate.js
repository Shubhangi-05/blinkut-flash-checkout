import { readFile } from "node:fs/promises";
import { pool } from "./common.js";
await pool.query(
  await readFile(new URL("./schema.sql", import.meta.url), "utf8"),
);
await pool.end();
