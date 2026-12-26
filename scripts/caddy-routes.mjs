import { readFileSync } from "node:fs";
const [, , path, domain] = process.argv;
const config = readFileSync(path, "utf8");
const sites = config.match(/^[^\s#][^\n]*\{\s*$/gm) || [];
if (
  sites.length !== 1 ||
  sites[0].trim().split(/\s+/)[0] !== domain ||
  !/reverse_proxy\s+127\.0\.0\.1:8000\s*$/m.test(config) ||
  !/handle\s+@api\s*\{/.test(config)
) {
  throw Error(
    "Custom Caddyfile detected. Add / and /shop/* to the existing Blinkut API path matcher manually.",
  );
}
const matches = config.match(/^[ \t]*@api[ \t]+path[ \t]+[^\n#]+$/gm) || [];
if (matches.length !== 1 || !matches[0].split(/\s+/).includes("/api/*"))
  throw Error("Expected the Blinkut @api path matcher.");
const original = matches[0].trimEnd();
const tokens = original.split(/\s+/);
const next = [
  original,
  ...["/", "/shop/*"].filter((x) => !tokens.includes(x)),
].join(" ");
process.stdout.write(config.replace(original, () => next));
