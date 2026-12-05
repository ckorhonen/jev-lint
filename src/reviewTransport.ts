// One multiplexed connection for the long-lived hosted PR worker. The edit hook
// and custom endpoints keep the normal fetch transport and proxy configuration.
import { type ClientHttp2Session, connect } from "node:http2";
import { Readable } from "node:stream";

const origin = "https://api.typesafe.ai";
type PostOptions = { body: string; headers: Record<string, string>; signal: AbortSignal; method: "POST" };
export function createReviewPost(openConnection = () => connect(origin)) {
  let session: ClientHttp2Session | undefined;
  let useFetch = false;

  function connection() {
    if (session && !session.closed && !session.destroyed) return session;
    const next = openConnection();
    session = next;
    next.on("error", () => {
      // Later requests use the regular transport. Do not replay a submitted review.
      useFetch = true;
      next.destroy();
    });
    next.on("goaway", () => {
      if (session === next) session = undefined;
      next.close();
    });
    next.unref();
    return next;
  }

  return function reviewPost(url: string, init: PostOptions): Promise<Response> {
    if (
      useFetch ||
      url !== `${origin}/v1/systemone` ||
      ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"].some((k) => process.env[k])
    )
      return fetch(url, init);
    return new Promise((resolve, reject) => {
      init.signal.throwIfAborted();
      const client = connection();
      const compress = init.body.length >= 4096;
      const body = compress ? Bun.gzipSync(init.body, { level: 1 }) : init.body;
      const stream = client.request({
        ":method": "POST",
        ":path": "/v1/systemone",
        ...Object.fromEntries(new Headers(init.headers)),
        ...(compress ? { "content-encoding": "gzip" } : {}),
      });
      const abort = () => stream.destroy(new Error("TypeSafe request aborted"));
      init.signal.addEventListener("abort", abort, { once: true });
      stream.on("error", reject);
      stream.once("close", () => {
        init.signal.removeEventListener("abort", abort);
        // Has no effect once headers have resolved the promise.
        reject(new Error("TypeSafe stream closed before response"));
      });
      stream.once("response", (headers) => {
        const responseHeaders = new Headers();
        if (headers["retry-after"]) responseHeaders.set("retry-after", String(headers["retry-after"]));
        const status = Number(headers[":status"]);
        const empty = status === 204 || status === 205 || status === 304;
        if (empty) stream.resume();
        resolve(new Response(empty ? null : (Readable.toWeb(stream) as unknown as ReadableStream), { status, headers: responseHeaders }));
      });
      stream.end(body);
    });
  };
}
