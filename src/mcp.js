import { createInterface } from "node:readline";
const tool = {
  name: "diagnose_checkout",
  description:
    "Explain checkout errors in one minute from HTTP metrics, previous minute and correlated service logs. Supply ISO time including offset.",
  inputSchema: {
    type: "object",
    properties: { at: { type: "string", format: "date-time" } },
    required: ["at"],
  },
};
for await (const line of createInterface({ input: process.stdin })) {
  let id = null;
  try {
    const req = JSON.parse(line);
    if (req.id === undefined) continue;
    id = req.id;
    let result;
    if (req.method === "initialize")
      result = {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "blinkut-ops", version: "1.0.0" },
      };
    else if (req.method === "ping") result = {};
    else if (req.method === "tools/list") result = { tools: [tool] };
    else if (req.method === "tools/call" && req.params.name === tool.name) {
      const at = new Date(req.params.arguments.at).toISOString();
      const response = await fetch(
        (process.env.OPS_URL || "http://127.0.0.1:8010") +
          "/diagnose?at=" +
          encodeURIComponent(at),
      );
      result = {
        content: [{ type: "text", text: await response.text() }],
        isError: !response.ok,
      };
    } else throw Error("Unsupported method");
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  } catch (e) {
    console.log(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: e.message },
      }),
    );
  }
}
