import { createServer } from "node:http";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { classify as mockClassify } from "./mock-ai.mjs";

export const MODEL_TIMEOUT_MS = 300;
export const MAX_BODY_BYTES = 64 * 1024;
// After a 413 the server keeps reading and discarding the rest of the body for a while,
// like nginx's lingering close, so the client gets to read the reply before the connection closes.
export const LINGER_MAX_BYTES = 1024 * 1024;
export const LINGER_MAX_MS = 5_000;
export const TOPICS = new Set(["delivery", "pricing", "other"]);

const html = await readFile(new URL("./index.html", import.meta.url));

const MANUAL_REVIEW = Object.freeze({ status: "manual_review", topic: null, draft: null });
const INVALID_INPUT = Object.freeze({ status: "invalid_input" });
const TOO_LARGE = Object.freeze({ status: "too_large" });

class ModelTimeoutError extends Error {}

function json(response, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    ...headers,
  });
  response.end(payload);
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads the request body up to `limit` bytes.
 * Returns the body as a string, or null as soon as it grows past the limit.
 * Reading stops at that point, so a client cannot keep the server reading an endless body.
 */
function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const stop = () => {
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        stop();
        request.pause();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      stop();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onError = (error) => {
      stop();
      reject(error);
    };
    request.on("data", onData);
    request.on("end", onEnd);
    request.on("error", onError);
  });
}

/**
 * Discards what is left of a rejected body, up to LINGER_MAX_BYTES or LINGER_MAX_MS.
 * Past either bound the connection is closed, so an endless body cannot hold the server.
 */
function discardRest(request) {
  let discarded = 0;
  const close = () => request.socket.destroy();
  const timer = setTimeout(close, LINGER_MAX_MS);
  const done = () => clearTimeout(timer);
  request.on("data", (chunk) => {
    discarded += chunk.length;
    if (discarded > LINGER_MAX_BYTES) {
      done();
      close();
    }
  });
  request.on("end", done);
  request.on("close", done);
  request.resume();
}

/**
 * Validates the client's request body.
 * Returns the trimmed request text, or null when the input is invalid.
 */
export function parseTriageInput(body) {
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isPlainObject(payload) || typeof payload.text !== "string") return null;
  const text = payload.text.trim();
  return text === "" ? null : text;
}

/**
 * Validates raw model output. This is the only place where AI output is accepted.
 * Only `topic` and `draft` are taken; any other field the model returns is dropped.
 * Returns { ok: true, topic, draft } or { ok: false, reason }.
 */
export function parseModelOutput(raw) {
  if (typeof raw !== "string") return { ok: false, reason: "bad_json" };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "bad_json" };
  }
  if (!isPlainObject(parsed)) return { ok: false, reason: "bad_json" };
  const { topic, draft } = parsed;
  if (typeof topic !== "string" || !TOPICS.has(topic)) return { ok: false, reason: "bad_topic" };
  if (typeof draft !== "string" || draft.trim() === "") return { ok: false, reason: "empty_draft" };
  return { ok: true, topic, draft: draft.trim() };
}

/**
 * Calls the model and gives up after `timeoutMs`.
 * The signal asks the model to stop; the race keeps the limit even if the model ignores it.
 */
export async function callModel(classify, text, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new ModelTimeoutError(`Model did not answer within ${timeoutMs} ms`));
    }, timeoutMs);
  });
  const answer = (async () => classify(text, { signal: controller.signal }))();
  try {
    return await Promise.race([answer, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs one triage: model call plus output validation.
 * Never throws: every model failure becomes manual_review.
 * The log line carries only the reason, never the request text.
 */
export async function triage(text, { classify, timeoutMs, logger }) {
  let raw;
  try {
    raw = await callModel(classify, text, timeoutMs);
  } catch (error) {
    const reason = error instanceof ModelTimeoutError ? "timeout" : "provider_error";
    logger.warn(`triage: manual_review reason=${reason}`);
    return MANUAL_REVIEW;
  }
  const result = parseModelOutput(raw);
  if (!result.ok) {
    logger.warn(`triage: manual_review reason=${result.reason}`);
    return MANUAL_REVIEW;
  }
  return { status: "ready", topic: result.topic, draft: result.draft };
}

async function handleTriage(request, response, options) {
  const declaredTooLarge = Number(request.headers["content-length"]) > MAX_BODY_BYTES;
  const body = declaredTooLarge ? null : await readBody(request, MAX_BODY_BYTES);
  if (body === null) {
    json(response, 413, TOO_LARGE);
    return discardRest(request);
  }
  const text = parseTriageInput(body);
  if (text === null) return json(response, 400, INVALID_INPUT);
  return json(response, 200, await triage(text, options));
}

/**
 * The path of a request target without its query string, or null if it does not parse.
 * Follows the Node docs for message.url: a fixed origin is prepended, the Host header is not trusted.
 */
function pathnameOf(url) {
  try {
    return new URL(`http://localhost${url}`).pathname;
  } catch {
    return null;
  }
}

export function createApp({
  classify = mockClassify,
  timeoutMs = MODEL_TIMEOUT_MS,
  logger = console,
} = {}) {
  const options = { classify, timeoutMs, logger };
  return createServer(async (request, response) => {
    const path = pathnameOf(request.url);
    if (request.method === "GET" && path === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }
    if (request.method !== "POST" || path !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }
    try {
      await handleTriage(request, response, options);
    } catch (error) {
      logger.error(`triage: unexpected ${error?.name ?? "error"}`);
      if (!response.headersSent) json(response, 500, { status: "server_error" });
      else response.destroy();
    }
  });
}

const runDirectly =
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (runDirectly) {
  createApp().listen(Number(process.env.PORT || 3000), "127.0.0.1");
}
