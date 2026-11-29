const http = require("node:http");
const https = require("node:https");
const { pipeline } = require("node:stream");

// Set CODEX_RELAY_UPSTREAM to override the default ikuncode base URL.
// Set CODEX_RELAY_JETBRAINS_MODEL to use a different model for JetBrains requests.
// Set the Codex provider's base_url to http://127.0.0.1:8787.
const host = "127.0.0.1";
const port = Number(process.env.CODEX_RELAY_PORT ?? 8787);
const upstream = new URL(
  process.env.CODEX_RELAY_UPSTREAM ?? "https://sg.duboku.top",
);
const jetBrainsModel = process.env.CODEX_RELAY_JETBRAINS_MODEL?.trim();
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("CODEX_RELAY_PORT must be an integer from 1 to 65535");
}
if (
  upstream.protocol !== "https:" &&
  !(upstream.protocol === "http:" && loopbackHosts.has(upstream.hostname))
) {
  throw new Error(
    "CODEX_RELAY_UPSTREAM must use HTTPS or a local HTTP endpoint",
  );
}
if (
  upstream.username ||
  upstream.password ||
  upstream.search ||
  upstream.hash
) {
  throw new Error(
    "CODEX_RELAY_UPSTREAM must be a base URL without credentials, query, or fragment",
  );
}

const upstreamPath = upstream.pathname.replace(/\/+$/, "");
const transport = upstream.protocol === "https:" ? https : http;
const hopByHopHeaders = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

function forwardHeaders(headers) {
  const result = { ...headers };
  const connectionHeaders = (headers.connection ?? "").split(",");
  for (const name of connectionHeaders) {
    delete result[name.trim().toLowerCase()];
  }
  for (const name of hopByHopHeaders) {
    delete result[name];
  }
  return result;
}

function sendError(response, status, message) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify({ error: { message } }));
}

async function readRequestWithModel(request, model) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  const original = Buffer.concat(chunks);
  let payload;
  try {
    payload = JSON.parse(original.toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return original;
    throw error;
  }
  if (typeof payload?.model !== "string" || payload.model === model) {
    return original;
  }
  payload.model = model;
  return Buffer.from(JSON.stringify(payload));
}

const server = http.createServer(async (request, response) => {
  const route =
    /^\/(?:v1\/)?((?:responses|models)(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*)(\?[^#]*)?$/.exec(
      request.url ?? "",
    );
  if (!route) {
    sendError(response, 404, "Use /responses or /models");
    return;
  }

  const [, endpoint, query = ""] = route;
  const originator = request.headers.originator;
  const isJetBrains =
    typeof originator === "string" &&
    /^(?:air-plugin|jetbrains(?:\.[a-z0-9_-]+)*)$/i.test(originator);
  const client = isJetBrains ? "JetBrains" : "other client";
  const description = `[${client}] ${request.method} /${endpoint}`;
  const headers = forwardHeaders(request.headers);
  delete headers.host;

  let body;
  const readableJson =
    /^application\/json(?:\s*;|$)/i.test(headers["content-type"] ?? "") &&
    /^(?:identity)?$/i.test(headers["content-encoding"] ?? "");
  if (
    jetBrainsModel &&
    isJetBrains &&
    request.method === "POST" &&
    readableJson &&
    (endpoint === "responses" || endpoint === "responses/compact")
  ) {
    try {
      body = await readRequestWithModel(request, jetBrainsModel);
    } catch {
      if (!response.destroyed)
        sendError(response, 400, "Could not read the request body");
      return;
    }
    headers["content-length"] = String(body.length);
  }

  const outbound = transport.request(
    upstream,
    {
      method: request.method,
      path: `${upstreamPath}/${endpoint}${query}`,
      headers,
    },
    (incoming) => {
      const requestId = incoming.headers["x-request-id"];
      const requestLabel =
        typeof requestId === "string" && /^[\w.-]{1,100}$/.test(requestId)
          ? ` request_id=${requestId}`
          : "";
      console.log(`${description} -> ${incoming.statusCode}${requestLabel}`);
      response.writeHead(incoming.statusCode, forwardHeaders(incoming.headers));
      response.flushHeaders();
      pipeline(incoming, response, (error) => {
        if (error && !outbound.destroyed) {
          outbound.destroy();
        }
      });
    },
  );

  outbound.on("error", (error) => {
    if (response.destroyed) return;
    if (response.headersSent) {
      response.destroy(error);
      return;
    }
    console.error(`${description} -> 502 (${error.code ?? error.name})`);
    sendError(response, 502, "Could not connect to the upstream API");
  });

  request.on("error", () => outbound.destroy());
  response.on("close", () => {
    if (!response.writableFinished) outbound.destroy();
  });
  if (body === undefined) {
    request.pipe(outbound);
  } else {
    outbound.end(body);
  }
});

server.on("error", (error) => {
  console.error(
    `Cannot listen on ${host}:${port} (${error.code ?? error.name})`,
  );
  process.exitCode = 1;
});
server.listen(port, host, () => {
  console.log(
    `Codex relay listening on http://${host}:${port} → ${upstream.origin}${upstreamPath}`,
  );
});
