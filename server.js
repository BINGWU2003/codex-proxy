const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const { pipeline } = require("node:stream");

const ENV_FILE_PATH =
  process.env.CODEX_RELAY_ENV_PATH?.trim() || path.join(__dirname, ".env");

function parseEnvValue(value) {
  const trimmed = value.trim();
  const quote = trimmed[0];
  if (
    trimmed.length >= 2 &&
    (quote === '"' || quote === "'") &&
    trimmed.endsWith(quote)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function loadEnvFile(filePath = ENV_FILE_PATH) {
  if (!fs.existsSync(filePath)) {
    return false;
  }
  const content = fs.readFileSync(filePath, "utf8");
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
  return true;
}

loadEnvFile();

// Configure via .env (see .env.example) or environment variables.
// Set the Codex provider's base_url to http://127.0.0.1:8787.
const host =
  process.env.CODEX_RELAY_HOST?.trim() ||
  process.env.LISTEN_HOST?.trim() ||
  "127.0.0.1";
const port = Number(
  process.env.CODEX_RELAY_PORT ||
    process.env.PORT ||
    process.env.LISTEN_PORT ||
    8787,
);
const upstreamRaw =
  process.env.CODEX_RELAY_UPSTREAM?.trim() ||
  process.env.UPSTREAM_BASE_URL?.trim();
if (!upstreamRaw) {
  throw new Error(
    `Missing CODEX_RELAY_UPSTREAM (or UPSTREAM_BASE_URL). Please copy .env.example to ${ENV_FILE_PATH} and set CODEX_RELAY_UPSTREAM.`,
  );
}
const upstream = new URL(upstreamRaw);
const jetBrainsModel = process.env.CODEX_RELAY_JETBRAINS_MODEL?.trim();
const debugHeaders = /^(?:1|true|yes)$/i.test(
  process.env.CODEX_RELAY_DEBUG ?? "",
);
const profileFilePath =
  process.env.CODEX_RELAY_PROFILE_PATH?.trim() ||
  path.join(__dirname, ".codex-app-profile.json");
const envAppOriginator = process.env.CODEX_RELAY_APP_ORIGINATOR?.trim();
const envAppUserAgent = process.env.CODEX_RELAY_APP_USER_AGENT?.trim();
const envAppVersion = process.env.CODEX_RELAY_APP_VERSION?.trim();
const envAppClientVersion = process.env.CODEX_RELAY_APP_CLIENT_VERSION?.trim();

const DEFAULT_CODEX_APP_ORIGINATOR = "Codex Desktop";
const DEFAULT_CODEX_APP_VERSION = "0.171.0-alpha.13.2";
const DEFAULT_CODEX_APP_CLIENT_VERSION = "26.1120.50957";

const JETBRAINS_ORIGINATOR_RE =
  /^(?:air-plugin(?:[:._-][a-z0-9._-]+)*|jetbrains(?:[:._-][a-z0-9._-]+)*)$/i;
const JETBRAINS_UA_RE =
  /(?:^(?:air-plugin|jetbrains)(?:[:._/-]|\b)|\((?:air-plugin|jetbrains)[^)]*\))/i;
const CODEX_APP_ORIGINATOR_RE =
  /^(?:Codex Desktop|codex_chatgpt_desktop|codex_desktop)$/i;
const CODEX_APP_UA_RE =
  /^(?:Codex Desktop|codex_chatgpt_desktop|codex_desktop)\//i;
const SENSITIVE_HEADER_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key)$/i;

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

function getHeaderString(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return "";
}

function isJetBrainsRequest(headers) {
  const originator = getHeaderString(headers.originator).trim();
  const userAgent = getHeaderString(headers["user-agent"]).trim();
  return (
    JETBRAINS_ORIGINATOR_RE.test(originator) || JETBRAINS_UA_RE.test(userAgent)
  );
}

function isCodexAppRequest(headers) {
  const originator = getHeaderString(headers.originator).trim();
  const userAgent = getHeaderString(headers["user-agent"]).trim();
  return (
    CODEX_APP_ORIGINATOR_RE.test(originator) ||
    (!originator && CODEX_APP_UA_RE.test(userAgent))
  );
}

function loadLearnedCodexAppProfile() {
  try {
    const raw = fs.readFileSync(profileFilePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const profile = {};
    if (typeof parsed.originator === "string" && parsed.originator.trim()) {
      profile.originator = parsed.originator.trim();
    }
    if (typeof parsed.userAgent === "string" && parsed.userAgent.trim()) {
      profile.userAgent = parsed.userAgent.trim();
    }
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      profile.version = parsed.version.trim();
    }
    if (typeof parsed.openaiBeta === "string" && parsed.openaiBeta.trim()) {
      profile.openaiBeta = parsed.openaiBeta.trim();
    }
    return profile;
  } catch {
    return {};
  }
}

const learnedCodexAppProfile = loadLearnedCodexAppProfile();

function saveLearnedCodexAppProfile() {
  try {
    fs.writeFileSync(
      profileFilePath,
      `${JSON.stringify(learnedCodexAppProfile, null, 2)}\n`,
      "utf8",
    );
  } catch (error) {
    console.warn(
      `Could not save Codex App profile to ${profileFilePath}: ${error.message}`,
    );
  }
}

function captureCodexAppProfile(headers) {
  const originator = getHeaderString(headers.originator).trim();
  const userAgent = getHeaderString(headers["user-agent"]).trim();
  const version = getHeaderString(headers.version).trim();
  const openaiBeta = getHeaderString(headers["openai-beta"]).trim();

  let changed = false;
  if (originator && learnedCodexAppProfile.originator !== originator) {
    learnedCodexAppProfile.originator = originator;
    changed = true;
  }
  if (userAgent && learnedCodexAppProfile.userAgent !== userAgent) {
    learnedCodexAppProfile.userAgent = userAgent;
    changed = true;
  }
  if (version && learnedCodexAppProfile.version !== version) {
    learnedCodexAppProfile.version = version;
    changed = true;
  }
  if (openaiBeta && learnedCodexAppProfile.openaiBeta !== openaiBeta) {
    learnedCodexAppProfile.openaiBeta = openaiBeta;
    changed = true;
  }

  if (changed) {
    saveLearnedCodexAppProfile();
    console.log(
      `[Codex App] captured client headers: originator=${JSON.stringify(learnedCodexAppProfile.originator ?? "")} user-agent=${JSON.stringify(learnedCodexAppProfile.userAgent ?? "")}`,
    );
  }
}

function extractVersionFromUserAgent(userAgent) {
  const match = /^[^\s/]+\/([^\s]+)/.exec(userAgent ?? "");
  return match ? match[1] : "";
}

function buildDefaultCodexAppUserAgent(originator, version, clientVersion) {
  const platform =
    process.platform === "win32"
      ? `Windows ${os.release()}`
      : process.platform === "darwin"
        ? `Mac OS ${os.release()}`
        : `Linux ${os.release()}`;
  const arch =
    process.arch === "x64"
      ? "x86_64"
      : process.arch === "arm64"
        ? "aarch64"
        : process.arch;
  return `${originator}/${version} (${platform}; ${arch}) unknown (${originator}; ${clientVersion})`;
}

function rewriteJetBrainsUserAgent(
  originalUserAgent,
  targetOriginator,
  targetVersion,
  targetClientVersion,
) {
  if (!originalUserAgent) {
    return buildDefaultCodexAppUserAgent(
      targetOriginator,
      targetVersion,
      targetClientVersion,
    );
  }
  let rewritten = originalUserAgent.replace(
    /^[^\s/]+\/[^\s]+/,
    `${targetOriginator}/${targetVersion}`,
  );
  rewritten = rewritten.replace(
    /\((?:air-plugin|jetbrains)[^)]*\)\s*$/i,
    `(${targetOriginator}; ${targetClientVersion})`,
  );
  return rewritten;
}

function applyCodexAppHeaders(headers) {
  const targetOriginator =
    envAppOriginator ||
    learnedCodexAppProfile.originator ||
    DEFAULT_CODEX_APP_ORIGINATOR;
  const learnedUaVersion = extractVersionFromUserAgent(
    learnedCodexAppProfile.userAgent,
  );
  const targetVersion =
    envAppVersion ||
    learnedCodexAppProfile.version ||
    learnedUaVersion ||
    DEFAULT_CODEX_APP_VERSION;
  const targetClientVersion =
    envAppClientVersion || DEFAULT_CODEX_APP_CLIENT_VERSION;

  const originalUserAgent = getHeaderString(headers["user-agent"]).trim();
  const targetUserAgent =
    envAppUserAgent ||
    learnedCodexAppProfile.userAgent ||
    rewriteJetBrainsUserAgent(
      originalUserAgent,
      targetOriginator,
      targetVersion,
      targetClientVersion,
    );

  headers.originator = targetOriginator;
  headers["user-agent"] = targetUserAgent;

  if (
    envAppVersion ||
    learnedCodexAppProfile.version ||
    headers.version !== undefined
  ) {
    headers.version = targetVersion;
  }

  if (!headers["openai-beta"] && learnedCodexAppProfile.openaiBeta) {
    headers["openai-beta"] = learnedCodexAppProfile.openaiBeta;
  }
}

function sanitizeHeadersForLog(headers) {
  const sanitized = {};
  for (const [key, value] of Object.entries(headers)) {
    sanitized[key] = SENSITIVE_HEADER_RE.test(key) ? "[REDACTED]" : value;
  }
  return sanitized;
}

function describeActiveCodexAppProfile() {
  if (envAppOriginator || envAppUserAgent || envAppVersion) {
    return `env override (originator=${JSON.stringify(envAppOriginator || learnedCodexAppProfile.originator || DEFAULT_CODEX_APP_ORIGINATOR)})`;
  }
  if (learnedCodexAppProfile.originator || learnedCodexAppProfile.userAgent) {
    return `captured Codex App profile (originator=${JSON.stringify(learnedCodexAppProfile.originator ?? DEFAULT_CODEX_APP_ORIGINATOR)})`;
  }
  return `built-in Codex Desktop default (originator=${JSON.stringify(DEFAULT_CODEX_APP_ORIGINATOR)}, auto-updates on first Codex App request)`;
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
  const isJetBrains = isJetBrainsRequest(request.headers);
  const isCodexApp = !isJetBrains && isCodexAppRequest(request.headers);
  const client = isJetBrains
    ? "JetBrains -> Codex App"
    : isCodexApp
      ? "Codex App"
      : "other client";
  const description = `[${client}] ${request.method} /${endpoint}`;
  const headers = forwardHeaders(request.headers);
  delete headers.host;

  if (isCodexApp) {
    captureCodexAppProfile(headers);
  } else if (isJetBrains) {
    applyCodexAppHeaders(headers);
  }

  if (debugHeaders) {
    console.log(
      `${description} headers=${JSON.stringify(sanitizeHeadersForLog(headers))}`,
    );
  }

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
  console.log(
    `JetBrains client profile: ${describeActiveCodexAppProfile()}`,
  );
});
