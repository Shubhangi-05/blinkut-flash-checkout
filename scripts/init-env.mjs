import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

const fresh = () => randomBytes(32).toString("hex");
const config = {
  AUTH_SECRET: fresh(),
  INTERNAL_TOKEN: fresh(),
  POSTGRES_PASSWORD: fresh(),
  PAYMENT_SECRET: process.env.PAYMENT_SECRET || fresh(),
};
const contents = Object.entries(config)
  .map(([key, value]) => key + "=" + value)
  .join("\n");
writeFileSync(new URL("../.env", import.meta.url), contents + "\n", {
  flag: "wx",
  mode: 0o600,
});
console.log("Created ignored .env with deployment-specific credentials.");
