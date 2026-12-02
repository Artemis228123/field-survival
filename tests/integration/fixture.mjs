import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

export const directory = new URL('../../fixtures/demo/', import.meta.url);
export const read = (name) => readFileSync(new URL(name, directory));
export const roles = ['writer', 'relay', 'reader'];

export function fixture(name) {
  return {
    descriptors: roles.map((role) => read(role + '.pb')),
    root: read('root.txt').toString().trim(),
    capture: read(name),
  };
}

export const oracle = JSON.parse(read('oracle.json'));

export function checkOutcomes(report, name) {
  const expected = oracle.captures[name];
  assert.equal(report.verdict, 'different');
  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.input.captureSha256, expected.sha256);
  assert.deepEqual(report.input.descriptorSha256, oracle.descriptorSha256);
  assert.deepEqual(report.routes.gateway.json, expected.relayProjection);
  assert.equal(report.routes.binary.captureHex, expected.binaryHex);
  assert.equal(report.routes.gateway.captureHex, expected.gatewayHex);

  const find = (path) => report.findings.find((row) => row.path.join('.') === path);
  for (const route of ['binary', 'gateway']) {
    const { json, presence } = expected[route + 'Reader'];
    assert.equal(find('1')[route].value.data, json.shipmentId);
    assert.equal(find('2')[route].present, presence.delivery);
    assert.equal(find('2.1')[route].value.data, json.delivery.station);
    assert.equal(find('2.2')[route].present, presence.signed_for);
    assert.equal(find('2.2')[route].value.data, json.delivery.signedFor);
    assert.equal(find('2.7')[route].present, presence.handoff_code);
    assert.equal(find('2.7')[route].value?.data, json.delivery.handoffCode);
    assert.equal(presence.receiving_dock, false);
    assert.equal(find('2.8'), undefined);
    const checkpoints = report.findings.filter((row) => row.path.join('.') === '3');
    assert.deepEqual(checkpoints.map((row) => [row.element, row[route].present, row[route].value.data]),
      json.routeCheckpoints.map((value, index) => [index, true, value]));
  }
}
