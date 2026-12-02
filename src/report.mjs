import { createHash } from 'node:crypto';
import { compare } from './compare.mjs';
import { routeStages } from './provenance.mjs';
import { diagnostic } from './wire.mjs';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function makeReport(input, comparison) {
  const { descriptors, root, capture } = input ?? {};
  if (!Array.isArray(descriptors) || descriptors.length !== 3
      || !Array.from(descriptors).every((bytes) => bytes instanceof Uint8Array)
      || !(capture instanceof Uint8Array) || typeof root !== 'string' || root.length > 512
      || !/^\.?[A-Za-z_][A-Za-z_0-9]*(?:\.[A-Za-z_][A-Za-z_0-9]*)*$/u.test(root)) {
    throw diagnostic('INVALID_REQUEST', 'report', 'Invalid report input');
  }

  // Rebuild the comparison against the actual capture, which is absent from a v1 stage stream.
  const { trace, routes, findings, verdict, diagnostics } = compare({
    ...comparison?.trace,
    routes: comparison?.routes,
  }, capture);
  const [writer, relay, reader] = descriptors.map(sha256);
  return {
    reportVersion: 1,
    root,
    verdict,
    input: {
      captureHex: Buffer.from(capture).toString('hex'),
      captureSha256: sha256(capture),
      descriptorSha256: { writer, relay, reader },
    },
    routeStages,
    routes,
    trace,
    findings,
    diagnostics,
  };
}
