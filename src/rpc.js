import http from "node:http";
import https from "node:https";

// Node 22's global agents reuse sockets. Drain the response before reuse
// and bound total elapsed time, including time waiting for a connection.
export function postJson(url, body, headers, timeout) {
  const client = url.startsWith("https:") ? https : http;
  return new Promise((resolve, reject) => {
    const req = client.request(
      url,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
        signal: AbortSignal.timeout(timeout),
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (part) => {
          text += part;
        });
        res.once("error", reject);
        res.once("end", () => resolve({ status: res.statusCode, text }));
      },
    );
    req.once("error", reject);
    req.end(body);
  });
}
