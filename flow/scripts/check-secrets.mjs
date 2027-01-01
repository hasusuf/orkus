#!/usr/bin/env node
// check:secrets: finds secrets in the files git would publish. Two checks:
//
//   exact     Every value of 8 or more characters from the local secret sources, when they are there:
//             k8s/secret.yaml, k8s/regcred.yaml and k8s/postgres-secrets.yaml (base64 data decoded), garden.local.env,
//             .env.local and .env (never .env.example). Each value is searched raw, JSON-escaped, URL-encoded, base64
//             and base64url, also inside a longer base64 text. Values are expanded first: the secret fields of JSON
//             values, the lines of private keys, URL passwords, comma separated keys. Keys whose name says config
//             (a URL, host, path, user name...) only give the password inside a URL. NEXT_PUBLIC_ keys are public.
//             The sources are read from this checkout and from the main checkout of the repository.
//   patterns  Private keys, JWTs, cloud and provider keys, connection strings and URLs with a password, Basic and
//             Bearer headers, literal assignments to password, secret, token or key names, and high entropy strings.
//
// .secrets-allowlist lists the pattern findings that are known to be safe: one "path rule reason" per line, no values.
// An exact or forbidden-file finding can never be allowlisted. forbidden-file: a secret source itself is in the files.
//
// Usage: node scripts/check-secrets.mjs [mode] [--allowlist <file>]
//   (no mode)          every tracked file, as it is on disk
//   --staged           the staged files, as staged
//   --tree <rev>       every file of a commit
//   --range <a>..<b>   each commit of the range: the files it adds or changes
//   --commits -        the same for commit ids read from stdin (.githooks/pre-push uses it)
// It prints path, line, rule, and the key name for exact matches. It never prints a value or any part of one.
// Exit 0 when nothing is found, 1 on any finding, 2 for a usage error or when the scan cannot run.

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

export class ScanError extends Error {}

const MIN = 8;

// ---------------------------------------------------------------------------------------------------------------
// Sources and values (exact check)

/** The local secret sources, as paths from a checkout's root. */
export const SECRET_SOURCES = Object.freeze([
  Object.freeze({ file: "k8s/secret.yaml", type: "k8s" }),
  Object.freeze({ file: "k8s/regcred.yaml", type: "k8s" }),
  Object.freeze({ file: "k8s/postgres-secrets.yaml", type: "k8s" }),
  Object.freeze({ file: "garden.local.env", type: "env" }),
  Object.freeze({ file: ".env.local", type: "env" }),
  Object.freeze({ file: ".env", type: "env" }),
]);

/** True for a path that must never be in git: a secret source itself (any .env.*.local too, never .env.example). */
export function isForbiddenPath(file) {
  return (
    /^k8s\/(?:secret|regcred|postgres-secrets)\.yaml$/.test(file) ||
    /(?:^|\/)garden\.local\.env$/.test(file) ||
    /(?:^|\/)\.env(?:\.[^/]*)?\.local$/.test(file) ||
    /(?:^|\/)\.env$/.test(file)
  );
}

const isPlaceholderValue = (value) => /^<[^>]*>$/.test(value) || /^\$\{[^}]*\}$/.test(value) || /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(value);

/**
 * How a source key's value is used, by the key's NAME only: "public" (skipped), "config" (only a password inside a URL
 * is searched) or "secret" (the value and its parts are searched). Unknown names count as secret.
 * @param {string} name
 * @returns {"public" | "config" | "secret"}
 */
export function keyKind(name) {
  if (/^NEXT_PUBLIC_/i.test(name)) return "public";
  if (/SECRET|TOKEN|PASSWORD|PASSWD|KEY|WEBHOOK|CREDENTIAL|PRIVATE|SIGNING|JWKS|COOKIE|DOCKERCONFIG/i.test(name)) return "secret";
  if (/^(?:NODE_ENV|TZ|PORT|HOST|HOSTNAME)$/i.test(name)) return "config";
  if (/_(?:URL|URI|ENDPOINT|HOST|HOSTNAME|PORT|PATH|DIR|FILE|BUCKET|REGION|ORG|PROJECT|PROJECT_ID|NAME|USER|USERNAME|EMAIL|ENV|ENVIRONMENT|MODE|MODEL|LEVEL|TIMEOUT|DB|DATABASE)$/i.test(name)) return "config";
  return "secret";
}

/** JSON fields whose string values are secret (service account keys, JWK private parts, Docker logins). */
const SECRET_FIELDS = /^(?:private_key|private_key_id|client_secret|secret|password|passwd|auth|token|access_token|refresh_token|id_token|api_?key|apikey|identitytoken|registrytoken|d|p|q|dp|dq|qi|k)$/i;

function isPrintable(buffer) {
  if (buffer.length === 0) return false;
  for (const byte of buffer) if (byte < 9 || (byte > 13 && byte < 32) || byte === 127) return false;
  return !buffer.toString("utf8").includes("�");
}

/** The passwords inside URLs of a text (scheme://user:password@host), raw and URL-decoded. */
function urlPasswords(text) {
  const passwords = [];
  for (const match of text.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s:@/'"]*:([^\s@/'"]+)@/gi)) {
    passwords.push(match[1]);
    try {
      const decoded = decodeURIComponent(match[1]);
      if (decoded !== match[1]) passwords.push(decoded);
    } catch {
      // not URL-encoded
    }
  }
  return passwords;
}

function addValue(store, value, label) {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (trimmed.length < MIN || isPlaceholderValue(trimmed)) return;
  let labels = store.get(trimmed);
  if (!labels) store.set(trimmed, (labels = new Set()));
  labels.add(label);
}

function walkJson(store, node, key, depth, field) {
  if (typeof node === "string") {
    if (!SECRET_FIELDS.test(field)) return;
    expandSecret(store, node, key, depth);
    if (/^auth$/i.test(field) && /^[A-Za-z0-9+/]+={0,2}$/.test(node)) {
      // A Docker login: base64 of user:password
      const decoded = Buffer.from(node, "base64");
      const text = isPrintable(decoded) ? decoded.toString("utf8") : "";
      if (text.includes(":")) addValue(store, text.slice(text.indexOf(":") + 1), `${key}(part)`);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) walkJson(store, item, key, depth, field);
    return;
  }
  if (node && typeof node === "object") {
    for (const [name, item] of Object.entries(node)) walkJson(store, item, key, depth, name);
  }
}

/** Adds a secret value and its parts, each labeled with the key name. */
function expandSecret(store, value, key, depth = 0) {
  if (typeof value !== "string" || depth > 4) return;
  const part = `${key}(part)`;
  addValue(store, value, depth === 0 ? key : part);
  const text = value.trim();
  if (/^[[{]/.test(text)) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      // not JSON; the parser's message quotes the text, so it is never shown
    }
    if (parsed !== undefined) walkJson(store, parsed, key, depth + 1, "");
  }
  const pem = text.replace(/\\n/g, "\n");
  for (const match of pem.matchAll(/-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/g)) {
    if (!/PRIVATE KEY/.test(match[1])) continue;
    const lines = match[2].split(/\s+/).filter((line) => line && !line.includes(":"));
    for (const line of lines) addValue(store, line, part);
    addValue(store, lines.join(""), part);
  }
  for (const password of urlPasswords(text)) addValue(store, password, part);
  if (text.length >= 16 && text.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    const decoded = Buffer.from(text, "base64");
    if (isPrintable(decoded)) {
      const inner = decoded.toString("utf8");
      if (/^\s*(?:[[{]|-----BEGIN)/.test(inner)) expandSecret(store, inner, key, depth + 1);
    }
  }
  if (/^[^\s,{}[\]"']+(?:,[^\s,{}[\]"']+)+$/.test(text)) for (const item of text.split(",")) addValue(store, item, part);
}

/**
 * Adds one source key's value to the store, by the key's kind.
 * @param {Map<string, Set<string>>} store
 * @param {string} key
 * @param {string} value
 */
export function addSourceValue(store, key, value) {
  const kind = keyKind(key);
  if (kind === "public") return;
  if (kind === "config") {
    for (const password of urlPasswords(String(value))) addValue(store, password, `${key}(password)`);
    return;
  }
  expandSecret(store, String(value), key);
}

/** NAME=value pairs of an env file (export, quotes and quoted values over several lines). */
export function parseEnv(text) {
  const pairs = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(lines[index]);
    if (!match) continue;
    let value = match[2];
    const quote = value[0];
    if (quote === '"' || quote === "'") {
      let body = value.slice(1);
      const closed = (candidate) => {
        const end = candidate.replace(/\s+$/, "");
        return end.endsWith(quote) && !end.endsWith(`\\${quote}`);
      };
      while (!closed(body) && index + 1 < lines.length) body += `\n${lines[++index]}`;
      body = body.replace(/\s+$/, "");
      if (body.endsWith(quote)) body = body.slice(0, -1);
      value = quote === '"' ? body.replace(/\\n/g, "\n") : body;
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    pairs.push([match[1], value]);
  }
  return pairs;
}

async function loadYaml(file, root) {
  try {
    // The package of the checkout first: a linked copy of this script has no node_modules next to its real path
    return await import(pathToFileURL(createRequire(path.join(root, "package.json")).resolve("yaml")).href);
  } catch {
    // fall through to the packages next to this script
  }
  try {
    return await import("yaml");
  } catch {
    throw new ScanError(`the yaml package is missing (run npm ci): it is needed to read ${file}`);
  }
}

/** [key, value] pairs of the Secret documents of a k8s manifest: data decoded from base64, stringData as it is. */
function k8sSecretPairs(yaml, text, file) {
  const pairs = [];
  let documents;
  try {
    documents = yaml.parseAllDocuments(text);
  } catch {
    throw new ScanError(`cannot parse ${file} as YAML`);
  }
  for (const document of documents) {
    // The parser's messages quote the text, so they are never shown
    if (document.errors?.length) throw new ScanError(`cannot parse ${file} as YAML`);
    let value;
    try {
      value = document.toJS();
    } catch {
      throw new ScanError(`cannot parse ${file} as YAML`);
    }
    if (value?.kind !== "Secret") continue;
    for (const [key, raw] of Object.entries(value.data ?? {})) {
      const stored = String(raw ?? "").replace(/\s+/g, "");
      pairs.push([key, Buffer.from(stored, "base64").toString("utf8"), stored]);
    }
    for (const [key, raw] of Object.entries(value.stringData ?? {})) pairs.push([key, String(raw ?? ""), null]);
  }
  return pairs;
}

/**
 * Reads the secret sources under each root.
 * @param {string[]} roots checkout roots to look in
 * @returns {Promise<{ values: Map<string, Set<string>>, sources: string[] }>}
 */
export async function loadSecretValues(roots) {
  const values = new Map();
  const sources = new Set();
  let yaml = null;
  for (const root of roots) {
    for (const { file, type } of SECRET_SOURCES) {
      const full = path.join(root, file);
      if (!existsSync(full)) continue;
      let text;
      try {
        text = readFileSync(full, "utf8");
      } catch (error) {
        throw new ScanError(`cannot read ${file} (${error?.code ?? "error"})`);
      }
      if (type === "k8s") {
        yaml ??= await loadYaml(file, root);
        for (const [key, value, stored] of k8sSecretPairs(yaml, text, file)) {
          addSourceValue(values, key, value);
          // The stored text too, when it is not the plain base64 of the value (another encoding, or binary)
          if (stored && keyKind(key) === "secret" && stored !== Buffer.from(value, "utf8").toString("base64")) addValue(values, stored, key);
        }
      } else {
        for (const [key, value] of parseEnv(text)) addSourceValue(values, key, value);
      }
      sources.add(file);
    }
  }
  return { values, sources: [...sources] };
}

function base64Core(bytes, offset, url) {
  // The base64 characters that depend on the value's bytes only, when the value sits at a byte offset of 0, 1 or 2
  // inside a longer base64 text
  const padded = Buffer.concat([Buffer.alloc(offset), bytes]);
  let text = padded.toString("base64");
  const rest = padded.length % 3;
  text = text.slice(Math.ceil((8 * offset) / 6), text.length - (rest === 0 ? 0 : rest === 1 ? 3 : 2));
  return url ? text.replace(/\+/g, "-").replace(/\//g, "_") : text;
}

/** The forms a value is searched in (8 or more characters each). */
export function valueForms(value) {
  const forms = new Set([value]);
  const json = JSON.stringify(value).slice(1, -1);
  forms.add(json);
  forms.add(json.replace(/\//g, "\\/"));
  const url = encodeURIComponent(value);
  forms.add(url);
  forms.add(url.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase()));
  forms.add(url.replace(/%20/g, "+"));
  const bytes = Buffer.from(value, "utf8");
  const base64 = bytes.toString("base64");
  forms.add(base64);
  forms.add(base64.replace(/=+$/, ""));
  forms.add(bytes.toString("base64url"));
  for (let offset = 0; offset < 3; offset++) {
    forms.add(base64Core(bytes, offset, false));
    forms.add(base64Core(bytes, offset, true));
  }
  return [...forms].filter((form) => form.length >= MIN);
}

/**
 * A matcher for every form of every value.
 * @param {Map<string, Set<string>>} values
 */
export function buildMatcher(values) {
  const bigram = new Uint8Array(65536);
  const byPrefix = new Map();
  let needles = 0;
  for (const [value, labels] of values) {
    const label = [...labels].sort().join("|");
    for (const form of valueForms(value)) {
      const text = Buffer.from(form, "utf8").toString("latin1");
      bigram[(text.charCodeAt(0) << 8) | text.charCodeAt(1)] = 1;
      const prefix = text.slice(0, MIN);
      let list = byPrefix.get(prefix);
      if (!list) byPrefix.set(prefix, (list = []));
      list.push({ text, label });
      needles++;
    }
  }
  return { values: values.size, needles, bigram, byPrefix };
}

/** Offsets and labels of every value form in a text read as latin1 (one char per byte). */
function exactHits(latin1, matcher) {
  const hits = [];
  if (!matcher || matcher.needles === 0) return hits;
  const { bigram, byPrefix } = matcher;
  const end = latin1.length - MIN;
  for (let index = 0; index <= end; index++) {
    if (!bigram[(latin1.charCodeAt(index) << 8) | latin1.charCodeAt(index + 1)]) continue;
    const list = byPrefix.get(latin1.slice(index, index + MIN));
    if (!list) continue;
    for (const needle of list) if (latin1.startsWith(needle.text, index)) hits.push({ offset: index, label: needle.label });
  }
  return hits;
}

// ---------------------------------------------------------------------------------------------------------------
// Patterns

export function entropy(text) {
  const counts = new Map();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / text.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when a piece of text looks like a word, an identifier or a path part, not a random string. */
function wordish(segment) {
  if (segment.length < 12) return true;
  if (/^[A-Z][A-Z0-9_]*$/.test(segment) && segment.includes("_")) return true;
  if (/^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/.test(segment) && !/\d{5,}/.test(segment) && entropy(segment) < 3.9) return true;
  if (/^[a-z]+(?:[A-Z][a-z0-9]+)+$/.test(segment)) return true;
  if (/^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+$/.test(segment)) return true;
  return false;
}

/**
 * True for a camelCase or PascalCase name whose only digits are a version mark, as in linkProjectV2ToRepository or
 * UpdateProjectV2FieldInput. Every part is a word (a capital and lower case letters, or lower case letters at the start) or a
 * mark V1 to V99, and at least three parts are words of four letters or more. A random token does not have this shape:
 * its digits stand anywhere and its parts are short.
 */
export function versionedIdentifier(token) {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(token)) return false;
  const humps = token.match(/^[a-z]+|[A-Z][a-z]*\d*|\d+/g) ?? [];
  if (humps.join("") !== token) return false;
  let words = 0;
  for (const hump of humps) {
    if (/\d/.test(hump)) {
      if (!/^V\d{1,2}$/.test(hump)) return false;
      continue;
    }
    if (!/^(?:[a-z]{2,}|[A-Z][a-z]+)$/.test(hump)) return false;
    if (hump.length >= 4) words += 1;
  }
  return words >= 3;
}

/** True for a value that is not a literal secret: a placeholder, code, a URL, a path, a number or a plain name. */
function notLiteral(value) {
  const text = value.trim();
  if (/^<.*>$|^\$|^\{\{|^%[a-z]|\$\{|^\*+$|^\.{3}|x{4,}|^your[-_]|^change[-_]?me|^redacted$/i.test(text)) return true;
  if (/^(?:process\.env|import\.meta|env\.)/.test(text)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return true;
  if (/^(?:\/|\.\.?\/|~\/)/.test(text)) return true;
  if (/^\d+(?:[.:]\d+)*$/.test(text)) return true;
  // Names joined by ".", "_" or "-" (cookie names, grant types, fixtures like test-secret); one long word still counts
  if (/^[a-z]+(?:[._-][a-z]+)+$/.test(text)) return true;
  if (/^[a-z]+(?:[A-Z][a-z]+)+$/.test(text) || /^[A-Z][a-z]+(?:[A-Z][a-z]+)+$/.test(text)) return true;
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(text)) return true;
  return false;
}

/** True for a password inside a URL that is only a placeholder or a variable. */
function placeholderPassword(password) {
  return /^(?:\$|<|\{|%|:|\*+$|x+$|\.{3}|your[-_])/i.test(password) || /^(?:password|passwd|pass|pwd|secret|postgres|test|example|changeme|change-me|dummy|fake|redacted)$/i.test(password);
}

function decodeBase64Loose(text) {
  return Buffer.from(text.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("latin1");
}

// The name parts of a secret: password, secret, token, api_key, client_secret, private_key and close variants
const SECRET_WORDS = ["password", "passwd", "pwd", "secret", "token", "api[_-]?key", "apikey", "client[_-]?secret", "private[_-]?key", "access[_-]?key", "auth[_-]?key", "signing[_-]?key", "encryption[_-]?key", "app(?:lication)?[_-]?key", "webhook[_-]?key"];
const SECRET_NAME = `(?:${SECRET_WORDS.join("|")})`;
// A quoted literal: NAME = "value", NAME: 'value', "name": "value", name => `value`
const QUOTED_ASSIGNMENT = new RegExp(`(?<![A-Za-z0-9_.$-])[A-Za-z0-9_.$-]{0,40}${SECRET_NAME}[A-Za-z0-9_.-]{0,40}["']?\\s*(?:=|:|=>|:=|\\?\\?|\\|\\|)\\s*(["'\`])([^"'\`\\s]{8,})\\1`, "gi");
// An unquoted literal on its own line, in env, shell, YAML and text files: NAME=value, NAME: value
const UNQUOTED_ASSIGNMENT = new RegExp(`^[ \\t]*(?:export[ \\t]+|-[ \\t]+)?[A-Za-z0-9_.-]{0,40}${SECRET_NAME}[A-Za-z0-9_.-]{0,40}[ \\t]*[:=][ \\t]*([^\\s"'\`#{}()$;,<>|]{8,})[ \\t]*$`, "gim");
const CODE_FILE = /\.(?:[cm]?[jt]sx?|json|css|scss|sass|less|html|svg|xml|sql|tla|py|go|rs|java|kt|swift|c|h|cpp)$/i;
const LOCKFILE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock)$/;

/**
 * The pattern rules. Each finds a value in a text; group picks the part that is checked, and test (when given)
 * keeps only real candidates.
 */
const RULES = [
  { id: "private-key", re: /-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP) )?PRIVATE KEY(?: BLOCK)?-----(?:\\[rn]|\s)*(?:[A-Za-z0-9+/=]{32,}|Proc-Type:|Version:)/g },
  { id: "private-key", re: /LS0tLS1CRUdJTi[A-Za-z0-9+/]{20,}={0,2}/g, test: (value) => /PRIVATE KEY/.test(decodeBase64Loose(value)) },
  { id: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.(?:[A-Za-z0-9_-]{8,})?/g },
  {
    id: "base64-json",
    re: /\beyJ[A-Za-z0-9+/_-]{30,}={0,2}/g,
    test: (value, match, text) =>
      text[match.index - 1] !== "." &&
      text[match.index + match[0].length] !== "." &&
      /"(?:auths?|password|passwd|secret|client_secret|private_key|token|access_token|refresh_token|api_?key|apikey|credentials?)"\s*:/i.test(decodeBase64Loose(value)),
  },
  { id: "aws-access-key-id", re: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|APKA)[0-9A-Z]{16}\b/g },
  { id: "aws-secret-key", re: /aws_?secret_?access_?key["']?\s*[:=]\s*["']?([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])/gi, group: 1 },
  { id: "gcp-service-account", re: /"private_key"\s*:\s*"-----BEGIN|"type"\s*:\s*"service_account"/g },
  { id: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g },
  { id: "google-oauth-secret", re: /\bGOCSPX-[A-Za-z0-9_-]{20,}/g },
  { id: "backblaze-app-key", re: /\bK00[0-9A-Za-z+/]{28}(?![0-9A-Za-z+/])/g },
  { id: "resend-api-key", re: /\bre_(?=[A-Za-z0-9_]*[A-Z])(?=[A-Za-z0-9_]*[a-z])(?=[A-Za-z0-9_]*\d)[A-Za-z0-9_]{20,}\b/g },
  { id: "webhook-secret", re: /\bwhsec_[A-Za-z0-9+/=]{20,}/g },
  { id: "stripe-live-key", re: /\b(?:sk|rk)_live_[0-9A-Za-z]{10,}/g },
  { id: "github-token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}/g },
  { id: "slack-token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { id: "slack-webhook", re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/g },
  { id: "xai-api-key", re: /\bxai-[A-Za-z0-9]{20,}/g },
  { id: "anthropic-api-key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { id: "openai-api-key", re: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}/g },
  { id: "npm-token", re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { id: "linkedin-secret", re: /\bWPL_AP\d\.[A-Za-z0-9]{8,}\.[A-Za-z0-9+/=]{4,}/g },
  { id: "sentry-token", re: /\bsntry[su]_[A-Za-z0-9+/=_]{20,}/g },
  {
    id: "docker-auth",
    re: /"auth"\s*:\s*"([A-Za-z0-9+/]{12,}={0,2})"/g,
    group: 1,
    test: (value) => {
      const decoded = Buffer.from(value, "base64");
      return isPrintable(decoded) && decoded.toString("utf8").includes(":");
    },
  },
  {
    id: "connection-string-password",
    re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|sqlserver|ftp|sftp|smtps?|ldaps?):\/\/[^\s:@/'"`<>]*:([^\s@/'"`<>]+)@/gi,
    group: 1,
    test: (value) => !placeholderPassword(value),
  },
  { id: "url-credentials", re: /\bhttps?:\/\/[^\s:@/'"`<>]+:([^\s@/'"`<>]+)@/gi, group: 1, test: (value) => !placeholderPassword(value) },
  {
    id: "auth-header",
    re: /\b(?:Basic|Bearer)\s+([A-Za-z0-9._~+/-]{16,}={0,2})/g,
    group: 1,
    // A plain name is no token: Bearer resource_metadata="..." is a challenge parameter
    test: (value) => !wordish(value.replace(/=+$/, "")) && !notLiteral(value),
  },
];

/** Every rule id a finding can have. */
export const RULE_IDS = Object.freeze([...new Set([...RULES.map((rule) => rule.id), "secret-assignment", "high-entropy", "exact", "forbidden-file"])]);
/** The rules an allowlist entry may name: never exact or forbidden-file. */
export const ALLOWLISTABLE_RULES = Object.freeze(RULE_IDS.filter((id) => id !== "exact" && id !== "forbidden-file"));

function highEntropyHits(text) {
  const hits = [];
  for (const match of text.matchAll(/[A-Za-z0-9+/_=-]{24,}/g)) {
    const token = match[0];
    const before = text.slice(Math.max(0, match.index - 12), match.index);
    if (/sha(?:1|256|384|512)-$/.test(before) || /^sha(?:1|256|384|512)-/.test(token)) continue; // integrity hashes
    if (/base64,$/.test(before)) continue; // data URIs
    if (UUID.test(token)) continue;
    const segments = token.split("/");
    if (segments.length > 2) continue; // paths
    if (segments.length > 1 && segments.every(wordish)) continue;
    if (/^[A-Za-z_-]+$/.test(token) && wordish(token)) continue;
    if (versionedIdentifier(token)) continue; // an API name with a version mark
    const hit = { offset: match.index, end: match.index + token.length, rule: "high-entropy" };
    if (/^[0-9a-fA-F]+$/.test(token)) {
      if (/[a-fA-F]/.test(token) && /\d/.test(token) && entropy(token) >= 3) hits.push(hit);
      continue;
    }
    const digit = /\d/.test(token);
    const lower = /[a-z]/.test(token);
    const upper = /[A-Z]/.test(token);
    if (!(digit && (lower || upper)) && !(lower && upper)) continue;
    if (entropy(token) < 4) continue;
    // CSS classes and identifiers joined by "-" or "_" from short parts
    const parts = token.split(/[-_]/);
    if (parts.length >= 3 && parts.every((piece) => piece.length <= 10 && (/^[a-z]+\d*$/.test(piece) || /^\d+$/.test(piece) || /^[A-Z][a-z]+$/.test(piece)))) continue;
    hits.push(hit);
  }
  return hits;
}

/**
 * The pattern hits of a text: offset and rule. Binary content gets the specific rules only.
 * @param {string} text
 * @param {string} file the path, which decides the lockfile and code file rules
 * @param {{ binary?: boolean }} [options]
 * @returns {{ offset: number, rule: string }[]}
 */
export function patternHits(text, file, { binary = false } = {}) {
  const hits = [];
  const spans = [];
  const add = (match, rule) => {
    hits.push({ offset: match.index, rule });
    spans.push([match.index, match.index + match[0].length]);
  };
  for (const rule of RULES) {
    for (const match of text.matchAll(rule.re)) {
      const value = rule.group ? match[rule.group] : match[0];
      if (value === undefined) continue;
      if (rule.test && !rule.test(value, match, text)) continue;
      add(match, rule.id);
    }
  }
  if (binary) return hits;
  for (const match of text.matchAll(QUOTED_ASSIGNMENT)) {
    if (!notLiteral(match[2])) add(match, "secret-assignment");
  }
  if (!CODE_FILE.test(file)) {
    for (const match of text.matchAll(UNQUOTED_ASSIGNMENT)) {
      if (!notLiteral(match[1])) add(match, "secret-assignment");
    }
  }
  if (!LOCKFILE.test(file)) {
    // A token another rule already found is not reported again as high entropy
    for (const hit of highEntropyHits(text)) {
      if (!spans.some(([start, end]) => hit.offset < end && start < hit.end)) hits.push({ offset: hit.offset, rule: hit.rule });
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------------------------------------------
// Scanning one file

function lineIndex(text) {
  const starts = [0];
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) starts.push(index + 1);
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
}

/**
 * The findings of one file's content: { file, line (null for binary content or a forbidden path), rule, key? }.
 * @param {string} file
 * @param {Buffer} content
 * @param {ReturnType<typeof buildMatcher> | null} matcher
 */
export function scanContent(file, content, matcher) {
  const findings = [];
  const seen = new Set();
  const add = (line, rule, key) => {
    const id = `${line}|${rule}|${key ?? ""}`;
    if (seen.has(id)) return;
    seen.add(id);
    findings.push(key ? { file, line, rule, key } : { file, line, rule });
  };
  if (isForbiddenPath(file)) add(null, "forbidden-file");
  const binary = content.subarray(0, 8000).includes(0);
  const latin1 = content.toString("latin1");
  const byteLine = binary ? () => null : lineIndex(latin1);
  // One exact finding per line, with every key name found on it (KEY(part) only when KEY itself is not there)
  const exactByLine = new Map();
  for (const hit of exactHits(latin1, matcher)) {
    const line = byteLine(hit.offset);
    if (!exactByLine.has(line)) exactByLine.set(line, new Set());
    for (const label of hit.label.split("|")) exactByLine.get(line).add(label);
  }
  for (const [line, labels] of exactByLine) {
    const keys = [...labels].filter((label) => !(label.endsWith("(part)") && labels.has(label.slice(0, -6)))).sort();
    add(line, "exact", keys.join("|"));
  }
  // On a line with an exact finding, the exact finding is the one that counts
  if (binary) {
    if (!exactByLine.size) for (const hit of patternHits(latin1, file, { binary: true })) add(null, hit.rule);
  } else {
    const text = content.toString("utf8");
    const textLine = lineIndex(text);
    for (const hit of patternHits(text, file)) {
      const line = textLine(hit.offset);
      if (!exactByLine.has(line)) add(line, hit.rule);
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------------------------
// Allowlist

/**
 * Parses .secrets-allowlist: one "path rule reason" per line; "#" starts a comment line.
 * @param {string} text
 * @returns {{ path: string, rule: string, reason: string, line: number }[]}
 */
export function parseAllowlist(text) {
  const entries = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (line === "" || line.startsWith("#")) continue;
    const [file, rule, ...reason] = line.split(/\s+/);
    if (!rule || reason.length === 0) throw new ScanError(`allowlist line ${index + 1}: write "path rule reason"`);
    if (rule === "exact" || rule === "forbidden-file") throw new ScanError(`allowlist line ${index + 1}: ${rule} findings can never be allowlisted`);
    if (!ALLOWLISTABLE_RULES.includes(rule)) throw new ScanError(`allowlist line ${index + 1}: unknown rule ${rule}`);
    entries.push({ path: file, rule, reason: reason.join(" "), line: index + 1 });
  }
  return entries;
}

// ---------------------------------------------------------------------------------------------------------------
// Git and the modes

function git(cwd, args, input) {
  try {
    return execFileSync("git", args, { cwd, input, maxBuffer: 2 ** 31 - 1, stdio: ["pipe", "pipe", "pipe"] });
  } catch (error) {
    const detail = String(error?.stderr ?? "").split("\n")[0].trim();
    throw new ScanError(`git ${args[0]} failed${detail ? `: ${detail}` : ""}`);
  }
}

const gitText = (cwd, args, input) => git(cwd, args, input).toString("utf8");

/** Blobs by object id, read with one git cat-file --batch. */
function readBlobs(cwd, ids) {
  const unique = [...new Set(ids)];
  const blobs = new Map();
  if (unique.length === 0) return blobs;
  const out = git(cwd, ["cat-file", "--batch"], `${unique.join("\n")}\n`);
  let index = 0;
  while (index < out.length) {
    const newline = out.indexOf(10, index);
    if (newline === -1) break;
    const [id, type, size] = out.subarray(index, newline).toString("latin1").split(" ");
    if (type === "missing" || size === undefined) {
      index = newline + 1;
      continue;
    }
    const length = Number(size);
    blobs.set(id, out.subarray(newline + 1, newline + 1 + length));
    index = newline + 1 + length + 1;
  }
  return blobs;
}

/** The blob entries of a commit's whole tree: { path, id }. */
function treeEntries(cwd, rev) {
  const entries = [];
  for (const record of gitText(cwd, ["ls-tree", "-r", "-z", "--full-tree", rev]).split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    const [, type, id] = record.slice(0, tab).split(" ");
    if (type === "blob") entries.push({ path: record.slice(tab + 1), id });
  }
  return entries;
}

/** The blobs a commit adds or changes against its first parent (every blob for a root commit). */
function changedEntries(cwd, commit, parent) {
  if (!parent) return treeEntries(cwd, commit);
  const entries = [];
  const fields = gitText(cwd, ["diff-tree", "-r", "-z", "--no-renames", "--no-commit-id", parent, commit]).split("\0");
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const meta = fields[index];
    if (!meta.startsWith(":")) break;
    const [, newMode, , newId, status] = meta.slice(1).split(" ");
    if (/^[AMT]/.test(status) && newMode !== "160000") entries.push({ path: fields[index + 1], id: newId });
  }
  return entries;
}

const notOption = (value, what) => {
  if (!value || value.startsWith("-")) throw new ScanError(`not a valid ${what}: ${JSON.stringify(value ?? "")}`);
  return value;
};

/** The full commit id of a revision, or a ScanError that names the revision. */
function resolveCommit(cwd, rev) {
  try {
    return gitText(cwd, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]).trim();
  } catch {
    throw new ScanError(`not a commit: ${JSON.stringify(rev)}`);
  }
}

/** Each commit id with its first parent, for commit ids that must exist. */
function commitsWithParents(cwd, ids) {
  if (ids.length === 0) return [];
  const lines = gitText(cwd, ["rev-list", "--no-walk=unsorted", "--parents", "--stdin"], `${ids.join("\n")}\n`).trim().split("\n");
  return lines.filter(Boolean).map((line) => {
    const [commit, parent] = line.split(" ");
    return { commit, parent: parent ?? null };
  });
}

/**
 * The files to scan for a mode: { path, content() } with an optional commit id.
 * @returns {{ label: string, files: { path: string, commit?: string, read: () => Buffer | null }[] }}
 */
function collectFiles(cwd, root, mode) {
  if (mode.kind === "tracked") {
    const files = gitText(root, ["ls-files", "-z"])
      .split("\0")
      .filter(Boolean)
      .map((file) => ({
        path: file,
        read: () => {
          const full = path.join(root, file);
          let stat;
          try {
            stat = lstatSync(full);
          } catch {
            return null; // deleted on disk
          }
          if (stat.isSymbolicLink()) return Buffer.from(readlinkSync(full));
          if (!stat.isFile()) return null;
          return readFileSync(full);
        },
      }));
    return { label: "tracked {files}", files };
  }
  if (mode.kind === "staged") {
    const changed = new Set(gitText(root, ["diff", "--cached", "--name-only", "-z", "--no-renames", "--diff-filter=ACMT"]).split("\0").filter(Boolean));
    const entries = [];
    for (const record of gitText(root, ["ls-files", "-s", "-z"]).split("\0")) {
      if (!record) continue;
      const tab = record.indexOf("\t");
      const file = record.slice(tab + 1);
      const [mode, id] = record.slice(0, tab).split(" ");
      if (changed.has(file) && mode !== "160000") entries.push({ path: file, id });
    }
    const blobs = readBlobs(root, entries.map((entry) => entry.id));
    return { label: "staged {files}", files: entries.map((entry) => ({ path: entry.path, read: () => blobs.get(entry.id) ?? null })) };
  }
  if (mode.kind === "tree") {
    const rev = notOption(mode.rev, "revision");
    const commit = resolveCommit(root, rev);
    const entries = treeEntries(root, commit);
    const blobs = readBlobs(root, entries.map((entry) => entry.id));
    return { label: `{files} of ${rev}`, files: entries.map((entry) => ({ path: entry.path, read: () => blobs.get(entry.id) ?? null })) };
  }
  // range and commits: the files each commit adds or changes, each (path, blob) once with its first commit
  let commits;
  if (mode.kind === "range") {
    const [from, to] = mode.range.split("..");
    if (!mode.range.includes("..") || mode.range.includes("...")) throw new ScanError(`not a range: ${JSON.stringify(mode.range)} (write <a>..<b>)`);
    const a = resolveCommit(root, notOption(from, "range start"));
    const b = resolveCommit(root, notOption(to, "range end"));
    commits = gitText(root, ["rev-list", "--reverse", "--parents", `${a}..${b}`])
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [commit, parent] = line.split(" ");
        return { commit, parent: parent ?? null };
      });
  } else {
    const ids = mode.ids.map((id) => {
      if (!/^[0-9a-f]{7,64}$/i.test(id)) throw new ScanError(`not a commit id: ${JSON.stringify(id)}`);
      return id;
    });
    commits = commitsWithParents(root, ids);
  }
  const entries = [];
  const seen = new Set();
  for (const { commit, parent } of commits) {
    for (const entry of changedEntries(root, commit, parent)) {
      const id = `${entry.path}\0${entry.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      entries.push({ ...entry, commit });
    }
  }
  const blobs = readBlobs(root, entries.map((entry) => entry.id));
  const label = `{files} changed by ${commits.length} commit${commits.length === 1 ? "" : "s"}`;
  return { label, files: entries.map((entry) => ({ path: entry.path, commit: entry.commit, read: () => blobs.get(entry.id) ?? null })) };
}

/** The checkout roots to read secret sources from: this checkout, then the repository's main checkout. */
function sourceRoots(root) {
  const roots = [root];
  try {
    const first = /^worktree (.+)$/m.exec(gitText(root, ["worktree", "list", "--porcelain"]));
    if (first && path.resolve(first[1]) !== path.resolve(root) && existsSync(first[1])) roots.push(first[1]);
  } catch {
    // no worktree list: this checkout only
  }
  return roots;
}

/**
 * Parses the command line.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const options = { mode: { kind: "tracked" }, allowlist: null };
  let modes = 0;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--staged") {
      options.mode = { kind: "staged" };
      modes++;
    } else if (arg === "--tree") {
      options.mode = { kind: "tree", rev: argv[++index] };
      modes++;
    } else if (arg === "--range") {
      options.mode = { kind: "range", range: argv[++index] ?? "" };
      modes++;
    } else if (arg === "--commits") {
      if (argv[++index] !== "-") throw new ScanError("--commits takes - (commit ids on stdin)");
      options.mode = { kind: "commits", ids: [] };
      modes++;
    } else if (arg === "--allowlist") {
      options.allowlist = argv[++index];
      if (!options.allowlist) throw new ScanError("--allowlist needs a file");
    } else {
      throw new ScanError(`unknown argument ${JSON.stringify(arg)}`);
    }
  }
  if (modes > 1) throw new ScanError("give one mode: --staged, --tree <rev>, --range <a>..<b> or --commits -");
  if (options.mode.kind === "tree" && !options.mode.rev) throw new ScanError("--tree needs a revision");
  if (options.mode.kind === "range" && !options.mode.range) throw new ScanError("--range needs <a>..<b>");
  return options;
}

/**
 * Runs a scan and returns its exit code and output lines (stdout: one finding per line; stderr: the summary).
 * @param {string[]} argv
 * @param {{ cwd?: string, stdin?: string }} [context]
 * @returns {Promise<{ code: number, stdout: string[], stderr: string[] }>}
 */
export async function run(argv, { cwd = process.cwd(), stdin = "" } = {}) {
  const stdout = [];
  const stderr = [];
  try {
    const options = parseArgs(argv);
    if (options.mode.kind === "commits") options.mode.ids = stdin.split(/\s+/).filter(Boolean);
    const root = gitText(cwd, ["rev-parse", "--show-toplevel"]).trim();
    const allowlistFile = options.allowlist ? path.resolve(cwd, options.allowlist) : path.join(root, ".secrets-allowlist");
    const allowlist = existsSync(allowlistFile) ? parseAllowlist(readFileSync(allowlistFile, "utf8")) : [];
    const { values, sources } = await loadSecretValues(sourceRoots(root));
    const matcher = buildMatcher(values);
    const { label, files } = collectFiles(cwd, root, options.mode);

    const allowed = new Map(allowlist.map((entry) => [`${entry.path}\0${entry.rule}`, entry]));
    const used = new Set();
    const findings = [];
    let allowlisted = 0;
    for (const file of files) {
      const content = file.read();
      if (!content) continue;
      for (const finding of scanContent(file.path, content, matcher)) {
        const entry = allowed.get(`${finding.file}\0${finding.rule}`);
        if (entry) {
          used.add(entry);
          allowlisted++;
          continue;
        }
        findings.push(file.commit ? { ...finding, commit: file.commit } : finding);
      }
    }
    findings.sort((a, b) => (a.file === b.file ? (a.line ?? 0) - (b.line ?? 0) || a.rule.localeCompare(b.rule) : a.file < b.file ? -1 : 1));
    for (const finding of findings) {
      const where = finding.line === null ? finding.file : `${finding.file}:${finding.line}`;
      const key = finding.key ? ` key=${finding.key}` : "";
      const commit = finding.commit ? ` commit=${finding.commit.slice(0, 10)}` : "";
      stdout.push(`${where}: ${finding.rule}${key}${commit}`);
    }
    if (options.mode.kind === "tracked" || options.mode.kind === "tree") {
      for (const entry of allowlist) if (!used.has(entry)) stderr.push(`check:secrets: warning: allowlist line ${entry.line} matched nothing: ${entry.path} ${entry.rule}`);
    }
    const exact = sources.length ? `${matcher.values} values from ${sources.join(", ")}` : "no local secret source found, patterns only";
    const fileCount = new Set(findings.map((finding) => finding.file)).size;
    stderr.push(`check:secrets: scanned ${files.length} ${label.replace("{files}", files.length === 1 ? "file" : "files")}. Exact match: ${exact}. Allowlisted: ${allowlisted}.`);
    if (findings.length === 0) {
      stderr.push("check:secrets: PASS, nothing found.");
      return { code: 0, stdout, stderr };
    }
    stderr.push(`check:secrets: FAIL, ${findings.length} finding${findings.length === 1 ? "" : "s"} in ${fileCount} file${fileCount === 1 ? "" : "s"}. Remove the secret, or add a "path rule reason" line to .secrets-allowlist when it is safe.`);
    return { code: 1, stdout, stderr };
  } catch (error) {
    if (error instanceof ScanError) {
      stderr.push(`check:secrets: error: ${error.message}`);
      return { code: 2, stdout, stderr };
    }
    // Any other error: its name or code only, never its message (it could quote a file)
    stderr.push(`check:secrets: error: the scan could not run (${error?.code ?? error?.name ?? "unknown error"})`);
    return { code: 2, stdout, stderr };
  }
}

async function main() {
  const argv = process.argv.slice(2);
  let stdin = "";
  if (argv.includes("--commits")) stdin = readFileSync(0, "utf8");
  const result = await run(argv, { stdin });
  if (result.stdout.length) process.stdout.write(`${result.stdout.join("\n")}\n`);
  if (result.stderr.length) process.stderr.write(`${result.stderr.join("\n")}\n`);
  process.exitCode = result.code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href) await main();
