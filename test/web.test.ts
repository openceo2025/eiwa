import assert from "node:assert/strict";
import { test } from "node:test";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { DEFAULT_POLICY, fetchUrl, FetchError, isPublicAddress, USER_AGENT, Web, type WebPolicy } from "../src/web.ts";
import { encoded, page, redirect, sitePolicy, startSite } from "./helpers.ts";

function policy(extra: Partial<WebPolicy> = {}, names: Record<string, string> = {}): WebPolicy {
  return { ...DEFAULT_POLICY, ...sitePolicy(names), ...extra };
}

async function refused(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof FetchError, String(error));
    assert.match(error.message, pattern);
    return true;
  });
}

test("only addresses on the public internet count as public", () => {
  for (const address of ["93.184.215.14", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "2a00:1450:4001:80b::200e"]) {
    assert.equal(isPublicAddress(address), true, address);
  }
  for (const address of [
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.8",
    "192.0.2.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.51.100.7",
    "203.0.113.9",
    "224.0.0.251",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    // IPv4-mapped forms are refused even for a public address: the tree connects to plain IPv4.
    "::ffff:93.184.215.14",
    "64:ff9b::7f00:1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "fe80::1%eth0",
    "ff02::1",
    "2001:db8::1",
    "2002:7f00:1::1",
    "2001::1",
    "3fff::1",
    "localhost",
    "",
    "not an address",
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test("the tree reads with GET, as eiwa, without cookies or credentials", async () => {
  const site = await startSite({ "/page": page("<p>hello</p>") });
  try {
    const response = await fetchUrl(`${site.origin}/page#part`, policy());
    assert.equal(response.status, 200);
    assert.equal(response.url, `${site.origin}/page`);
    assert.equal(response.body.toString(), "<p>hello</p>");
    assert.equal(response.contentType, "text/html; charset=utf-8");
    assert.equal(response.redirects, 0);
    const [seen] = site.requests;
    assert.equal(seen?.method, "GET");
    assert.equal(seen?.path, "/page");
    assert.equal(seen?.headers["user-agent"], USER_AGENT);
    assert.equal(seen?.headers.cookie, undefined);
    assert.equal(seen?.headers.authorization, undefined);
    assert.match(String(seen?.headers["accept-encoding"]), /gzip/);
    await refused(fetchUrl(`http://user:pw@site.test:${site.port}/page`, policy()), /user name or password/);
    await refused(fetchUrl("ftp://site.test/page", policy()), /only http and https/);
    await refused(fetchUrl("/page", policy()), /not an absolute URL/);
    assert.equal(site.requests.length, 1);
  } finally {
    await site.close();
  }
});

test("an address that is not public is refused before anything connects", async () => {
  const site = await startSite({ "/": page("inside") });
  const strict: WebPolicy = { ...DEFAULT_POLICY, timeoutMs: 3_000 };
  const resolvingTo = (...addresses: string[]): WebPolicy => ({
    ...strict,
    resolve: async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
  });
  try {
    await refused(fetchUrl(`http://127.0.0.1:${site.port}/`, strict), /127\.0\.0\.1 is not a public address/);
    await refused(fetchUrl(`http://[::1]:${site.port}/`, strict), /::1 is not a public address/);
    // A name that looks public but resolves inside, in either family, or partly inside.
    await refused(fetchUrl(`http://example.test:${site.port}/`, resolvingTo("127.0.0.1")), /resolves to an address that is not public/);
    await refused(fetchUrl(`http://example.test:${site.port}/`, resolvingTo("::ffff:127.0.0.1")), /not public/);
    await refused(fetchUrl(`http://example.test:${site.port}/`, resolvingTo("93.184.215.14", "10.0.0.1")), /not public/);
    await refused(fetchUrl(`http://example.test:${site.port}/`, resolvingTo()), /the host name did not resolve/);
    await refused(fetchUrl(`http://nowhere.test:${site.port}/`, policy()), /the host name did not resolve/);
    assert.equal(site.requests.length, 0);
  } finally {
    await site.close();
  }
});

test("redirects are followed by hand and every hop is checked again", async () => {
  const site = await startSite({
    "/r1": redirect("/r2", 302),
    "/r2": redirect("/final", 301),
    "/final": page("done"),
    "/loop": redirect("/loop"),
    "/inside": redirect("http://inner.test/"),
    "/file": redirect("file:///etc/hosts", 307),
  });
  try {
    const followed = await fetchUrl(`${site.origin}/r1`, policy());
    assert.equal(followed.url, `${site.origin}/final`);
    assert.equal(followed.requested, `${site.origin}/r1`);
    assert.equal(followed.redirects, 2);
    assert.equal(followed.body.toString(), "done");

    await refused(fetchUrl(`${site.origin}/loop`, policy({ maxRedirects: 3 })), /more than 3 redirects/);
    assert.equal(site.hits("/loop"), 4);
    await refused(fetchUrl(`${site.origin}/inside`, policy({}, { "inner.test": "10.0.0.1" })), /inner\.test resolves to an address that is not public/);
    await refused(fetchUrl(`${site.origin}/file`, policy()), /only http and https/);
    site.routes.set("/userinfo", redirect(`http://user:secret@site.test:${site.port}/final`));
    await refused(fetchUrl(`${site.origin}/userinfo`, policy()), /user name or password/);
    assert.equal(site.hits("/final"), 1);
  } finally {
    await site.close();
  }
});

test("one deadline covers the fetch, and a body is limited after it is decompressed", async () => {
  const big = "x".repeat(5_000);
  const site = await startSite({
    "/slow": (_, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.write("partial");
    },
    "/big": page(big, "text/plain"),
    "/chunked": (_, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.write(big.slice(0, 2_500));
      response.end(big.slice(2_500));
    },
    "/bomb": encoded(gzipSync(Buffer.alloc(1_000_000)), "gzip"),
    "/gzip": encoded(gzipSync("compressed text"), "gzip"),
    "/deflate": encoded(deflateSync("compressed text"), "deflate"),
    "/br": encoded(brotliCompressSync("compressed text"), "br"),
    "/broken": encoded(Buffer.from("this is not gzip"), "gzip"),
    "/odd": encoded(Buffer.from("data"), "compress"),
  });
  try {
    const started = Date.now();
    await refused(fetchUrl(`${site.origin}/slow`, policy({ timeoutMs: 300 })), /no complete answer within 300 ms/);
    assert.ok(Date.now() - started < 2_000);
    await refused(fetchUrl(`${site.origin}/big`, policy({ maxBytes: 1_000 })), /larger than 1000 bytes/);
    await refused(fetchUrl(`${site.origin}/chunked`, policy({ maxBytes: 1_000 })), /larger than 1000 bytes/);
    await refused(fetchUrl(`${site.origin}/bomb`, policy({ maxBytes: 100_000 })), /larger than 100000 bytes/);
    for (const path of ["/gzip", "/deflate", "/br"]) {
      assert.equal((await fetchUrl(`${site.origin}${path}`, policy())).body.toString(), "compressed text", path);
    }
    await refused(fetchUrl(`${site.origin}/broken`, policy()), /gzip body could not be decoded/);
    await refused(fetchUrl(`${site.origin}/odd`, policy()), /content encoding the tree does not read/);
  } finally {
    await site.close();
  }
});

test("robots.txt is read once per site and honored on every hop", async () => {
  const site = await startSite({
    "/robots.txt": page("User-agent: *\nDisallow: /private\n", "text/plain"),
    "/public": page("public"),
    "/private/page": page("private"),
    "/hop": redirect("/private/page"),
  });
  try {
    const web = new Web(policy());
    assert.equal((await web.get(`${site.origin}/public`)).body.toString(), "public");
    await refused(web.get(`${site.origin}/private/page`), /robots\.txt of site\.test:\d+ does not allow eiwa to fetch this path/);
    await refused(web.get(`${site.origin}/hop`), /does not allow eiwa/);
    // Within one operation a URL is fetched once.
    await web.get(`${site.origin}/public`);
    assert.equal(site.hits("/robots.txt"), 1);
    assert.equal(site.hits("/public"), 1);
    assert.equal(site.hits("/private/page"), 0);
    assert.equal(web.requests, 3);

    // A group for eiwa by name comes before the group for every robot.
    site.routes.set("/robots.txt", page("User-agent: *\nAllow: /\n\nUser-agent: eiwa\nDisallow: /\n", "text/plain"));
    await refused(new Web(policy()).get(`${site.origin}/public`), /does not allow eiwa/);

    // A server error means nothing may be fetched for now; a missing file means no rules.
    site.routes.set("/robots.txt", page("", "text/plain", 503));
    await refused(new Web(policy()).get(`${site.origin}/public`), /robots\.txt of site\.test:\d+ answered with status 503/);
    site.routes.delete("/robots.txt");
    assert.equal((await new Web(policy()).get(`${site.origin}/private/page`)).status, 200);
  } finally {
    await site.close();
  }
});

test("requests to one host are spaced apart", async () => {
  const site = await startSite({ "/a": page("a"), "/b": page("b") });
  try {
    const web = new Web(policy({ hostIntervalMs: 150 }));
    const started = Date.now();
    await web.get(`${site.origin}/a`);
    await web.get(`${site.origin}/b`);
    // robots.txt, then /a, then /b: two intervals.
    assert.ok(Date.now() - started >= 270, `${Date.now() - started} ms`);
  } finally {
    await site.close();
  }
});
