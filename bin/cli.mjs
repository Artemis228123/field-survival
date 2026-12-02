#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdtemp, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { analyzeReplay, createServer, readReplayFiles, safeText } from '../src/server.mjs';

const usage = `Usage
  node cli.mjs demo [--port PORT] [--no-open]
  node cli.mjs serve [--port PORT]
  node cli.mjs replay --writer FILE --relay FILE --reader FILE --root TYPE
                      --capture FILE [--output FILE]

Replay writes JSON to stdout unless --output is supplied. Use --output - for stdout.
The server binds to 127.0.0.1. Port 0 (the default) selects an available port.

Exit codes
  0  Clean replay or successful launch
  1  Changed reader outcome
  2  Invalid input or execution failure
  3  Indeterminate replay
`;

const replayFields = ['writer', 'relay', 'reader', 'root', 'capture'];
const exitCodes = new Map([['clean', 0], ['different', 1], ['indeterminate', 3]]);

function parseArgs([command, ...tokens]) {
  const allowed = {
    demo: ['port', 'no-open'],
    serve: ['port'],
    replay: [...replayFields, 'output'],
  };
  if (!Object.hasOwn(allowed, command)) throw new Error('Expected demo, serve, or replay. See --help.');
  const flags = Object.create(null);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const [name, ...inline] = token.slice(2).split('=');
    if (!token.startsWith('--') || !allowed[command].includes(name)) throw new Error('Unknown option ' + token);
    if (Object.hasOwn(flags, name)) throw new Error('Repeated option --' + name);
    if (name === 'no-open') {
      if (inline.length) throw new Error('--no-open takes no value');
      flags[name] = true;
      continue;
    }
    const value = inline.length ? inline.join('=') : tokens[++i];
    if (!value || (!inline.length && value.startsWith('--'))) throw new Error('Missing value for --' + name);
    flags[name] = value;
  }
  if (command === 'replay') {
    for (const name of replayFields) {
      if (!Object.hasOwn(flags, name)) throw new Error('Missing required option --' + name);
    }
  }
  if (flags.port !== undefined && (!/^\d{1,5}$/.test(flags.port) || Number(flags.port) > 65535)) {
    throw new Error('Expected a port from 0 to 65535');
  }
  return { command, flags };
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

function openBrowser(url) {
  const command = process.platform === 'win32' ? 'rundll32.exe' :
    process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error('Browser launcher failed')));
    child.unref();
  });
}

function printDiagnostic(stderr, detail) {
  const code = typeof detail?.code === 'string' ? detail.code + ' ' : '';
  const message = typeof detail?.message === 'string' ? detail.message : 'Execution failed';
  stderr.write(safeText(code + message) + '\n');
}

async function exportReport(path, json) {
  const directory = await mkdtemp(join(dirname(path), '.field-survival-'));
  const pending = join(directory, 'report.json');
  try {
    await writeFile(pending, json);
    await rename(pending, path);
  } finally {
    await rm(pending, { force: true });
    await rmdir(directory);
  }
}

export async function runCli(args, {
  stdout = process.stdout, stderr = process.stderr, analyze = analyzeReplay,
  loadDemo, uiRoot, launchBrowser = openBrowser, onListening,
} = {}) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    stdout.write(usage);
    return 0;
  }
  try {
    const { command, flags } = parseArgs(args);
    if (command === 'replay') {
      const report = await analyze(await readReplayFiles(flags));
      const code = exitCodes.get(report?.verdict);
      if (code === undefined) throw new Error('Analysis returned an invalid report verdict');
      const json = JSON.stringify(report, null, 2) + '\n';
      if (flags.output && flags.output !== '-') await exportReport(flags.output, json);
      else stdout.write(json);
      for (const detail of report.diagnostics ?? []) printDiagnostic(stderr, detail);
      return code;
    }

    const server = createServer({ analyze, loadDemo, uiRoot });
    await listen(server, Number(flags.port ?? 0));
    try {
      const url = 'http://127.0.0.1:' + server.address().port + '/';
      stdout.write(url + '\n');
      onListening?.(server, url);
      if (command === 'demo' && !flags['no-open']) {
        Promise.resolve().then(() => launchBrowser(url)).catch(() => {
          stderr.write('Browser opening unavailable. Open the printed URL manually.\n');
        });
      }
      return 0;
    } catch (error) {
      server.close();
      throw error;
    }
  } catch (error) {
    printDiagnostic(stderr, error?.diagnostic ?? error);
    return 2;
  }
}

const invokedDirectly = import.meta.main ??
  (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
if (invokedDirectly) process.exitCode = await runCli(process.argv.slice(2));
