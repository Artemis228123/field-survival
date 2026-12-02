#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { runCli } from './bin/cli.mjs';

const invokedDirectly = import.meta.main ??
  (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
if (invokedDirectly) process.exitCode = await runCli(process.argv.slice(2));
