"use strict";

const http = require("node:http");
const https = require("node:https");
const { URL } = require("node:url");

const LISTEN_HOST = process.env.LISTEN_HOST || "127.0.0.1";
const LISTEN_PORT = Number(process.env.PORT || process.env.LISTEN_PORT || 8787);
const UPSTREAM = new URL(process.env.UPSTREAM_BASE_URL || "https://sg.duboku.top");

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

const IMAGE_TOOL_TYPES = new Set([
  "image_generation",
  "image_generation_call",
  "image_generation_preview",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function shouldDropObject(value) {
  if (!isPlainObject(value)) {
    return false;
  }

  if (typeof value.type === "string" && IMAGE_TOOL_TYPES.has(value.type)) {
    return true;
  }

  if (typeof value.name === "string" && value.name.toLowerCase().includes("image_generation")) {
    return true;
  }

  return false;
}

function stripImageGeneration(value, stats) {
  if (Array.isArray(value)) {
    const next = [];
    for (const item of value) {
      if (shouldDropObject(item)) {
        stats.removed += 1;
        continue;
      }
      next.push(stripImageGeneration(item, stats));
    }
    return next;
  }

  if (!isPlainObject(value)) {
    return value;
  }

  const next = {};
  for (const [key, child] of Object.entries(value)) {
    if (shouldDropObject(child)) {
      stats.removed += 1;
      continue;
    }
    next[key] = stripImageGeneration(child, stats);
  }
  return next;
}

function filteredHeaders(headers, bodyLength) {
  const next = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
      next[key] = value;
    }
  }
  next.host = UPSTREAM.host;
  if (bodyLength !== null) {
    next["content-length"] = String(bodyLength);
  }
  return next;
}

function collectBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendText(res, statusCode, text) {
  res.writeHead(statusCode, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

function proxyRequest(req, res, body) {
  const incomingUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const upstreamPath = `${UPSTREAM.pathname.replace(/\/$/, "")}${incomingUrl.pathname}${incomingUrl.search}`;
  const bodyLength = body ? body.length : null;

  const options = {
    protocol: UPSTREAM.protocol,
    hostname: UPSTREAM.hostname,
    port: UPSTREAM.port || (UPSTREAM.protocol === "https:" ? 443 : 80),
    method: req.method,
    path: upstreamPath,
    headers: filteredHeaders(req.headers, bodyLength),
  };

  const transport = UPSTREAM.protocol === "https:" ? https : http;
  const upstreamReq = transport.request(options, (upstreamRes) => {
    const responseHeaders = {};
    for (const [key, value] of Object.entries(upstreamRes.headers)) {
      if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
        responseHeaders[key] = value;
      }
    }

    res.writeHead(upstreamRes.statusCode || 502, responseHeaders);
    upstreamRes.pipe(res);
  });

  upstreamReq.on("error", (error) => {
    if (!res.headersSent) {
      sendText(res, 502, `upstream request failed: ${error.message}\n`);
    } else {
      res.destroy(error);
    }
  });

  if (body && body.length > 0) {
    upstreamReq.write(body);
  }
  upstreamReq.end();
}

async function handleRequest(req, res) {
  if (req.url === "/healthz") {
    sendText(res, 200, "ok\n");
    return;
  }

  let body = null;

  if (req.method !== "GET" && req.method !== "HEAD") {
    body = await collectBody(req);
  }

  if (req.method === "POST" && new URL(req.url, "http://localhost").pathname === "/responses" && body.length > 0) {
    const contentType = String(req.headers["content-type"] || "");
    if (contentType.includes("application/json")) {
      try {
        const parsed = JSON.parse(body.toString("utf8"));
        const stats = { removed: 0 };
        const sanitized = stripImageGeneration(parsed, stats);

        if (stats.removed > 0) {
          body = Buffer.from(JSON.stringify(sanitized), "utf8");
          console.log(`[${new Date().toISOString()}] stripped ${stats.removed} image-generation item(s) from /responses`);
        }
      } catch (error) {
        console.warn(`[${new Date().toISOString()}] could not parse /responses JSON body: ${error.message}`);
      }
    }
  }

  proxyRequest(req, res, body);
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((error) => {
    console.error(`[${new Date().toISOString()}] request failed:`, error);
    if (!res.headersSent) {
      sendText(res, 500, `local proxy failed: ${error.message}\n`);
    } else {
      res.destroy(error);
    }
  });
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`codex local proxy listening on http://${LISTEN_HOST}:${LISTEN_PORT}`);
  console.log(`forwarding to ${UPSTREAM.origin}`);
});
