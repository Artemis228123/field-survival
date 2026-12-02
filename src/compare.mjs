import { fieldKey, routeStages, trace as validateTrace } from './provenance.mjs';

const routes = Object.keys(routeStages);

function presence(event) {
  if (event.state === 'indeterminate' || event.present === null) return null;
  return event.present ?? (event.state === 'known');
}

function equalValue(left, right) {
  return left?.kind === right?.kind && left?.data === right?.data;
}

function changed(parent, event) {
  return parent.state !== event.state || presence(parent) !== presence(event)
    || !equalValue(parent.value, event.value);
}

function lost(parent, event) {
  if (event.state === 'absent') return parent.state === 'unknown' || presence(parent) === true;
  return event.state === 'known' && presence(event) === false && presence(parent) === true;
}

function routeOutcome(endpoints, byId, stages) {
  const history = new Set();
  const pending = [...endpoints];
  while (pending.length) {
    const event = pending.pop();
    if (history.has(event)) continue;
    history.add(event);
    for (const parentId of event.parentEventIds) pending.push(byId.get(parentId));
  }

  const ordered = [...history].sort((left, right) =>
    stages.indexOf(left.stage) - stages.indexOf(right.stage));
  let firstChange = null;
  let firstLoss;
  for (const event of ordered) {
    for (const parentId of event.parentEventIds) {
      const parent = byId.get(parentId);
      if (changed(parent, event)) firstChange ??= event.stage;
      if (lost(parent, event)) firstLoss ??= event.stage;
    }
  }

  const readerEvents = endpoints.filter((event) => event.stage === 'reader-decode');
  // A shadowed singular occurrence can end absent at the same coordinate as its winner.
  const active = readerEvents.filter((event) => event.state !== 'absent');
  const readers = active.length ? active : readerEvents;
  const reader = readers[0];
  const unambiguous = reader && readers.every((event) =>
    readers.length === 1 || (reader.state === 'absent' && presence(event) === false));
  return {
    present: unambiguous ? presence(reader) : null,
    ...(unambiguous && presence(reader) !== null && reader.value !== undefined ? { value: reader.value } : {}),
    eventIds: ordered.map(({ id }) => id),
    firstChange,
    ...(firstLoss === undefined ? {} : { firstLoss }),
  };
}

function compareFields(left, right) {
  for (let depth = 0; depth < Math.min(left.path.length, right.path.length); depth++) {
    const number = left.path[depth] - right.path[depth];
    if (number) return number;
    const slot = (field) => field.indices?.[depth]
      ?? (depth === field.path.length - 1 ? field.element ?? -1 : -1);
    const order = slot(left) - slot(right);
    if (order) return order;
  }
  return left.path.length - right.path.length;
}

export function compare(stream, capture) {
  const { routes: outputs, ...trace } = validateTrace(stream, capture);
  const { events, occurrences, diagnostics } = trace;
  const byId = new Map(events.map((event) => [event.id, event]));
  const occurrenceOrder = new Map(occurrences.map(({ id }, order) => [id, order]));
  const groups = new Map();
  const covered = { binary: new Set(), gateway: new Set() };
  const captureEvents = { binary: new Map(), gateway: new Map() };
  let indeterminate = diagnostics.length > 0 || routes.some((route) => outputs[route].status !== 'complete');
  let different = false;

  function addEndpoint(event) {
    const key = fieldKey(event);
    if (!groups.has(key)) groups.set(key, { coordinates: event, binary: [], gateway: [] });
    groups.get(key)[event.route].push(event);
  }

  for (const event of events) {
    if (event.state === 'indeterminate' || event.present === null) indeterminate = true;
    if (event.stage === 'capture') {
      for (const id of event.occurrenceIds) {
        const anchors = captureEvents[event.route].get(id) ?? [];
        anchors.push(event);
        captureEvents[event.route].set(id, anchors);
      }
    }
    if (event.stage === 'reader-decode') {
      addEndpoint(event);
      for (const id of event.occurrenceIds) covered[event.route].add(id);
    }
  }

  // Keep source evidence available when a route supplied no capture anchor.
  // The v1 outcome requires an event ID even for an indeterminate result.
  let anchorNumber = 0;
  for (const occurrence of occurrences) {
    const { id: occurrenceId, path, element, indices, valueSpan } = occurrence;
    for (const route of routes) {
      if (captureEvents[route].has(occurrenceId)) continue;
      let id;
      do {
        id = 'missing-capture-' + anchorNumber++;
      } while (byId.has(id));
      const anchor = {
        id, route, stage: 'capture', path,
        ...(element === undefined ? {} : { element }),
        ...(indices === undefined ? {} : { indices }),
        parentEventIds: [], occurrenceIds: [occurrenceId], state: 'indeterminate',
        locus: { space: 'capture', span: valueSpan },
      };
      captureEvents[route].set(occurrenceId, [anchor]);
      events.push(anchor);
      byId.set(id, anchor);
      indeterminate = true;
    }
  }

  // Preserve the latest evidence for occurrences whose route stopped before the reader.
  for (const route of routes) {
    const stages = routeStages[route];
    const partial = new Map();
    for (const event of events) {
      if (event.route !== route || event.stage === 'reader-decode') continue;
      for (const id of event.occurrenceIds) {
        if (covered[route].has(id)) continue;
        const previous = partial.get(id);
        if (!previous || stages.indexOf(event.stage) > stages.indexOf(previous.stage)) partial.set(id, event);
      }
    }
    for (const event of new Set(partial.values())) addEndpoint(event);
    if (covered[route].size !== occurrences.length) indeterminate = true;
  }

  const findings = [];
  for (const group of [...groups.values()].sort((left, right) => compareFields(left.coordinates, right.coordinates))) {
    const { path, element, indices } = group.coordinates;
    const sources = new Set([...group.binary, ...group.gateway].flatMap((event) => event.occurrenceIds));
    for (const route of routes) {
      if (group[route].length === 0) {
        group[route] = [...new Set([...sources].flatMap((id) => captureEvents[route].get(id) ?? []))];
        for (const event of group[route]) {
          for (const id of event.occurrenceIds) sources.add(id);
        }
      }
    }
    const occurrenceIds = [...sources].sort((left, right) => occurrenceOrder.get(left) - occurrenceOrder.get(right));
    const binary = routeOutcome(group.binary, byId, routeStages.binary);
    const gateway = routeOutcome(group.gateway, byId, routeStages.gateway);
    if (binary.present === null || gateway.present === null) indeterminate = true;
    else if (binary.present !== gateway.present
        || ((binary.present || (binary.value && gateway.value)) && !equalValue(binary.value, gateway.value))) {
      different = true;
    }
    findings.push({
      path, ...(element === undefined ? {} : { element }), ...(indices === undefined ? {} : { indices }),
      occurrenceIds, binary, gateway,
    });
  }

  return {
    trace, routes: outputs, findings,
    verdict: indeterminate ? 'indeterminate' : different ? 'different' : 'clean',
    diagnostics,
  };
}
