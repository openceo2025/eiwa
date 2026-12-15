import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http, { type IncomingHttpHeaders } from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import type { Readable, Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { parseRobots } from "./robots.ts";
import { isRecord } from "./schema.ts";
import { decodeBody } from "./text.ts";

/**
 * How the tree reads the public web (SPEC.md 5): GET only, no credentials or cookies, every
 * address checked before connecting, redirects followed by hand with the same check on each hop,
 * one deadline for the whole fetch, a size limit after decompression, and robots.txt honored.
 */

export const USER_AGENT = "eiwa/0 (evidence capture for a shared memory tree of AI agents)";
const ROBOTS_MAX_BYTES = 512 * 1024;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

const DENIED = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  DENIED.addSubnet(network, prefix, "ipv4");
}
// Inside global unicast: protocol assignments (Teredo among them), documentation, 6to4.
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  DENIED.addSubnet(network, prefix, "ipv6");
}
const GLOBAL_UNICAST = new BlockList();
GLOBAL_UNICAST.addSubnet("2000::", 3, "ipv6");

/**
 * True only for an address on the public internet. IPv6 must be global unicast, which leaves out
 * loopback, link-local, unique local, multicast, NAT64 and every IPv4-mapped or -compatible form.
 */
export function isPublicAddress(address: string): boolean {
  try {
    const family = isIP(address);
    if (family === 4) return !DENIED.check(address, "ipv4");
    if (family === 6) return !address.includes("%") && GLOBAL_UNICAST.check(address, "ipv6") && !DENIED.check(address, "ipv6");
  } catch {
    // An address the block list cannot read is not one to connect to.
  }
  return false;
}

export interface WebPolicy {
  /** Whether the tree may connect to an address. */
  allowAddress: (address: string) => boolean;
  /** Every address a host name resolves to. */
  resolve: (hostname: string) => Promise<LookupAddress[]>;
  /** For one fetch, redirects included. */
  timeoutMs: number;
  /** For one body, after decompression. */
  maxBytes: number;
  maxRedirects: number;
  /** Least time between two requests to one host. */
  hostIntervalMs: number;
}

export function systemResolve(hostname: string): Promise<LookupAddress[]> {
  return new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => (error ? reject(error) : resolve(addresses)));
  });
}

export const DEFAULT_POLICY: WebPolicy = {
  allowAddress: isPublicAddress,
  resolve: systemResolve,
  timeoutMs: 15_000,
  maxBytes: 2 * 1024 * 1024,
  maxRedirects: 5,
  hostIntervalMs: 1_000,
};

export class FetchError extends Error {
  readonly url: string;

  constructor(message: string, url: string) {
    super(message);
    this.url = url;
  }
}

export interface WebResponse {
  /** The URL that was asked for. */
  requested: string;
  /** The URL that answered, after redirects. */
  url: string;
  status: number;
  contentType: string | null;
  /** The body after content decoding. */
  body: Buffer;
  redirects: number;
}

/**
 * Node.js asks a custom lookup for every address at once (`all: true`) and skips it for IP
 * literals; both are handled here and in requestOnce.
 */
function guardedLookup(policy: WebPolicy): LookupFunction {
  return (hostname, options, callback) => {
    const refuse = (message: string, code: string): void => {
      callback(Object.assign(new Error(message), { code }), "", 0);
    };
    policy.resolve(hostname).then(
      (addresses) => {
        const first = addresses[0];
        if (first === undefined) return refuse(`${hostname} did not resolve to any address`, "ENOTFOUND");
        if (addresses.some((entry) => !policy.allowAddress(entry.address))) {
          return refuse(`${hostname} resolves to an address that is not public`, "EIWA_NOT_PUBLIC");
        }
        if (options.all) callback(null, addresses);
        else callback(null, first.address, first.family);
      },
      (error: unknown) => refuse(describeError(error), "ENOTFOUND"),
    );
  };
}

function describeError(error: unknown): string {
  const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
  const message = error instanceof Error ? error.message : String(error);
  switch (code) {
    case "EIWA_NOT_PUBLIC":
      return message;
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "the host name did not resolve";
    case "ECONNREFUSED":
      return "the connection was refused";
    case "ECONNRESET":
      return "the connection was reset";
    case "ETIMEDOUT":
      return "the connection timed out";
    default:
      return code === "" ? message : `${code}: ${message}`;
  }
}

function header(headers: IncomingHttpHeaders, name: string): string | null {
  const value = headers[name];
  return typeof value === "string" ? value : null;
}

interface Hop {
  status: number;
  contentType: string | null;
  location: string | null;
  body: Buffer;
}

function requestOnce(url: URL, policy: WebPolicy, deadline: number, maxBytes: number): Promise<Hop> {
  return new Promise((resolve, reject) => {
    const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
    if (isIP(host) !== 0 && !policy.allowAddress(host)) {
      reject(new FetchError(`${host} is not a public address`, url.href));
      return;
    }
    const controller = new AbortController();
    let decoder: Transform | null = null;
    let settled = false;
    const finish = (error: FetchError | null, hop?: Hop): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error !== null || hop === undefined) {
        controller.abort();
        decoder?.destroy();
        reject(error ?? new FetchError("no answer", url.href));
      } else {
        resolve(hop);
      }
    };
    const timer = setTimeout(
      () => finish(new FetchError(`no complete answer within ${policy.timeoutMs} ms`, url.href)),
      Math.max(0, deadline - Date.now()),
    );
    const client = url.protocol === "https:" ? https : http;
    const options: http.RequestOptions = {
      method: "GET",
      agent: false,
      lookup: guardedLookup(policy),
      signal: controller.signal,
      headers: {
        "user-agent": USER_AGENT,
        accept: "text/html, text/plain;q=0.9, application/json;q=0.9, */*;q=0.5",
        "accept-encoding": "gzip, deflate, br",
      },
    };
    const onResponse = (response: http.IncomingMessage): void => {
      const status = response.statusCode ?? 0;
      const location = header(response.headers, "location");
      if (REDIRECTS.has(status) && location !== null && location !== "") {
        finish(null, { status, contentType: null, location, body: Buffer.alloc(0) });
        response.destroy();
        return;
      }
      const tooLarge = (): void => finish(new FetchError(`the body is larger than ${maxBytes} bytes`, url.href));
      const declared = Number(header(response.headers, "content-length") ?? Number.NaN);
      if (Number.isFinite(declared) && declared > maxBytes) return tooLarge();
      const encoding = (header(response.headers, "content-encoding") ?? "identity").trim().toLowerCase();
      if (!["identity", "", "gzip", "x-gzip", "deflate", "br"].includes(encoding)) {
        return finish(new FetchError("the body uses a content encoding the tree does not read", url.href));
      }
      const decoding =
        encoding === "gzip" || encoding === "x-gzip"
          ? createGunzip()
          : encoding === "deflate"
            ? createInflate()
            : encoding === "br"
              ? createBrotliDecompress()
              : null;
      decoder = decoding;
      let received = 0;
      let decoded = 0;
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (received > maxBytes) tooLarge();
      });
      response.on("error", (error) => finish(new FetchError(describeError(error), url.href)));
      decoding?.on("error", () => finish(new FetchError(`the ${encoding} body could not be decoded`, url.href)));
      const source: Readable = decoding === null ? response : response.pipe(decoding);
      source.on("data", (chunk: Buffer) => {
        if (settled) return;
        decoded += chunk.length;
        if (decoded > maxBytes) return tooLarge();
        chunks.push(chunk);
      });
      source.on("end", () => {
        finish(null, { status, contentType: header(response.headers, "content-type"), location: null, body: Buffer.concat(chunks) });
      });
    };
    let request: http.ClientRequest;
    try {
      request = client.request(url, options, onResponse);
    } catch (error) {
      finish(new FetchError(describeError(error), url.href));
      return;
    }
    request.on("error", (error) => finish(new FetchError(describeError(error), url.href)));
    request.end();
  });
}

function target(text: string): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new FetchError("not an absolute URL", text);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new FetchError("only http and https URLs are fetched", text);
  if (url.username !== "" || url.password !== "") throw new FetchError("a URL with a user name or password is not fetched", text);
  url.hash = "";
  return url;
}

export interface FetchOptions {
  maxBytes?: number;
  /** Runs before each request, redirects included; may throw to stop the fetch. */
  beforeHop?: (url: URL) => Promise<void>;
}

/** One GET, following redirects by hand. Throws FetchError with a reason a writer can read. */
export async function fetchUrl(text: string, policy: WebPolicy, options: FetchOptions = {}): Promise<WebResponse> {
  const deadline = Date.now() + policy.timeoutMs;
  const maxBytes = options.maxBytes ?? policy.maxBytes;
  let url = target(text);
  let redirects = 0;
  for (;;) {
    await options.beforeHop?.(url);
    const hop = await requestOnce(url, policy, deadline, maxBytes);
    if (hop.location === null) {
      return { requested: text, url: url.href, status: hop.status, contentType: hop.contentType, body: hop.body, redirects };
    }
    if (redirects >= policy.maxRedirects) throw new FetchError(`more than ${policy.maxRedirects} redirects`, url.href);
    redirects += 1;
    let next: URL;
    try {
      next = new URL(hop.location, url);
    } catch {
      throw new FetchError("a redirect pointed somewhere that is not a URL", url.href);
    }
    url = target(next.href);
  }
}

interface RobotsAnswer {
  allows: (path: string) => boolean;
  /** Why nothing may be fetched from the site, when that is the case. */
  reason: string | null;
}

/**
 * The web as one tree operation sees it: robots.txt read once per site, requests to one host
 * spaced apart, and each URL fetched at most once.
 */
export class Web {
  readonly policy: WebPolicy;
  /** Requests made, robots.txt included. */
  requests = 0;
  private readonly robots = new Map<string, Promise<RobotsAnswer>>();
  private readonly last = new Map<string, number>();
  private readonly pages = new Map<string, Promise<WebResponse>>();

  constructor(policy: WebPolicy = DEFAULT_POLICY) {
    this.policy = policy;
  }

  get(url: string): Promise<WebResponse> {
    let page = this.pages.get(url);
    if (page === undefined) {
      page = fetchUrl(url, this.policy, { beforeHop: (hop) => this.beforeHop(hop) });
      this.pages.set(url, page);
    }
    return page;
  }

  private async beforeHop(url: URL): Promise<void> {
    const robots = await this.robotsFor(url.origin);
    if (!robots.allows(url.pathname + url.search)) {
      throw new FetchError(robots.reason ?? `the robots.txt of ${url.host} does not allow eiwa to fetch this path`, url.href);
    }
    await this.pace(url.host);
  }

  private async pace(host: string): Promise<void> {
    const wait = (this.last.get(host) ?? Number.NEGATIVE_INFINITY) + this.policy.hostIntervalMs - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.last.set(host, Date.now());
    this.requests += 1;
  }

  private robotsFor(origin: string): Promise<RobotsAnswer> {
    let answer = this.robots.get(origin);
    if (answer === undefined) {
      answer = this.loadRobots(origin);
      this.robots.set(origin, answer);
    }
    return answer;
  }

  /** RFC 9309: 4xx means no rules; 5xx or no answer means nothing may be fetched for now. */
  private async loadRobots(origin: string): Promise<RobotsAnswer> {
    const host = new URL(origin).host;
    try {
      const response = await fetchUrl(`${origin}/robots.txt`, this.policy, {
        maxBytes: Math.min(ROBOTS_MAX_BYTES, this.policy.maxBytes),
        beforeHop: (hop) => this.pace(hop.host),
      });
      if (response.status >= 200 && response.status < 300) {
        return { allows: parseRobots(decodeBody(response.body, response.contentType)), reason: null };
      }
      if (response.status >= 400 && response.status < 500) return { allows: () => true, reason: null };
      return {
        allows: () => false,
        reason: `the robots.txt of ${host} answered with status ${response.status}, so the tree does not fetch from that site now`,
      };
    } catch (error) {
      const why = error instanceof FetchError ? error.message : "it could not be fetched";
      return { allows: () => false, reason: `the robots.txt of ${host} could not be read (${why}), so the tree does not fetch from that site now` };
    }
  }
}
