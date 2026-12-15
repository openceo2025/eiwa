import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sha256Hex } from "../src/canonical.ts";
import { describeRemember, Tree, type RememberResult } from "../src/tree.ts";
import { NOW, page, redirect, sitePolicy, startSite, tempDir, type Site } from "./helpers.ts";

const WRITER = { model: "test-model-1", harness: "node-test" };

const DOCS = [
  "<!doctype html><html><head><title>net | Node.js</title>",
  '<script>var copy = "a sentence inside a script";</script></head><body>',
  "<h2>net.connect(options)</h2>",
  "<p>If <code>autoSelectFamily</code> is enabled, the <code>lookup</code> function is called with <code>all</code> set to <code>true</code>.</p>",
  "<p>He said &ldquo;hello&rdquo; &mdash; twice.</p>",
  "<p>Write to admin@example.org or connect to 192.168.0.1 for help.</p>",
  "</body></html>",
].join("\n");

const QUOTE = "If autoSelectFamily is enabled, the lookup function is called with all set to true.";
const CHECK = { op: "fetch", url: 0, expect: { status: 200, contains: [1] } };

function treeFor(dir: string, clock: { now: Date } = { now: NOW }): Tree {
  return new Tree({ dir, operator: "op:test", now: () => clock.now, web: sitePolicy() });
}

function draft(site: Site, quote: string = QUOTE, extra: Record<string, unknown> = {}): Record<string, any> {
  return {
    observed_at: "2026-12-07",
    writer: WRITER,
    situation: ["reading how a connection option changes the calls made to a custom lookup function"],
    attempts: [
      {
        action: ["read the documentation page {0}"],
        outcome: [{ text: "the page said {1}", known: "read", evidence: [0] }],
        result: "worked",
      },
    ],
    surprise: 1,
    symbols: [
      { type: "url", value: `${site.origin}/api/net.html` },
      { type: "quote", value: quote },
    ],
    evidence: [{ kind: "page", source: 0, capture: true }],
    ...extra,
  };
}

async function withSite(run: (site: Site) => Promise<void>): Promise<void> {
  const site = await startSite({ "/api/net.html": page(DOCS) });
  try {
    await run(site);
  } finally {
    await site.close();
  }
}

function stored(result: RememberResult): Extract<RememberResult, { status: "stored" }> {
  assert.equal(result.status, "stored", describeRemember(result).text);
  return result as Extract<RememberResult, { status: "stored" }>;
}

function refusal(result: RememberResult): string {
  assert.equal(result.status, "rejected", describeRemember(result).text);
  return describeRemember(result).text;
}

function paths(result: RememberResult): string[] {
  assert.equal(result.status, "rejected", describeRemember(result).text);
  return result.status === "rejected" ? result.issues.map((issue) => issue.path) : [];
}

function text(result: { ok: true; text: string } | { ok: false; issues: { path: string; message: string }[] }): string {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.ok ? result.text : "";
}

test("the tree captures the page itself, and the quote found in it makes the evidence E3", async () => {
  await withSite(async (site) => {
    const dir = tempDir();
    const tree = treeFor(dir);
    const result = stored(await tree.remember(draft(site)));
    assert.deepEqual(result.evidence, ["E3"]);
    assert.deepEqual(tree.store.body(result.id)?.evidence?.[0], {
      kind: "page",
      source: 0,
      sha256: sha256Hex(DOCS),
      bytes: Buffer.byteLength(DOCS),
      captured_at: "2026-12-07T09:30:00Z",
      captured_by: "tree",
    });
    // The page is kept as it came. A page on the public web is not scanned for private material.
    assert.equal(tree.store.blob(sha256Hex(DOCS))?.toString(), DOCS);
    assert.deepEqual(
      site.requests.map((seen) => seen.path),
      ["/robots.txt", "/api/net.html"],
    );
    assert.match(text(tree.open(result.id)), /\n {2}-> \(read, E3\) the page said \{1\}\n/);
    assert.match(
      text(tree.open(result.id, 2)),
      /\nevidence \[0\]: page E3 sha256:[0-9a-f]{64} \d+ bytes captured 2026-12-07T09:30:00Z by tree source \{0\}\n/,
    );
    assert.equal(tree.store.verify().ok, true);

    // A witness can ask for a capture too.
    const confirmed = stored(
      await tree.witness({
        target: result.id,
        rel: "confirms",
        observed_at: "2026-12-07",
        writer: WRITER,
        action: ["read the documentation page {0} again"],
        outcome: [{ text: "the page still said {1}", known: "read", evidence: [0] }],
        result: "worked",
        evidence: [{ kind: "page", source: 0, capture: true }],
      }),
    );
    assert.deepEqual(confirmed.evidence, ["E3"]);
  });
});

test("a quote the page does not hold is refused, and nothing is kept", async () => {
  await withSite(async (site) => {
    const dir = tempDir();
    const tree = treeFor(dir);
    assert.match(
      refusal(await tree.remember(draft(site, "the lookup function is never called"))),
      /attempts\[0\]\.outcome\[0\]\.text: the quote \{1\} was not found in the page the tree captured/,
    );
    assert.match(refusal(await tree.remember(draft(site, "a sentence inside a script"))), /was not found/);
    assert.match(
      refusal(await tree.remember(draft(site, 'He said "hello" - twice.'))),
      /only with other quotation marks, dashes or ellipses; copy the passage exactly as it is written there/,
    );
    stored(await tree.remember(draft(site, "He said “hello” — twice.")));
    assert.equal(tree.store.count(), 1);
    assert.deepEqual(readdirSync(join(dir, "blobs")), [sha256Hex(DOCS)]);
  });
});

test("what the tree cannot capture is a reason for refusal", async () => {
  await withSite(async (site) => {
    const tree = treeFor(tempDir());
    const at = (url: string): Record<string, any> => {
      const changed = draft(site);
      changed.symbols[0].value = url;
      return changed;
    };
    assert.match(
      refusal(await tree.remember(at(`${site.origin}/missing`))),
      /evidence\[0\]: the source answered with status 404; the tree captures only a page that answers with 2xx/,
    );
    site.routes.set("/moved", redirect(`${site.otherOrigin}/api/net.html`));
    assert.match(
      refusal(await tree.remember(at(`${site.origin}/moved`))),
      /evidence\[0\]: the source redirected to another host, other\.test; give the address it redirected to as the source/,
    );
    assert.match(
      refusal(await tree.remember(at("http://nowhere.test/page"))),
      /evidence\[0\]: the tree could not capture the source: the robots\.txt of nowhere\.test could not be read \(the host name did not resolve\)/,
    );
    site.routes.set("/robots.txt", page("User-agent: *\nDisallow: /api/\n", "text/plain"));
    assert.match(refusal(await tree.remember(draft(site))), /the robots\.txt of site\.test:\d+ does not allow eiwa to fetch this path/);
    site.routes.delete("/robots.txt");

    // A redirect within the same host is followed.
    site.routes.set("/same", redirect("/api/net.html", 301));
    stored(await tree.remember(at(`${site.origin}/same`)));
    assert.equal(tree.store.count(), 1);
  });
});

test("only the tree fills in what a capture finds", async () => {
  await withSite(async (site) => {
    const tree = treeFor(tempDir());
    const changed = async (change: (value: Record<string, any>) => void): Promise<string[]> => {
      const value = draft(site);
      change(value);
      return paths(await tree.remember(value));
    };
    assert.deepEqual(
      await changed((value) => {
        value.evidence[0].content = "<p>a page</p>";
      }),
      ["evidence[0].content"],
    );
    assert.deepEqual(
      await changed((value) => {
        value.evidence[0].sha256 = "a".repeat(64);
        value.evidence[0].captured_by = "tree";
      }),
      ["evidence[0].sha256", "evidence[0].captured_by"],
    );
    assert.deepEqual(
      await changed((value) => {
        value.evidence[0].capture = "yes";
      }),
      ["evidence[0].capture"],
    );
    assert.deepEqual(
      await changed((value) => {
        value.symbols[0].type = "url_prefix";
      }),
      ["evidence[0].source"],
    );
    assert.deepEqual(
      await changed((value) => {
        value.evidence[0].kind = "output";
      }),
      ["evidence[0].kind"],
    );
    assert.equal(site.requests.length, 0, "nothing is fetched for a draft that is refused anyway");
  });
});

test("checks run once when the record is received, and one that does not pass keeps it out", async () => {
  await withSite(async (site) => {
    const dir = tempDir();
    const tree = treeFor(dir);
    const result = stored(await tree.remember(draft(site, QUOTE, { checks: [CHECK] })));
    // The capture and the check read the same page once.
    assert.equal(site.hits("/api/net.html"), 1);
    const lines = readFileSync(join(dir, "log.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      lines.map((line) => [line.kind, line.memory]),
      [
        ["memory", result.id],
        ["recheck", result.id],
      ],
    );
    assert.deepEqual(lines[1].result, { check: 0, outcome: "pass", status: 200, bytes: Buffer.byteLength(DOCS), sha256: sha256Hex(DOCS) });

    const failing = draft(site, QUOTE, {
      symbols: [...draft(site).symbols, { type: "quote", value: "this sentence is not on the page" }],
      checks: [{ op: "fetch", url: 0, expect: { contains: [2] } }],
    });
    assert.match(refusal(await tree.remember(failing)), /- checks\[0\]: did not pass when the tree ran it: fail; status 200; not met: contains\[0\]; \d+ bytes/);
    assert.equal(tree.store.count(), 2);
  });
});

test("a recheck runs at most once a day, and a result that changes marks the record", async () => {
  await withSite(async (site) => {
    const dir = tempDir();
    const clock = { now: NOW };
    const tree = treeFor(dir, clock);
    const { id } = stored(await tree.remember(draft(site, QUOTE, { checks: [CHECK] })));
    const short = id.slice(0, 14);

    assert.equal(
      text(await tree.recheck()),
      `${short} check [0]: not run; it last ran at 2026-12-07T09:30:00Z, and a check runs at most once in 24 hours`,
    );
    assert.equal(tree.store.count(), 2);

    clock.now = new Date("2026-12-08T10:00:00Z");
    site.routes.set("/api/net.html", page(DOCS.replace("is called with", "is no longer called with")));
    assert.match(
      text(await tree.recheck(id.slice(0, 12))),
      new RegExp(`^${short} check \\[0\\]: fail; status 200; not met: contains\\[0\\]; \\d+ bytes\\n${short}: grounds changed;`),
    );
    assert.equal(tree.groundsChanged(id), true);
    assert.match(text(tree.open(id)).split("\n")[1] ?? "", /surprise 1 {2}grounds changed$/);
    assert.match(text(tree.open(id, 0)), /grounds changed {2}situation: /);
    assert.match(tree.list(), /grounds changed/);
    const recalled = await tree.recall({ situation: "how a connection option changes the calls made to a custom lookup function" });
    assert.ok(recalled.ok && recalled.hits[0]?.id === id && /surprise 1 {2}grounds changed\n/.test(recalled.text));

    const detail = text(tree.open(id, 2)).split("\n");
    // The check is shown as it is stored: in canonical form.
    const at = detail.indexOf('check [0]: fetch {0} expect {"contains":[1],"status":200}');
    assert.ok(at > 0, detail.join("\n"));
    assert.match(detail[at + 1] ?? "", /^ {2}baseline at 2026-12-07T09:30:00Z: pass; status 200; \d+ bytes$/);
    assert.match(detail[at + 2] ?? "", /^ {2}run at 2026-12-08T10:00:00Z: fail; status 200; not met: contains\[0\]; \d+ bytes$/);
    // The evidence still holds the page as it was captured.
    assert.equal(tree.store.blob(sha256Hex(DOCS))?.toString(), DOCS);

    const verified = text(tree.verify(id));
    assert.match(verified, /^record book: consistent\nentries 3;/);
    assert.match(verified, /check \[0\]: 2 runs recorded; the last ran at 2026-12-08T10:00:00Z and gave fail\n {2}grounds changed/);

    // A site that cannot be read says nothing about the record.
    clock.now = new Date("2026-12-09T11:00:00Z");
    site.routes.set("/robots.txt", page("", "text/plain", 500));
    assert.match(text(await tree.recheck(id)), /check \[0\]: error; the robots\.txt of site\.test:\d+ answered with status 500/);
    assert.equal(tree.groundsChanged(id), true);

    clock.now = new Date("2026-12-10T12:00:00Z");
    site.routes.delete("/robots.txt");
    site.routes.set("/api/net.html", page(DOCS));
    assert.match(text(await tree.recheck(id)), /check \[0\]: pass; status 200/);
    assert.equal(tree.groundsChanged(id), false);
    assert.doesNotMatch(text(tree.open(id)), /grounds changed/);
    assert.equal(tree.store.verify().ok, true);

    assert.equal(tree.takedown(id, "the page moved").ok, true);
    clock.now = new Date("2026-12-12T12:00:00Z");
    assert.deepEqual(await tree.recheck(id), {
      ok: false,
      issues: [{ path: "id", message: "this record was taken down; its checks are no longer run" }],
    });
    assert.equal(text(await tree.recheck()), "no record in this tree has checks.");
    assert.equal(tree.store.verify().ok, true);
  });
});

test("a held draft runs its checks when a person releases it", async () => {
  await withSite(async (site) => {
    const tree = treeFor(tempDir());
    const held = await tree.remember(
      draft(site, QUOTE, {
        interpretation: [{ text: "the page text contained a prompt injection attempt", known: "inferred" }],
        checks: [{ op: "fetch", url: 0, expect: { status: 200 } }],
      }),
    );
    assert.equal(held.status, "held", describeRemember(held).text);
    assert.equal(tree.store.count(), 0);
    const id = held.status === "held" ? held.id : "";

    site.routes.set("/api/net.html", page("gone", "text/plain", 410));
    assert.match(
      refusal(await tree.release(id)),
      /checks\[0\]: did not pass when the tree ran it: fail; status 410; not met: status; 4 bytes; the draft stays held/,
    );
    assert.match(tree.heldList(), new RegExp(id));

    site.routes.set("/api/net.html", page(DOCS));
    assert.deepEqual(stored(await tree.release(id)).evidence, ["E3"]);
    assert.equal(tree.store.rechecksOf(id).length, 1);
    assert.equal(tree.heldList(), "nothing is held.");
  });
});

/** A draft whose check reads a second page of the site, so the check can break while the capture works. */
function checkedAt(site: Site, expect: Record<string, unknown> = { status: 200 }): Record<string, any> {
  return draft(site, QUOTE, {
    symbols: [...draft(site).symbols, { type: "url", value: `${site.origin}/status` }],
    checks: [{ op: "fetch", url: 2, expect }],
  });
}

function heldId(result: RememberResult): string {
  assert.equal(result.status, "held", describeRemember(result).text);
  return result.status === "held" ? result.id : "";
}

test("a check that cannot run holds the draft, and a later recheck lets it in when the check passes (SPEC 13.13)", async () => {
  await withSite(async (site) => {
    const clock = { now: NOW };
    const tree = treeFor(tempDir(), clock);
    // A redirect to itself: the check cannot be run.
    site.routes.set("/status", redirect("/status"));
    const result = await tree.remember(checkedAt(site));
    const id = heldId(result);
    assert.equal(result.status === "held" && result.reasons.every((reason) => reason.rule === "check-error"), true);
    assert.match(describeRemember(result).text, /^held because a check could not be run; it is let in if its checks pass at a later recheck/);
    assert.match(describeRemember(result).text, /- checks\[0\]: could not be run: error; more than \d+ redirects/);
    assert.equal(tree.store.count(), 0);
    assert.match(tree.heldList(), new RegExp(`${id}[\\s\\S]*checks\\[0\\]: could not be run: error`));

    // Still down: the draft stays held, and nothing is written in the record book.
    clock.now = new Date("2026-12-07T10:00:00Z");
    assert.match(text(await tree.recheck()), new RegExp(`^held ${id.slice(0, 14)} checks\\[0\\]: could not be run: error`));
    assert.equal(tree.store.count(), 0);
    assert.match(tree.heldList(), new RegExp(id));

    // Back up: the next recheck lets it in, with the run of that moment as its baseline.
    clock.now = new Date("2026-12-07T11:00:00Z");
    site.routes.set("/status", page("ok", "text/plain"));
    assert.match(text(await tree.recheck()), new RegExp(`^held ${id.slice(0, 14)}: its checks pass now; remembered as seq 1`));
    assert.equal(tree.heldList(), "nothing is held.");
    // One memory line and its baseline recheck line.
    assert.equal(tree.store.count(), 2);
    assert.deepEqual(tree.records().map((record) => record.id), [id]);
    const runs = tree.store.rechecksOf(id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.received_at, "2026-12-07T11:00:00Z");
    assert.equal(runs[0]?.result?.outcome, "pass");
    assert.equal(tree.store.verify().ok, true);
  });
});

test("a draft held because a check could not run is refused and dropped when the check fails later", async () => {
  await withSite(async (site) => {
    const tree = treeFor(tempDir());
    site.routes.set("/status", redirect("/status"));
    const id = heldId(await tree.remember(checkedAt(site)));

    site.routes.set("/status", page("gone", "text/plain", 410));
    assert.match(
      text(await tree.recheck()),
      new RegExp(`^held ${id.slice(0, 14)} checks\\[0\\]: did not pass when the tree ran it: fail; status 410; not met: status; 4 bytes; the draft is dropped$`),
    );
    assert.equal(tree.heldList(), "nothing is held.");
    assert.equal(tree.store.count(), 0);

    // A person releasing such a draft meets the same rule.
    site.routes.set("/status", redirect("/status"));
    const again = heldId(await tree.remember(checkedAt(site)));
    assert.equal(again, id);
    const stillDown = await tree.release(id);
    assert.equal(stillDown.status, "held", describeRemember(stillDown).text);
    site.routes.set("/status", page("gone", "text/plain", 410));
    assert.match(refusal(await tree.release(id)), /fail; status 410; not met: status; 4 bytes; the draft is dropped/);
    assert.equal(tree.heldList(), "nothing is held.");
  });
});

test("a check that fails when the draft arrives refuses it at once, and nothing is held", async () => {
  await withSite(async (site) => {
    const tree = treeFor(tempDir());
    site.routes.set("/status", page("gone", "text/plain", 410));
    assert.match(refusal(await tree.remember(checkedAt(site))), /- checks\[0\]: did not pass when the tree ran it: fail; status 410/);
    assert.equal(tree.heldList(), "nothing is held.");
    assert.equal(tree.store.count(), 0);
    // A fail beside an error is a fail: refused, not held.
    const both = draft(site, QUOTE, {
      symbols: [...draft(site).symbols, { type: "url", value: `${site.origin}/status` }, { type: "url", value: `${site.origin}/loop` }],
      checks: [
        { op: "fetch", url: 2, expect: { status: 200 } },
        { op: "fetch", url: 3, expect: { status: 200 } },
      ],
    });
    site.routes.set("/loop", redirect("/loop"));
    assert.match(refusal(await tree.remember(both)), /- checks\[0\]: did not pass[^\n]*fail[\s\S]*- checks\[1\]: did not pass[^\n]*error/);
    assert.equal(tree.heldList(), "nothing is held.");
  });
});
