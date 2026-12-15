import { PREFIXES } from "./model.mjs";

/** Fixed test sentences for the determinism and speed checks. The last one is a situation of four long sentences (739 characters), near the largest a record allows (4 x 200). */

export const LONG = [
  "running several shell commands on a remote Linux host over ssh from a Windows machine, where each command is passed as one quoted argument and the quoting rules of two shells apply one after the other",
  "the commands include JSON strings with double quotes, dollar signs and backslashes, and some of them are written into files on the remote host with a heredoc before a service is restarted",
  "the local shell is Windows PowerShell 5.1, which changes how double quotes inside native command arguments are passed, while the remote shell is bash with its own expansion rules",
  "a wrong result is not reported as an error by either shell, so the only sign of a quoting mistake is a file on the remote host whose contents differ from what was intended",
].join(" ");

export const TEXTS = [
  "passing a JSON string that contains double quotes as an argument to node -e from Windows PowerShell 5.1",
  "reading the conversation text of a ChatGPT shared-conversation page https://chatgpt.com/share/ in a browser",
  "npm install EPERM rename node_modules windows file locked",
  "A dev server written in Node fails at startup with EADDRINUSE since an older instance still listens on the same port.",
  "git push rejected because the remote contains work that is not present locally",
  "api.github.com 403 rate limit exceeded unauthenticated 60 per hour",
  "Excel で保存した CSV を pandas で読むと UnicodeDecodeError になる",
  "Docker コンテナの中からホストのサービスに localhost で繋がらない",
  "a scheduled nightly job could not locate tools that resolved fine in a login session",
  "HTTP 429 Retry-After ignored immediate retries rate limit backoff",
  "decoding a fetched HTML page whose character set is declared only in a meta tag",
  "writing to one SQLite database from two processes at the same time",
  "x",
  "see <|image|> and <bos> written as plain text inside a sentence",
  LONG.slice(0, 400),
  LONG,
].map((text) => `${PREFIXES.similarity}${text}`);
