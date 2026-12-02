import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, open, realpath } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { report as exampleReport, request as exampleRequest, routeStages } from '../contracts/examples.mjs';
import { loadSchema } from './descriptors.mjs';
import { diagnostic, scanWire } from './wire.mjs';

const MiB = 1024 * 1024;
const maxBodyBytes = 10 * MiB;
const maxDescriptorBytes = 2 * MiB;
const maxCaptureBytes = MiB;
const defaultUiRoot = fileURLToPath(new URL('./ui/', import.meta.url));
const fallbackPage = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Field Survival</title>
<h1>Field Survival</h1>
<p><a href="/api/demo">View the seeded comparison report (JSON)</a></p>
</html>
`;
const roleNames = ['writer', 'relay', 'reader'];
const utf8 = new TextDecoder('utf-8', { fatal: true });
const mediaTypes = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'], ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json'], ['.svg', 'image/svg+xml'], ['.png', 'image/png'],
  ['.ico', 'image/x-icon'], ['.webp', 'image/webp'], ['.woff2', 'font/woff2'],
]);
const unsafeText = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;

export function safeText(value) {
  return value.replace(unsafeText, (char) => '\\u{' + char.codePointAt(0).toString(16) + '}');
}

function requestError(status, message, code = 'INVALID_REQUEST') {
  return Object.assign(diagnostic(code, 'request', message), { status });
}

function tooLarge(label) {
  return requestError(413, label + ' exceeds its size limit', 'LIMIT_EXCEEDED');
}

function validateRoot(root) {
  if (typeof root !== 'string' || root.length > 512 ||
      !/^\.?[A-Za-z_][A-Za-z_0-9]*(?:\.[A-Za-z_][A-Za-z_0-9]*)*$/.test(root)) {
    throw requestError(400, 'Expected a fully qualified root message name of at most 512 characters');
  }
}

async function readBoundedFile(path, limit, label) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw requestError(400, label + ' must be a regular file');
    if (stat.size > limit) throw tooLarge(label);
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== stat.size) throw requestError(400, label + ' changed while it was read');
    return bytes.subarray(0, size);
  } finally {
    await file.close();
  }
}

export async function readReplayFiles({ writer, relay, reader, root, capture }) {
  validateRoot(root);
  const descriptors = [];
  for (const [index, path] of [writer, relay, reader].entries()) {
    const label = roleNames[index] + ' descriptor';
    const bytes = await readBoundedFile(path, maxDescriptorBytes, label);
    if (bytes.length === 0) throw requestError(400, label + ' must be nonempty');
    descriptors.push(bytes);
  }
  return { descriptors, root, capture: await readBoundedFile(capture, maxCaptureBytes, 'Capture') };
}

export async function loadDemo() {
  const directory = new URL('../fixtures/demo/', import.meta.url);
  const file = (name) => new URL(name, directory);
  let rootBytes;
  try {
    rootBytes = await readBoundedFile(file('root.txt'), 1024, 'Demo root');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {
      descriptors: exampleRequest.descriptors.map((value) => Buffer.from(value, 'base64')),
      root: exampleRequest.root,
      capture: Buffer.from(exampleRequest.capture, 'base64'),
    };
  }
  const root = utf8.decode(rootBytes).trim();
  return readReplayFiles({
    writer: file('writer.pb'), relay: file('relay.pb'), reader: file('reader.pb'),
    capture: file('capture.bin'), root,
  });
}

async function loadAnalysisModules() {
  const modules = ['replay', 'provenance', 'compare', 'report'].map((name) => new URL('./' + name + '.mjs', import.meta.url));
  const available = await Promise.all(modules.map(async (url) => {
    try {
      await access(url);
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return false;
    }
  }));
  if (available.every(Boolean)) return Promise.all(modules.map((url) => import(url.href)));
}

function analyzeWithoutEngine({ descriptors, root, capture }) {
  const captureHex = Buffer.from(capture).toString('hex');
  if (root.replace(/^\./, '') === exampleRequest.root.slice(1) && captureHex === exampleReport.input.captureHex &&
      descriptors.every((bytes, index) => Buffer.from(bytes).toString('base64') === exampleRequest.descriptors[index])) {
    return { ...structuredClone(exampleReport), root };
  }
  const diagnostics = descriptors.flatMap((bytes, index) => {
    const schemaRole = roleNames[index];
    try {
      return loadSchema(bytes, root).diagnostics.map((detail) => ({ ...detail, schemaRole }));
    } catch (error) {
      if (error.diagnostic) error.diagnostic = { ...error.diagnostic, schemaRole };
      throw error;
    }
  });
  try {
    scanWire(capture);
  } catch (error) {
    if (!['LIMIT_EXCEEDED', 'UNSUPPORTED_WIRE_TYPE'].includes(error.code)) throw error;
    diagnostics.push({ ...error.diagnostic, stage: 'capture' });
  }
  diagnostics.push(diagnostic('INTERNAL_ERROR', 'report', 'Replay engine modules are unavailable in this checkout').diagnostic);
  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const [writer, relay, reader] = descriptors.map(hash);
  return {
    reportVersion: 1, root, verdict: 'indeterminate',
    input: { captureHex, captureSha256: hash(capture), descriptorSha256: { writer, relay, reader } },
    routeStages,
    routes: { binary: { status: 'indeterminate' }, gateway: { status: 'indeterminate' } },
    trace: { occurrences: [], events: [], diagnostics },
    findings: [],
    diagnostics,
  };
}

let analysisModules;
export async function analyzeReplay(input) {
  const modules = await (analysisModules ??= loadAnalysisModules());
  if (!modules) return analyzeWithoutEngine(input);
  const [{ replay }, { trace }, { compare }, { makeReport }] = modules;
  return makeReport(input, compare(trace(replay(input))));
}

function decodeBase64(value, limit, label, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0)) {
    throw requestError(400, label + ' must be a base64 string');
  }
  if (value.length > 4 * Math.ceil(limit / 3)) throw tooLarge(label);
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) {
    throw requestError(400, label + ' must use canonical padded base64');
  }
  if (bytes.length > limit) throw tooLarge(label);
  return bytes;
}

async function readRequest(req) {
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(req.headers['content-type'] ?? '')) {
    throw requestError(400, 'Expected UTF-8 application/json');
  }
  if (Number(req.headers['content-length']) > maxBodyBytes) throw tooLarge('Request body');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodyBytes) throw tooLarge('Request body');
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(utf8.decode(Buffer.concat(chunks, size)));
  } catch {
    throw requestError(400, 'Expected a valid UTF-8 JSON body');
  }
  if (value === null || typeof value !== 'object' || Object.keys(value).length !== 3 ||
      !Array.isArray(value.descriptors) || value.descriptors.length !== 3 ||
      !Object.hasOwn(value, 'root') || !Object.hasOwn(value, 'capture')) {
    throw requestError(400, 'Expected descriptors ordered writer, relay, reader, plus root and capture');
  }
  validateRoot(value.root);
  return {
    descriptors: value.descriptors.map((entry, index) => decodeBase64(entry, maxDescriptorBytes, roleNames[index] + ' descriptor')),
    root: value.root,
    capture: decodeBase64(value.capture, maxCaptureBytes, 'Capture', true),
  };
}

function localRequest(req) {
  const host = req.headers.host ?? '';
  const loopback = /^(localhost|127\.0\.0\.1|\[::1\])(?::([0-9]{1,5}))?$/i.exec(host);
  const origin = req.headers.origin;
  const address = req.socket.remoteAddress;
  return loopback && ['::1', '127.0.0.1', '::ffff:127.0.0.1'].includes(address) &&
    Number(loopback[2] ?? 80) === req.socket.localPort &&
    (origin === undefined || origin.toLowerCase() === 'http://' + host.toLowerCase());
}

function requestPath(target) {
  let path;
  try {
    path = decodeURIComponent(target.split('?')[0]);
  } catch {
    throw requestError(400, 'Invalid URL path encoding');
  }
  if (!path.startsWith('/') || path.startsWith('//') || /[\\:%?#\p{Cc}\p{Cf}]/u.test(path) ||
      path.split('/').some((part) => part === '.' || part === '..' || /[. ]$/.test(part))) {
    throw requestError(400, 'Invalid URL path');
  }
  return path;
}

function send(res, status, type, body, head = false) {
  res.writeHead(status, {
    'Content-Type': type, 'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  });
  res.end(head ? undefined : body);
}

function sendJson(res, status, value, head = false) {
  send(res, status, 'application/json', JSON.stringify(value), head);
}

async function serveAsset(path, uiRoot, res, head) {
  const asset = path === '/' ? '/index.html' : path;
  const type = mediaTypes.get(extname(asset));
  if (!type) throw requestError(404, 'Asset not found');
  try {
    const root = await realpath(uiRoot);
    const file = await realpath(join(root, asset.slice(1)));
    const name = relative(root, file);
    if (name === '..' || name.startsWith('..' + sep) || isAbsolute(name)) {
      throw requestError(404, 'Asset not found');
    }
    const body = await readBoundedFile(file, 4 * MiB, 'Asset');
    send(res, 200, type, body, head);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) {
      if (error.code === 'ENOENT' && path === '/' && uiRoot === defaultUiRoot) {
        send(res, 200, type, fallbackPage, head);
        return;
      }
      throw requestError(404, 'Asset not found');
    }
    throw error;
  }
}

function method(res, allowed) {
  res.setHeader('Allow', allowed);
  throw requestError(405, 'Method not allowed');
}

export function createServer({ analyze = analyzeReplay, demoInput, loadDemo: load = loadDemo, uiRoot = defaultUiRoot } = {}) {
  let active = 0;
  const server = createHttpServer({ requestTimeout: 15_000, headersTimeout: 5_000, maxHeaderSize: 8192 }, async (req, res) => {
    let admitted = false;
    try {
      if (!localRequest(req)) throw requestError(403, 'Expected a local host and same-origin request');
      if (active >= 4) throw requestError(503, 'Too many active requests', 'LIMIT_EXCEEDED');
      active++;
      admitted = true;
      if (['GET', 'HEAD'].includes(req.method) &&
          (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0)) {
        throw requestError(400, 'Unexpected request body');
      }
      const path = requestPath(req.url);
      if (path === '/api/replay') {
        if (req.method !== 'POST') method(res, 'POST');
        sendJson(res, 200, await analyze(await readRequest(req)));
      } else if (path === '/api/demo') {
        if (req.method !== 'GET') method(res, 'GET');
        const input = demoInput ?? await load();
        sendJson(res, 200, await analyze(input));
      } else {
        if (path.startsWith('/api/')) throw requestError(404, 'Endpoint not found');
        if (req.method !== 'GET' && req.method !== 'HEAD') method(res, 'GET, HEAD');
        await serveAsset(path, uiRoot, res, req.method === 'HEAD');
      }
    } catch (error) {
      if (res.destroyed) return;
      if (!req.readableEnded) res.setHeader('Connection', 'close');
      const status = error?.status ?? (error?.diagnostic ? 400 : 500);
      const detail = error?.diagnostic ?? diagnostic('INTERNAL_ERROR', 'request', 'Request failed').diagnostic;
      const sanitized = Object.fromEntries(Object.entries(detail).map(([key, value]) =>
        [key, typeof value === 'string' ? safeText(value) : value]));
      sendJson(res, status, { diagnostics: [sanitized] }, req.method === 'HEAD');
    } finally {
      if (admitted) active--;
    }
  });
  server.maxConnections = 32;
  server.setTimeout(15_000);
  return server;
}
