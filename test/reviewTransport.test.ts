import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { once } from "node:events";
import { type ClientHttp2Session, connect, createServer } from "node:http2";
import { createReviewPost } from "../src/reviewTransport";

// Keep the local HTTP/2 fixture direct even on CI hosts configured with a proxy.
const proxyKeys = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"];
let savedProxy: Record<string, string | undefined>;
beforeEach(() => {
  savedProxy = Object.fromEntries(proxyKeys.map((key) => [key, process.env[key]]));
  for (const key of proxyKeys) delete process.env[key];
});
afterEach(() => {
  for (const key of proxyKeys) {
    if (savedProxy[key] === undefined) delete process.env[key];
    else process.env[key] = savedProxy[key];
  }
});
const url = "https://api.typesafe.ai/v1/systemone";
const opts = (body: string, signal = new AbortController().signal) => ({
  method: "POST" as const,
  headers: { "Content-Type": "application/json" },
  body,
  signal,
});

test("independent review streams share a connection, preserve response status, and abort individually", async () => {
  const server = createServer();
  let started!: () => void;
  const hanging = new Promise<void>((resolve) => {
    started = resolve;
  });
  let connections = 0;
  server.on("session", () => {
    connections++;
  });
  server.on("stream", (stream, headers) => {
    expect(headers[":path"]).toBe("/v1/systemone");
    const chunks: Buffer[] = [];
    stream.on("data", (chunk) => {
      chunks.push(Buffer.from(chunk));
    });
    stream.on("error", () => {});
    stream.on("end", () => {
      const body = Buffer.concat(chunks);
      const text = headers["content-encoding"] === "gzip" ? Buffer.from(Bun.gunzipSync(body)).toString() : body.toString();
      expect(headers["content-encoding"]).toBe(text.length >= 4096 ? "gzip" : undefined);
      if (text === "hang") {
        started();
        return;
      }
      if (text === "empty") {
        stream.respond({ ":status": 204 });
        stream.end();
        return;
      }
      if (text === "busy") {
        stream.respond({ ":status": 429, "retry-after": "1" });
        stream.end("busy");
        return;
      }
      stream.respond({ ":status": 200 });
      stream.end(text);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let session: ClientHttp2Session | undefined;
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP server");
    const post = createReviewPost(() => {
      session = connect(`http://127.0.0.1:${address.port}`);
      return session;
    });
    const ctrl = new AbortController();
    const pending = post(url, opts("hang", ctrl.signal));
    await hanging;
    const ok = await post(url, opts("original JSON payload"));
    expect(await ok.text()).toBe("original JSON payload");
    const large = JSON.stringify({ code: "const π = 1;\n".repeat(600) });
    expect(await (await post(url, opts(large))).text()).toBe(large);
    ctrl.abort();
    await expect(pending).rejects.toThrow();
    const busy = await post(url, opts("busy"));
    expect(busy.status).toBe(429);
    expect(busy.headers.get("retry-after")).toBe("1");
    expect(await busy.text()).toBe("busy");
    expect((await post(url, opts("empty"))).status).toBe(204);
    expect(connections).toBe(1);
  } finally {
    session?.destroy();
    server.close();
  }
});

test("custom endpoints and configured proxies use fetch", async () => {
  const old = process.env.HTTPS_PROXY;
  const mock = spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  const post = createReviewPost(() => {
    throw Error("unexpected direct connection");
  });
  try {
    await post("https://example.invalid/v1/systemone", opts("{}"));
    process.env.HTTPS_PROXY = "http://example.invalid";
    await post(url, opts("{}"));
    expect(mock).toHaveBeenCalledTimes(2);
  } finally {
    if (old === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = old;
    mock.mockRestore();
  }
});

test("a failed HTTP/2 session does not replay the submitted review and later requests can use fetch", async () => {
  // Reserve an ephemeral port and close it. Connecting to it exercises a refused session.
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server");
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  const mock = spyOn(globalThis, "fetch").mockResolvedValue(new Response("fallback"));
  try {
    const post = createReviewPost(() => connect(`http://127.0.0.1:${address.port}`));
    await expect(post(url, opts("first", AbortSignal.timeout(1500)))).rejects.toThrow();
    expect(mock).toHaveBeenCalledTimes(0);
    expect(await (await post(url, opts("second"))).text()).toBe("fallback");
    expect(mock).toHaveBeenCalledTimes(1);
  } finally {
    mock.mockRestore();
  }
});
