import {
  stageLabels, indexReport, visibleRows, recoverSelection, moveSelection,
  cellEvidence, validateInput, makeRequest, latestRequest,
} from './model.mjs';

const byId = id => document.getElementById(id);
const matrix = byId('matrix');
const evidence = byId('evidence');
const scope = byId('scope');
const form = byId('sandbox');
const status = byId('input-status');
const routeButtons = document.querySelectorAll('[data-route]');
const theme = byId('theme');
const dark = matchMedia('(prefers-color-scheme: dark)');
const compactMatrix = matchMedia('(max-width: 470px)');
const stateLabels = {
  known: 'Known', unknown: 'Opaque', absent: 'Absent', indeterminate: 'Unresolved',
  loss: 'First loss', missing: 'No event', mixed: 'Mixed',
};
const navigationKeys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'];
let model;
let route = 'gateway';
let rows = [];
let stages = [];
let selection;
let cells = new Map();

function setTheme(value) {
  document.documentElement.dataset.theme = value;
  theme.setAttribute('aria-pressed', String(value === 'dark'));
  theme.textContent = value === 'dark' ? 'Light mode' : 'Dark mode';
}
setTheme(dark.matches ? 'dark' : 'light');
theme.addEventListener('click', () => {
  setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
});

function node(tag, content, className) {
  const element = document.createElement(tag);
  element.textContent = content;
  if (className) element.className = className;
  return element;
}

function svgNode(tag, attributes, content) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  if (content != null) element.textContent = content;
  return element;
}

function cellState(row, stage) {
  if (row.finding[route].firstLoss === stage) return 'loss';
  const states = new Set((row.stages[route].get(stage) ?? []).map(event => event.state));
  return states.size > 1 ? 'mixed' : states.values().next().value ?? 'missing';
}

function evidenceLine(container, label, value, tag = 'code') {
  const line = node('div', '', 'evidence-line');
  line.append(node('span', label), node(tag, value));
  container.append(line);
}

function hexSlice(container, label, [start, end], hex) {
  evidenceLine(container, `${label} [${start}, ${end})`, hex.match(/../g)?.join(' ') ?? 'Empty');
}

function renderEvidence() {
  evidence.replaceChildren();
  if (!selection) {
    evidence.append(node('p', 'Select a stage cell to inspect its bytes.'));
    return;
  }
  const row = model.rows[selection.row];
  const { events, original } = cellEvidence(model, row, route, selection.stage);
  evidence.append(node('h3', row.path));
  const state = cellState(row, selection.stage);
  const meta = node('div', '', 'evidence-meta');
  meta.append(node('span', stageLabels[selection.stage]), node('strong', stateLabels[state], `pill ${state}`));
  evidence.append(meta);

  const stageData = node('div', '', 'stage-data');
  for (const event of events) {
    evidenceLine(stageData, 'Stage value', event.value
      ? `${JSON.stringify(event.value.data)} · ${event.value.kind}`
      : event.rawHex ?? stateLabels[event.state]);
    if (event.locus?.space === 'json') {
      evidenceLine(stageData, 'JSON pointer', event.locus.pointer || '"" (root)');
    } else if (event.locus?.span) {
      evidenceLine(stageData, `${event.locus.space === 'binary' ? 'Stage-local' : 'Capture'} offsets`,
        `[${event.locus.span.join(', ')})`);
    }
  }
  if (!events.length) evidenceLine(stageData, 'Stage value', 'No stage event');
  evidence.append(stageData);
  for (const item of original) {
    const bytes = node('div', '', 'byte-block');
    hexSlice(bytes, 'Original record', item.recordSpan, item.recordHex);
    hexSlice(bytes, 'Original value', item.valueSpan, item.valueHex);
    evidence.append(bytes);
  }
}

function selectedCell() {
  return selection && cells.get(`${selection.row}/${selection.stage}`);
}

function setCellState(cell, selected) {
  cell?.setAttribute('tabindex', selected ? '0' : '-1');
  cell?.setAttribute('aria-pressed', String(selected));
}

function selectCell(next, focus = false) {
  setCellState(selectedCell(), false);
  selection = next;
  const active = selectedCell();
  setCellState(active, true);
  if (focus) active?.focus();
  renderEvidence();
}

function renderMatrix() {
  if (!model) return;
  const hadFocus = matrix.contains(document.activeElement);
  rows = visibleRows(model.rows, {
    query: byId('search').value, losses: byId('losses').checked,
    scope: scope.value ? JSON.parse(scope.value) : [],
  });
  stages = model.report.routeStages[route];
  selection = recoverSelection(rows, stages, selection);
  byId('matrix-count').textContent = `${rows.length} of ${model.rows.length} captured fields`;
  cells = new Map();
  if (!rows.length) {
    matrix.replaceChildren(node('p', model.rows.length ? 'No fields match these filters.' : 'No capture-backed fields in this report.', 'matrix-empty'));
    if (hadFocus) byId('search').focus();
    renderEvidence();
    return;
  }

  const fieldWidth = compactMatrix.matches ? 147 : 231;
  const columnWidth = compactMatrix.matches ? 101 : 116;
  const width = fieldWidth + columnWidth * stages.length;
  const svg = svgNode('svg', { width, class: 'stage-matrix', role: 'group', 'aria-label': 'Field-by-stage evidence' });
  svg.append(svgNode('text', { x: 16, y: 26, class: 'field-heading' }, 'FIELD PATH'));
  stages.forEach((stage, index) => {
    svg.append(svgNode('text', {
      x: fieldWidth + (index + 0.5) * columnWidth, y: 26, 'text-anchor': 'middle',
      class: `stage-heading ${stage === 'json-projection' ? 'projection' : ''}`,
    }, stageLabels[stage]));
  });

  let y = 42;
  for (const row of rows) {
    const lines = row.path.match(compactMatrix.matches ? /.{1,17}/g : /.{1,25}/g) ?? [''];
    const height = Math.max(55, lines.length * 15 + 20);
    const center = y + height / 2;
    svg.append(svgNode('rect', { x: 0, y, width, height, class: 'matrix-row' }));
    const name = svgNode('text', { x: 16, y: center - (lines.length - 1) * 7.5 + 4, class: 'field-path' });
    lines.forEach((line, index) => name.append(svgNode('tspan', { x: 16, dy: index ? 15 : 0 }, line)));
    svg.append(name, svgNode('line', { x1: fieldWidth, x2: width - 14, y1: center, y2: center, class: 'rail' }));
    stages.forEach((stage, index) => {
      const state = cellState(row, stage);
      const x = fieldWidth + index * columnWidth + 7;
      const cell = svgNode('g', {
        role: 'button', tabindex: -1, 'aria-pressed': 'false',
        'aria-label': `${row.path}, ${stageLabels[stage]}, ${stateLabels[state]}`,
        class: `cell ${state}`,
      });
      cell.append(svgNode('rect', { x, y: center - 15, width: columnWidth - 14, height: 30, rx: 3 }));
      cell.append(svgNode('text', { x: x + (columnWidth - 14) / 2, y: center + 4, 'text-anchor': 'middle' }, stateLabels[state]));
      cell.addEventListener('click', () => selectCell({ row: row.index, stage }, true));
      cell.addEventListener('keydown', event => {
        if (navigationKeys.includes(event.key)) {
          event.preventDefault();
          selectCell(moveSelection(rows, stages, { row: row.index, stage }, event.key), true);
        } else if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          selectCell({ row: row.index, stage });
        }
      });
      cells.set(`${row.index}/${stage}`, cell);
      svg.append(cell);
    });
    y += height;
  }

  svg.setAttribute('height', y);
  matrix.replaceChildren(svg);
  selectCell(selection, hadFocus);
}

function showReport(report) {
  if (report.reportVersion !== 1) throw new Error('Unsupported report version.');
  model = indexReport(report);
  const descriptions = { different: 'Reader results differ', clean: 'Reader results agree', indeterminate: 'Result indeterminate' };
  byId('verdict').textContent = descriptions[report.verdict];
  byId('summary').dataset.verdict = report.verdict;
  byId('report-root').textContent = report.root;
  byId('search').value = '';
  byId('losses').checked = false;
  scope.replaceChildren(new Option('All paths', ''));
  const scopes = new Map();
  for (const row of model.rows) {
    for (let depth = 1; depth < row.segments.length; depth++) {
      const prefix = row.segments.slice(0, depth);
      scopes.set(JSON.stringify(prefix), prefix.join('.'));
    }
  }
  for (const [key, path] of scopes) scope.add(new Option(path, key));
  const loss = model.rows.find(row => row.finding[route].firstLoss);
  selection = loss ? { row: loss.index, stage: loss.finding[route].firstLoss } : null;
  matrix.scrollLeft = 0;
  matrix.scrollTop = 0;
  renderMatrix();
}

for (const button of routeButtons) {
  button.addEventListener('click', () => {
    route = button.dataset.route;
    for (const item of routeButtons) item.setAttribute('aria-pressed', String(item === button));
    renderMatrix();
  });
}
byId('search').addEventListener('input', renderMatrix);
byId('losses').addEventListener('change', renderMatrix);
scope.addEventListener('change', renderMatrix);
compactMatrix.addEventListener('change', renderMatrix);

const run = latestRequest({
  async send(input, signal) {
    const response = input.demo
      ? await fetch('/api/demo', { signal })
      : await fetch('/api/replay', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(await makeRequest(input)), signal,
        });
    const data = await response.json();
    if (!response.ok) throw new Error(formatDiagnostics(data.diagnostics) || `Replay failed (HTTP ${response.status}).`);
    if (data.reportVersion !== 1) throw new Error('Unsupported report version.');
    return { report: data, demo: input.demo };
  },
  publish({ result, error }) {
    if (error) {
      if (!model) byId('verdict').textContent = 'Replay unavailable';
      status.textContent = error.message;
      return;
    }
    showReport(result.report);
    status.textContent = formatDiagnostics(result.report.diagnostics)
      || (result.demo ? 'Demo loaded. Add your own files to replay them here.' : 'Replay complete.');
  },
});

function formatDiagnostics(diagnostics) {
  return diagnostics?.map(item => {
    const location = item.offset == null ? item.descriptorPath : `byte ${item.offset}`;
    return `${item.stage}${location ? ` (${location})` : ''} · ${item.message}`;
  }).join('\n');
}

const roles = ['writer', 'relay', 'reader'];
const files = {};
let timer;
function updateInput() {
  clearTimeout(timer);
  run(null);
  const input = validateInput({
    descriptors: roles.map(role => files[role]),
    root: form.elements.root.value, capture: files.capture, hex: form.elements.hex.value,
  });
  if (input.error) {
    if (!model) byId('verdict').textContent = 'Awaiting replay';
    status.textContent = input.error;
    return;
  }
  status.textContent = 'Replaying capture…';
  timer = setTimeout(() => run(input), 200);
}

function setFile(role, file) {
  files[role] = file;
  const filename = document.querySelector(`[data-filename="${role}"]`);
  filename.textContent = file?.name ?? (role === 'capture' ? 'Drop or choose capture' : 'Drop or choose .pb');
  if (role === 'capture') byId('clear-capture').hidden = !file;
  updateInput();
}

for (const role of [...roles, 'capture']) {
  const input = form.elements[role];
  const drop = input.closest('.drop');
  input.addEventListener('change', () => setFile(role, input.files[0]));
  drop.addEventListener('dragover', event => {
    event.preventDefault();
    drop.classList.add('drag-over');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('drag-over'));
  drop.addEventListener('drop', event => {
    event.preventDefault();
    drop.classList.remove('drag-over');
    const [file] = event.dataTransfer.files;
    if (file) {
      input.value = '';
      setFile(role, file);
    }
  });
}

form.elements.root.addEventListener('input', updateInput);
form.elements.hex.addEventListener('input', () => {
  form.elements.capture.value = '';
  setFile('capture', undefined);
});
form.addEventListener('submit', event => event.preventDefault());
byId('clear-capture').addEventListener('click', () => {
  form.elements.capture.value = '';
  setFile('capture', undefined);
  form.elements.hex.focus();
});
function loadDemo() {
  clearTimeout(timer);
  status.textContent = 'Loading demo…';
  run({ demo: true });
}
byId('demo').addEventListener('click', loadDemo);
loadDemo();
