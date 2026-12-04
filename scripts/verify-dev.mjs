import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const GATEWAY_TOKEN = "verify-dev-token";
const GROQ_KEY = "verify-dev-groq-key";
const GEMINI_KEY = "verify-dev-gemini-key";
const STARTUP_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 5_000;

async function findFreePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate local port")));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function makeCompletion(id, model, content) {
  return JSON.stringify({
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: 4,
      completion_tokens: 2,
      total_tokens: 6,
    },
  });
}

function generateSelfSignedCert(tmpDir) {
  const keyPath = path.join(tmpDir, "mock-upstream.key");
  const certPath = path.join(tmpDir, "mock-upstream.crt");
  const confPath = path.join(tmpDir, "openssl.cnf");
  fs.writeFileSync(
    confPath,
    [
      "[req]",
      "distinguished_name = dn",
      "x509_extensions = v3_req",
      "prompt = no",
      "[dn]",
      "CN = 127.0.0.1",
      "[v3_req]",
      "subjectAltName = IP:127.0.0.1",
      "basicConstraints = critical,CA:TRUE",
    ].join("\n"),
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-config",
      confPath,
    ],
    { stdio: "ignore" },
  );
  return {
    keyPath,
    certPath,
    key: fs.readFileSync(keyPath, "utf8"),
    cert: fs.readFileSync(certPath, "utf8"),
  };
}

async function startMockUpstreams(tlsOptions) {
  const stats = { groqCalls: 0, geminiCalls: 0, redirectTargetHits: 0 };
  let port = 0;

  const server = https.createServer(tlsOptions, async (req, res) => {
    if (req.url?.startsWith("/redirect-target")) {
      stats.redirectTargetHits += 1;
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: { message: "redirect should not be followed" },
        }),
      );
      return;
    }

    const body = await readJsonBody(req);
    const scenario = body?.messages?.[0]?.content ?? "";

    if (req.url === "/groq/chat/completions") {
      stats.groqCalls += 1;
      if (req.headers.authorization !== `Bearer ${GROQ_KEY}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (scenario === "scenario:fallback-429") {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "rate limited" } }));
        return;
      }
      if (
        scenario === "scenario:primary-redirect" ||
        scenario === "scenario:both-redirect"
      ) {
        res.writeHead(302, {
          Location: `https://127.0.0.1:${port}/redirect-target`,
        });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(makeCompletion("groq-primary-ok", body.model, "primary-ok"));
      return;
    }

    if (req.url === "/gemini/chat/completions") {
      stats.geminiCalls += 1;
      if (req.headers.authorization !== `Bearer ${GEMINI_KEY}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (scenario === "scenario:both-redirect") {
        res.writeHead(302, {
          Location: `https://127.0.0.1:${port}/redirect-target`,
        });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(makeCompletion("gemini-fallback-ok", body.model, "fallback-ok"));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Failed to bind mock upstream server"));
        return;
      }
      port = address.port;
      resolve();
    });
  });

  return { server, port, stats };
}

async function waitForHealth(baseUrl, child, logs, signal) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (child.exitCode !== null) {
      throw new Error(
        `wrangler dev exited early with code ${child.exitCode}\n${logs.join("")}`,
      );
    }
    try {
      const res = await fetch(`${baseUrl}/health`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(1_500)]),
      });
      if (res.ok) {
        const body = await res.json();
        assert.deepEqual(body, { status: "ok", service: "shunt-shim" });
        return;
      }
    } catch {
      signal.throwIfAborted();
      // Worker still starting up.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `Timed out waiting for wrangler dev health check\n${logs.join("")}`,
  );
}

async function postCompletion(baseUrl, scenario, signal) {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${GATEWAY_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "fast",
      messages: [{ role: "user", content: scenario }],
      max_tokens: 8,
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
  });
  const body = await res.json();
  return { status: res.status, body };
}

async function stopProcessGroup(child) {
  if (
    child.exitCode !== null ||
    child.signalCode !== null ||
    child.pid === undefined
  ) {
    return;
  }
  const exited = new Promise((resolve) => {
    child.once("exit", resolve);
  });
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    return;
  }
  const forceTimer = setTimeout(() => {
    if (child.exitCode === null && child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }, 3_000);
  forceTimer.unref();
  await exited;
  clearTimeout(forceTimer);
}

async function main(signal) {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "shunt-shim-verify-dev-"),
  );
  let mockServer;
  let workerProc;
  let failed = false;
  const logs = [];

  try {
    const tls = generateSelfSignedCert(tmpDir);
    const {
      server,
      port: mockPort,
      stats,
    } = await startMockUpstreams({
      key: tls.key,
      cert: tls.cert,
    });
    mockServer = server;
    const workerPort = await findFreePort();
    const envFile = path.join(tmpDir, "verify-dev.vars");

    fs.writeFileSync(
      envFile,
      [
        `GATEWAY_TOKENS=verify-dev:${GATEWAY_TOKEN}`,
        `GROQ_API_KEY=${GROQ_KEY}`,
        `GEMINI_API_KEY=${GEMINI_KEY}`,
        `GROQ_BASE_URL=https://127.0.0.1:${mockPort}/groq`,
        `GEMINI_BASE_URL=https://127.0.0.1:${mockPort}/gemini`,
      ].join("\n"),
      { mode: 0o600 },
    );

    const wranglerBin = path.resolve("node_modules/.bin/wrangler");
    signal.throwIfAborted();
    workerProc = spawn(
      wranglerBin,
      [
        "dev",
        "--ip",
        "127.0.0.1",
        "--port",
        String(workerPort),
        "--env-file",
        envFile,
      ],
      {
        detached: true,
        env: {
          ...process.env,
          NODE_EXTRA_CA_CERTS: tls.certPath,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    workerProc.stdout.on("data", (chunk) => logs.push(chunk.toString()));
    workerProc.stderr.on("data", (chunk) => logs.push(chunk.toString()));

    const baseUrl = `http://127.0.0.1:${workerPort}`;
    await waitForHealth(baseUrl, workerProc, logs, signal);

    const primaryRes = await postCompletion(
      baseUrl,
      "scenario:primary-ok",
      signal,
    );
    assert.equal(
      primaryRes.status,
      200,
      `Expected primary-ok HTTP 200, got ${primaryRes.status}: ${JSON.stringify(primaryRes.body)}`,
    );
    assert.equal(primaryRes.body?.choices?.[0]?.message?.content, "primary-ok");
    assert.equal(stats.groqCalls, 1);
    assert.equal(stats.geminiCalls, 0);

    const fallbackRes = await postCompletion(
      baseUrl,
      "scenario:fallback-429",
      signal,
    );
    assert.equal(
      fallbackRes.status,
      200,
      `Expected fallback-429 HTTP 200, got ${fallbackRes.status}: ${JSON.stringify(fallbackRes.body)}`,
    );
    assert.equal(
      fallbackRes.body?.choices?.[0]?.message?.content,
      "fallback-ok",
    );
    assert.equal(stats.groqCalls, 2);
    assert.equal(stats.geminiCalls, 1);

    const redirectFallbackRes = await postCompletion(
      baseUrl,
      "scenario:primary-redirect",
      signal,
    );
    assert.equal(redirectFallbackRes.status, 200);
    assert.equal(
      redirectFallbackRes.body?.choices?.[0]?.message?.content,
      "fallback-ok",
    );
    assert.equal(stats.redirectTargetHits, 0);

    const bothRedirectRes = await postCompletion(
      baseUrl,
      "scenario:both-redirect",
      signal,
    );
    assert.equal(
      bothRedirectRes.status,
      502,
      `Expected both-redirect HTTP 502, got ${bothRedirectRes.status}: ${JSON.stringify(bothRedirectRes.body)}`,
    );
    assert.equal(bothRedirectRes.body?.error?.code, "bad_gateway");
    assert.equal(stats.redirectTargetHits, 0);

    process.stdout.write(
      `verify-dev: workerd /health and 4 upstream integration scenarios passed (port ${workerPort}).\n`,
    );
  } catch (err) {
    failed = !signal.aborted;
    throw err;
  } finally {
    if (workerProc) {
      await stopProcessGroup(workerProc);
    }
    if (mockServer) {
      mockServer.closeAllConnections();
      await new Promise((resolve) => mockServer.close(() => resolve()));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (failed && logs.length > 0) {
      process.stderr.write(logs.join(""));
    }
  }
}

const controller = new AbortController();
const interrupt = (signal) => {
  if (!controller.signal.aborted) {
    process.exitCode = signal === "SIGINT" ? 130 : 143;
    controller.abort(new Error(`verify-dev interrupted by ${signal}`));
  }
};

process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
try {
  await main(controller.signal);
} catch (error) {
  if (!controller.signal.aborted) {
    throw error;
  }
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
