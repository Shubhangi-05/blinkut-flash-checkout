// Inspect the exact index that would be published. Never print matched values.
import { execFileSync } from "node:child_process";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const files = git("ls-files", "-s", "-z").split("\0").filter(Boolean);
const objects = execFileSync("git", ["cat-file", "--batch"], {
  input: files.map((entry) => entry.split(" ")[1] + "\n").join(""),
  maxBuffer: 64 * 1024 * 1024,
});
let position = 0;
const keys = [
  "AUTH_SECRET",
  "PAYMENT_SECRET",
  "INTERNAL_TOKEN",
  "POSTGRES_PASSWORD",
];
const issues = new Set();
for (const entry of files) {
  const file = entry.slice(entry.indexOf("\t") + 1);
  const end = objects.indexOf(10, position);
  const size = Number(objects.toString("ascii", position, end).split(" ")[2]);
  if (!Number.isSafeInteger(size)) throw Error("Could not inspect index");
  const data = objects.toString("utf8", end + 1, end + 1 + size);
  position = end + size + 2;
  if (file !== ".env.example" && /(^|\/)\.env($|\.)|\.(key|pem)$/i.test(file)) {
    issues.add(file);
    continue;
  }
  if (file === ".env.example") {
    for (const key of keys) {
      const matches = data
        .split(/\r?\n/)
        .filter((line) => line.startsWith(key + "="));
      if (matches.length !== 1 || matches[0] !== key + "=") issues.add(file);
    }
  }
  if (
    /\bwhsec_[a-zA-Z0-9_-]{6,}|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/.test(
      data,
    ) ||
    /postgres(?:ql)?:\/\/[^:\s]+:(?!\$\{)[^@\s]+@/i.test(data) ||
    /\b(?:AUTH_SECRET|PAYMENT_SECRET|INTERNAL_TOKEN|POSTGRES_PASSWORD)\s*(?:=|:)\s*["']?[a-z0-9_-]{6,}(?:["']|\s|$)/im.test(
      data,
    ) ||
    /\b(?:AUTH_SECRET|PAYMENT_SECRET|INTERNAL_TOKEN|POSTGRES_PASSWORD)\s*(?:(?:\|\||\?\?)\s*["']|:-\s*["']?)[a-z0-9_-]{5,}/i.test(
      data,
    )
  )
    issues.add(file);
}
if (issues.size) {
  console.error("Review staged credentials in", [...issues].join(", "));
  process.exitCode = 1;
} else
  console.log(
    "Checked staged deployment credential patterns in",
    files.length,
    "files",
  );
