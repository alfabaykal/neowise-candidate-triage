import { describe, it, before, after, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { once } from "node:events";
import { connect } from "node:net";
import { classify as mockClassify } from "../mock-ai.mjs";
import {
  createApp,
  parseModelOutput,
  parseTriageInput,
  LINGER_MAX_BYTES,
  LINGER_MAX_MS,
  MAX_BODY_BYTES,
  MODEL_TIMEOUT_MS,
} from "../server.mjs";

const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };
const INVALID_INPUT = { status: "invalid_input" };
const TOO_LARGE = { status: "too_large" };

function createLogger() {
  const lines = [];
  const write = (line) => lines.push(line);
  return { lines, warn: write, error: write };
}

/** Starts the app on a free port. Resolves once the server is listening. */
async function startApp(options) {
  const server = createApp(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

/** Sends a raw request body and resolves with the status and parsed JSON reply. */
function send(server, { method = "POST", path = "/api/triage", body = "", chunks } = {}) {
  const { port } = server.address();
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, method, path, headers: { "Content-Type": "application/json" } },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const isJson = res.headers["content-type"]?.startsWith("application/json");
          resolve({ status: res.statusCode, body: isJson ? JSON.parse(text) : text });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (chunks) {
      // Several writes without Content-Length: the body goes out chunked.
      for (const chunk of chunks) req.write(chunk);
      req.end();
    } else {
      req.end(body);
    }
  });
}

const triage = (server, text) => send(server, { body: JSON.stringify({ text }) });

/**
 * Opens a raw TCP connection and starts a chunked POST /api/triage on it.
 * A raw socket keeps writing whatever the server answers, so the test decides what the client does.
 * `reply` resolves with the parsed answer, `closed` once the connection is gone.
 */
async function startUpload(server) {
  const { port } = server.address();
  const accepted = once(server, "connection");
  const socket = connect(port, "127.0.0.1");
  await once(socket, "connect");
  const [serverSide] = await accepted;
  // Writing after the server closed the connection fails with EPIPE or ECONNRESET: expected here.
  socket.on("error", () => {});
  let closed = false;
  const closedPromise = new Promise((resolve) => {
    socket.on("close", () => {
      closed = true;
      resolve();
    });
  });
  let received = "";
  const reply = new Promise((resolve) => {
    socket.on("data", (data) => {
      received += data.toString("utf8");
      const headerEnd = received.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const head = received.slice(0, headerEnd);
      const length = Number(/content-length: (\d+)/i.exec(head)[1]);
      const body = received.slice(headerEnd + 4);
      if (Buffer.byteLength(body) < length) return;
      resolve({ status: Number(head.split(" ")[1]), body: JSON.parse(body) });
    });
  });
  socket.write("POST /api/triage HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n");
  const upload = {
    reply,
    closed: closedPromise,
    isClosed: () => closed,
    /** Bytes the server has read from this connection so far. */
    serverBytesRead: () => serverSide.bytesRead,
    /** Sends `data` as one chunk of the chunked body. Returns false when the socket buffer is full. */
    write(data) {
      const frame = Buffer.concat([Buffer.from(`${data.length.toString(16)}\r\n`), data, Buffer.from("\r\n")]);
      return socket.write(frame);
    },
    /** Keeps writing whenever the socket accepts more, until the connection closes. */
    writeUntilClosed() {
      const data = Buffer.alloc(64 * 1024, "a");
      const pump = () => {
        while (!closed && upload.write(data));
      };
      socket.on("drain", pump);
      pump();
    },
  };
  return upload;
}

/** A classify that reports when it was called and hands the test its signal. */
function spyClassify(inner) {
  let resolveCalled;
  const called = new Promise((resolve) => (resolveCalled = resolve));
  const classify = (text, options) => {
    resolveCalled(options.signal);
    return inner(text, options);
  };
  return { classify, called };
}

describe("parseModelOutput", () => {
  it("accepts a valid answer and keeps only topic and draft", () => {
    const raw = JSON.stringify({ topic: "pricing", draft: "  Ответ  ", extra: "x" });
    assert.deepEqual(parseModelOutput(raw), { ok: true, topic: "pricing", draft: "Ответ" });
  });

  it("rejects text that is not JSON", () => {
    assert.deepEqual(parseModelOutput("model output is not JSON"), { ok: false, reason: "bad_json" });
  });

  it("rejects JSON that is not an object", () => {
    for (const raw of ["null", "[]", "42", '"text"']) {
      assert.deepEqual(parseModelOutput(raw), { ok: false, reason: "bad_json" }, raw);
    }
  });

  it("rejects a non-string answer", () => {
    assert.deepEqual(parseModelOutput(undefined), { ok: false, reason: "bad_json" });
    assert.deepEqual(parseModelOutput({ topic: "other", draft: "x" }), { ok: false, reason: "bad_json" });
  });

  it("rejects an unknown or missing topic", () => {
    for (const topic of ["refund", "", undefined, 1, "toString", "Delivery"]) {
      const raw = JSON.stringify({ topic, draft: "Ответ" });
      assert.deepEqual(parseModelOutput(raw), { ok: false, reason: "bad_topic" }, String(topic));
    }
  });

  it("rejects an empty, blank or non-string draft", () => {
    for (const draft of ["", "  ", "\n\t", undefined, null, 5]) {
      const raw = JSON.stringify({ topic: "other", draft });
      assert.deepEqual(parseModelOutput(raw), { ok: false, reason: "empty_draft" }, String(draft));
    }
  });
});

describe("parseTriageInput", () => {
  it("returns trimmed text", () => {
    assert.equal(parseTriageInput('{"text":"  Где заказ?  "}'), "Где заказ?");
  });

  it("rejects invalid input", () => {
    for (const body of ["", "{", "null", "[]", "1", '"text"', "{}", '{"text":5}', '{"text":""}', '{"text":"   "}']) {
      assert.equal(parseTriageInput(body), null, body);
    }
  });
});

describe("POST /api/triage", () => {
  let server;
  let logger;

  // The model timer runs on a mocked clock: it fires only when a test advances it,
  // so no test depends on real time or on machine load.
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(async () => {
    mock.timers.reset();
    if (server) {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
      server = undefined;
    }
  });

  async function start(options = {}) {
    logger = createLogger();
    server = await startApp({ logger, ...options });
  }

  describe("with the provided mock model", () => {
    beforeEach(() => start());

    it("classifies a delivery request", async () => {
      const reply = await triage(server, "Когда будет доставка заказа?");
      assert.equal(reply.status, 200);
      assert.equal(reply.body.status, "ready");
      assert.equal(reply.body.topic, "delivery");
      assert.equal(typeof reply.body.draft, "string");
      assert.notEqual(reply.body.draft.trim(), "");
      assert.deepEqual(Object.keys(reply.body).sort(), ["draft", "status", "topic"]);
    });

    it("classifies a pricing request", async () => {
      const reply = await triage(server, "Какая цена на подписку?");
      assert.equal(reply.status, 200);
      assert.equal(reply.body.status, "ready");
      assert.equal(reply.body.topic, "pricing");
    });

    it("classifies any other request as other", async () => {
      const reply = await triage(server, "Здравствуйте!");
      assert.equal(reply.body.status, "ready");
      assert.equal(reply.body.topic, "other");
    });

    for (const [marker, reason] of [
      ["[error]", "provider_error"],
      ["[bad-json]", "bad_json"],
      ["[bad-topic]", "bad_topic"],
      ["[empty-draft]", "empty_draft"],
    ]) {
      it(`returns manual_review for ${marker}`, async () => {
        const text = `Доставка ${marker} секретный текст`;
        const reply = await triage(server, text);
        assert.equal(reply.status, 200);
        assert.deepEqual(reply.body, MANUAL_REVIEW);
        assert.deepEqual(logger.lines, [`triage: manual_review reason=${reason}`]);
        assert.ok(logger.lines.every((line) => !line.includes("секретный")));
      });
    }

    it("returns 400 for invalid input", async () => {
      for (const body of [
        JSON.stringify({ text: "" }),
        JSON.stringify({ text: "   \n " }),
        JSON.stringify({}),
        JSON.stringify({ text: 42 }),
        JSON.stringify({ text: null }),
        JSON.stringify(null),
        JSON.stringify(["text"]),
        "{\"text\": ",
        "",
      ]) {
        const reply = await send(server, { body });
        assert.equal(reply.status, 400, body);
        assert.deepEqual(reply.body, INVALID_INPUT, body);
      }
    });

    it("returns 413 for a body over the size limit", async () => {
      const body = JSON.stringify({ text: "a".repeat(MAX_BODY_BYTES) });
      const reply = await send(server, { body });
      assert.equal(reply.status, 413);
      assert.deepEqual(reply.body, TOO_LARGE);
    });

    it("returns 413 for a chunked body over the size limit", async () => {
      const part = "a".repeat(16 * 1024);
      const chunks = ['{"text":"', ...Array(5).fill(part), '"}'];
      const reply = await send(server, { chunks });
      assert.equal(reply.status, 413);
      assert.deepEqual(reply.body, TOO_LARGE);
    });

    it("closes the connection once an endless oversized body passes the discard limit", async () => {
      const upload = await startUpload(server);
      upload.writeUntilClosed();
      // The discard timer runs on the mocked clock and is never advanced here,
      // so only the byte limit can close this connection.
      await upload.closed;
      assert.ok(upload.serverBytesRead() > MAX_BODY_BYTES + LINGER_MAX_BYTES);
    });

    it("answers 413 and closes the connection when an oversized body stalls", async () => {
      const upload = await startUpload(server);
      upload.write(Buffer.alloc(MAX_BODY_BYTES + 1, "a"));
      const reply = await upload.reply;
      assert.equal(reply.status, 413);
      assert.deepEqual(reply.body, TOO_LARGE);
      assert.equal(upload.isClosed(), false);
      mock.timers.tick(LINGER_MAX_MS);
      await upload.closed;
    });

    it("accepts a chunked body under the size limit", async () => {
      const reply = await send(server, { chunks: ['{"text":"', "Доставка", '"}'] });
      assert.equal(reply.status, 200);
      assert.equal(reply.body.topic, "delivery");
    });

    it("keeps GET / and 404", async () => {
      const page = await send(server, { method: "GET", path: "/" });
      assert.equal(page.status, 200);
      assert.match(page.body, /<form/);
      const missing = await send(server, { method: "GET", path: "/nope" });
      assert.equal(missing.status, 404);
      assert.deepEqual(missing.body, { status: "not_found" });
    });

    it("routes by path and ignores the query string", async () => {
      const page = await send(server, { method: "GET", path: "/?utm_source=mail" });
      assert.equal(page.status, 200);
      assert.match(page.body, /<form/);
      const reply = await send(server, {
        path: "/api/triage?source=form",
        body: JSON.stringify({ text: "Когда доставка?" }),
      });
      assert.equal(reply.status, 200);
      assert.equal(reply.body.topic, "delivery");
    });
  });

  describe("model timeout", () => {
    it(`returns manual_review when the mock model is slower than ${MODEL_TIMEOUT_MS} ms`, async () => {
      const spy = spyClassify(mockClassify);
      await start({ classify: spy.classify });
      const pending = triage(server, "Доставка [timeout]");
      const signal = await spy.called;

      mock.timers.tick(MODEL_TIMEOUT_MS - 1);
      assert.equal(signal.aborted, false);
      mock.timers.tick(1);
      assert.equal(signal.aborted, true);

      const reply = await pending;
      assert.equal(reply.status, 200);
      assert.deepEqual(reply.body, MANUAL_REVIEW);
      assert.deepEqual(logger.lines, ["triage: manual_review reason=timeout"]);
    });

    it("keeps the limit when the model ignores the abort signal", async () => {
      const spy = spyClassify(() => new Promise(() => {}));
      await start({ classify: spy.classify });
      const pending = triage(server, "Цена");
      const signal = await spy.called;

      mock.timers.tick(MODEL_TIMEOUT_MS);
      assert.equal(signal.aborted, true);

      const reply = await pending;
      assert.deepEqual(reply.body, MANUAL_REVIEW);
      assert.deepEqual(logger.lines, ["triage: manual_review reason=timeout"]);
    });

    it("treats a model that throws synchronously as a provider error", async () => {
      await start({
        classify: () => {
          throw new Error("boom");
        },
      });
      const reply = await triage(server, "Цена");
      assert.deepEqual(reply.body, MANUAL_REVIEW);
      assert.deepEqual(logger.lines, ["triage: manual_review reason=provider_error"]);
      // The model timer must be cleared: once the limit passes, nothing else may fire.
      mock.timers.tick(MODEL_TIMEOUT_MS);
    });

    it("passes trimmed text to the model", async () => {
      const seen = [];
      await start({
        classify: async (text) => {
          seen.push(text);
          return JSON.stringify({ topic: "other", draft: "Ок" });
        },
      });
      const reply = await triage(server, "  Привет  ");
      assert.equal(reply.body.status, "ready");
      assert.deepEqual(seen, ["Привет"]);
    });
  });
});
