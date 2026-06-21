"use strict";

const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs");
const path = require("node:path");
const { URL } = require("node:url");

const ENV_FILE_PATH = path.join(__dirname, ".env");

function getEnvConfigGuide() {
  return [
    "Env configuration guide:",
    `1. Create a .env file in the project root: ${ENV_FILE_PATH}`,
    "2. Add the required variables:",
    "",
    "LISTEN_HOST=127.0.0.1",
    "LISTEN_PORT=8787",
    "UPSTREAM_BASE_URL=https://example.com",
    "",
    "3. Start the project with: npm start",
  ].join("\n");
}

function createEnvConfigError(message) {
  return new Error(`${message}\n\n${getEnvConfigGuide()}`);
}

function parseEnvValue(value) {
  const trimmed = value.trim();
  const quote = trimmed[0];
  if ((quote === '"' || quote === "'") && trimmed.endsWith(quote)) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function loadEnvFile(filePath = ENV_FILE_PATH) {
  if (!fs.existsSync(filePath)) {
    throw createEnvConfigError(`Missing .env file: ${filePath}`);
  }

  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    throw createEnvConfigError(`Could not read .env file: ${error.message}`);
  }

  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const separatorIndex = trimmed.indexOf("=");
    if (separatorIndex === -1) {
      continue;
    }

    const name = trimmed.slice(0, separatorIndex).trim();
    if (!name || process.env[name] !== undefined) {
      continue;
    }

    process.env[name] = parseEnvValue(trimmed.slice(separatorIndex + 1));
  }
}

function getRequiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw createEnvConfigError(`Missing required environment variable: ${name}`);
  }
  return value;
}

function getListenPort() {
  const value = process.env.PORT || getRequiredEnv("LISTEN_PORT");
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw createEnvConfigError("PORT/LISTEN_PORT must be an integer between 1 and 65535");
  }
  return port;
}

function getUpstreamUrl() {
  const value = getRequiredEnv("UPSTREAM_BASE_URL");
  try {
    return new URL(value);
  } catch (error) {
    throw createEnvConfigError(`UPSTREAM_BASE_URL must be a valid URL: ${error.message}`);
  }
}

function exitWithConfigError(error) {
  console.error(error.message);
  process.exit(1);
}

let LISTEN_HOST;
let LISTEN_PORT;
let UPSTREAM;

try {
  loadEnvFile();
  LISTEN_HOST = getRequiredEnv("LISTEN_HOST");
  LISTEN_PORT = getListenPort();
  UPSTREAM = getUpstreamUrl();
} catch (error) {
  exitWithConfigError(error);
}

function getRuntimeConfig() {
  return {
    LISTEN_HOST,
    LISTEN_PORT,
    UPSTREAM_BASE_URL: UPSTREAM.href,
  };
}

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
  console.log("env config:", getRuntimeConfig());
  console.log(`codex local proxy listening on http://${LISTEN_HOST}:${LISTEN_PORT}`);
  console.log(`forwarding to ${UPSTREAM.origin}`);
});
