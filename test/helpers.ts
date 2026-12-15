import { mkdtempSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/canonical.ts";
import type { Memory } from "../src/schema.ts";
import { Tree } from "../src/tree.ts";
import type { WebPolicy } from "../src/web.ts";

export const NOW = new Date("2026-12-07T09:30:00Z");

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "eiwa-test-"));
}

export function newTree(dir: string = tempDir(), operator: string = "op:test"): Tree {
  return new Tree({ dir, operator, now: () => NOW });
}

type Draft = Record<string, any>;

/** SPEC.md 14.1, as a writer would submit it. */
export function chatgptDraft(): Draft {
  return {
    observed_at: "2026-09-15",
    writer: { model: "claude-opus-5", harness: "claude-code-desktop" },
    situation: ["reading the conversation text of a ChatGPT shared-conversation page {0}"],
    scope: { os: "windows-11", browser: "in-app-browser" },
    expectation: [
      { text: "the page is rendered by JavaScript, so its text is not in the initial HTML", known: "recalled" },
    ],
    attempts: [
      {
        reason: [{ text: "a real browser runs the page's JavaScript", known: "recalled" }],
        action: ["opened {0} in a real browser and read the page text immediately"],
        outcome: [{ text: "the page title was present but the body text was empty", known: "ran", evidence: [0] }],
        result: "failed",
      },
      {
        reason: [{ text: "rendering had probably not finished", known: "inferred" }],
        action: ["waited {1} and read the page text again"],
        outcome: [{ text: "the full conversation text was readable", known: "ran", evidence: [1] }],
        result: "worked",
      },
    ],
    interpretation: [{ text: "the conversation is inserted into the page some time after load", known: "inferred" }],
    surprise: 1,
    symbols: [
      { type: "url_prefix", value: "https://chatgpt.com/share/" },
      { type: "duration", value: "3s" },
    ],
    evidence: [
      { kind: "output", content: "title: ChatGPT\nbody: (empty)\n" },
      { kind: "output", content: "title: ChatGPT\nbody: 5 messages\n" },
    ],
    probes: [
      {
        q: "Right after a ChatGPT shared-conversation page loads in a browser, is the conversation text already readable?",
        a: "No. It becomes readable after a short wait.",
      },
    ],
  };
}

/** SPEC.md 14.3. */
export function sshDraft(): Draft {
  return {
    observed_at: "2026-09",
    writer: { model: "claude-opus-5", harness: "claude-code-desktop" },
    situation: ["running several shell commands on a remote Linux host over ssh from a Windows machine"],
    scope: { os: "windows-11", shell: "windows-powershell-5.1", remote_os: "ubuntu-24.04" },
    expectation: [
      {
        text: "a single-quoted command string passed to ssh from PowerShell reaches the remote shell unchanged",
        known: "recalled",
      },
    ],
    attempts: [
      {
        action: ["passed all commands to ssh as one single-quoted PowerShell string that contained double quotes"],
        outcome: [
          {
            text: "the remote bash reported {0}; in the command it echoed back, the double quotes were missing",
            known: "ran",
            evidence: [0],
          },
        ],
        result: "failed",
      },
      {
        reason: [
          { text: "sending the commands on standard input avoids the local shell's argument quoting", known: "inferred" },
        ],
        action: ["ran ssh from Git Bash with {1} and sent the commands on standard input through a quoted heredoc"],
        outcome: [{ text: "every command ran and printed its output", known: "ran", evidence: [1] }],
        result: "worked",
      },
    ],
    interpretation: [
      {
        text: "Windows PowerShell 5.1 removed the embedded double quotes when it passed the argument to the native ssh program",
        known: "inferred",
      },
    ],
    surprise: 2,
    symbols: [
      { type: "error", value: "syntax error near unexpected token `('" },
      { type: "command", value: "ssh <host> 'bash -s' <<'EOF'" },
    ],
    evidence: [
      { kind: "output", content: "bash: -c: line 1: syntax error near unexpected token `('\n" },
      { kind: "output", content: "ok\n" },
    ],
  };
}

/** A canonical body as the tree would complete it from chatgptDraft(), for tests below the tree. */
export function validBody(): Draft {
  const draft = chatgptDraft();
  return {
    v: "eiwa/0",
    lang: "en",
    ...draft,
    writer: { ...draft.writer, operator: "op:test" },
    evidence: draft.evidence.map((item: { kind: string; content: string }) => ({
      kind: item.kind,
      sha256: sha256Hex(item.content),
      bytes: Buffer.byteLength(item.content),
      captured_at: draft.observed_at,
      captured_by: "writer",
    })),
  };
}

export function asMemory(body: Draft): Memory {
  return body as unknown as Memory;
}

export type Handler = (request: IncomingMessage, response: ServerResponse) => void;

/** A web site on this machine, for the tests that would otherwise need the public internet. */
export interface Site {
  port: number;
  /** http://site.test:<port>: the site under the name the tests use. */
  origin: string;
  /** http://other.test:<port>: the same server under another host name. */
  otherOrigin: string;
  /** Handlers by path, or by "<host> <path>" for one host name only. Unknown paths answer 404. */
  routes: Map<string, Handler>;
  requests: { method: string; host: string; path: string; headers: IncomingHttpHeaders }[];
  hits(path: string, host?: string): number;
  close(): Promise<void>;
}

export async function startSite(routes: Record<string, Handler> = {}): Promise<Site> {
  const table = new Map(Object.entries(routes));
  const requests: Site["requests"] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? "/";
    const host = (request.headers.host ?? "").replace(/:\d+$/, "");
    requests.push({ method: request.method ?? "", host, path, headers: request.headers });
    const handler = table.get(`${host} ${path}`) ?? table.get(path);
    if (handler) handler(request, response);
    else {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    origin: `http://site.test:${port}`,
    otherOrigin: `http://other.test:${port}`,
    routes: table,
    requests,
    hits: (path, host) => requests.filter((seen) => seen.path === path && (host === undefined || seen.host === host)).length,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A complete answer with a length, as most servers send it. */
export function page(body: string | Buffer, type: string = "text/html; charset=utf-8", status: number = 200): Handler {
  return (_, response) => {
    response.writeHead(status, { "content-type": type, "content-length": Buffer.byteLength(body) });
    response.end(body);
  };
}

export function redirect(location: string, status: number = 302): Handler {
  return (_, response) => {
    response.writeHead(status, { location });
    response.end();
  };
}

export function encoded(body: Buffer, encoding: string, type: string = "text/plain"): Handler {
  return (_, response) => {
    response.writeHead(200, { "content-type": type, "content-encoding": encoding, "content-length": body.length });
    response.end(body);
  };
}

/**
 * The names the tests use, resolved to the local site; every other name fails to resolve. Only
 * 127.0.0.1 may be reached, so a name given another address is refused like a private one.
 */
export function sitePolicy(names: Record<string, string> = {}): Partial<WebPolicy> {
  const table: Record<string, string> = { "site.test": "127.0.0.1", "other.test": "127.0.0.1", ...names };
  return {
    allowAddress: (address) => address === "127.0.0.1",
    resolve: async (hostname) => {
      const address = table[hostname];
      if (address === undefined) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
      return [{ address, family: isIP(address) }];
    },
    hostIntervalMs: 0,
    timeoutMs: 3_000,
  };
}
