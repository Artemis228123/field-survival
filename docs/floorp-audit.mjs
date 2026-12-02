import assert from 'node:assert/strict';
import { once } from 'node:events';

const url = process.argv[2];
assert.equal(new URL(url).hostname, '127.0.0.1');
const socket = new WebSocket('ws://127.0.0.1:9223/session');
const pending = new Map();
let sequence = 0;
socket.addEventListener('message', ({ data }) => {
  const reply = JSON.parse(data);
  const request = pending.get(reply.id);
  if (!request) return;
  pending.delete(reply.id);
  clearTimeout(request.timeout);
  if (reply.type === 'success') request.resolve(reply.result);
  else request.reject(new Error(request.method + ': ' + reply.message));
});

function send(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(id);
      reject(new Error(method + ' timed out'));
    }, 5000);
    pending.set(id, { method, resolve, reject, timeout });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

await Promise.race([
  once(socket, 'open', { signal: AbortSignal.timeout(5000) }),
  once(socket, 'error', { signal: AbortSignal.timeout(5000) }).then(() => {
    throw new Error('Configured Floorp connection failed');
  }),
]);
let context;
let session;
let browserVersion;
const measurements = [];
try {
  ({ sessionId: session, capabilities: { browserVersion } } = await send('session.new', { capabilities: {} }));
  ({ context } = await send('browsingContext.create', { type: 'tab' }));
  const evaluate = async (expression) => {
    const result = await send('script.evaluate', { expression, target: { context }, awaitPromise: true });
    assert.equal(result.type, 'success', result.exceptionDetails?.text);
    return JSON.parse(result.result.value);
  };
  const key = (value) => send('input.performActions', { context, actions: [{
    type: 'key', id: 'keyboard', actions: [{ type: 'keyDown', value }, { type: 'keyUp', value }],
  }] });
  const selected = () => evaluate('JSON.stringify(document.querySelector(".cell[aria-pressed=true]")?.getAttribute("aria-label") ?? null)');
  const focused = () => evaluate('JSON.stringify(document.activeElement.getAttribute("aria-label") || document.activeElement.id || document.activeElement.dataset.route || document.activeElement.tagName)');

  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await send('browsingContext.setViewport', { context, viewport, devicePixelRatio: 1 });
    for (const theme of ['light', 'dark']) {
      const start = performance.now();
      await send('browsingContext.navigate', { context, url, wait: 'complete' });
      const deadline = start + 30_000;
      while (!(await selected()) && performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const selectedLossMs = Math.round(performance.now() - start);
      assert.match(await selected(), /^2\.7, JSON projection, First loss$/);
      assert.ok(selectedLossMs < 30_000);

      const tabOrder = [];
      for (let index = 0; index < 16; index++) {
        await key('\uE004');
        const target = await focused();
        tabOrder.push(target);
        if (target === 'theme' && await evaluate('JSON.stringify(document.documentElement.dataset.theme)') !== theme) {
          await key('\uE007');
        }
        if (target.includes('JSON projection, First loss')) break;
      }
      assert.match(tabOrder.at(-1), /First loss/);
      await key('\uE012');
      assert.match(await focused(), /^2\.7, Relay decode, Opaque$/);
      await key('\uE014');
      await key('\uE007');
      assert.match(await focused(), /^2\.7, JSON projection, First loss$/);
      const evidence = await evaluate('JSON.stringify(document.querySelector("#evidence").innerText)');
      assert.match(evidence, /52 42 2d 34 38 32/i);
      assert.match(evidence, /Original value \[14, 20\)/);

      const layout = await evaluate(`JSON.stringify((() => {
        const matrix = document.querySelector('#matrix');
        const svg = matrix.querySelector('svg');
        const bounds = svg.getBoundingClientRect();
        const clip = matrix.getBoundingClientRect();
        const selected = svg.querySelector('.cell[aria-pressed=true] rect').getBoundingClientRect();
        const variables = getComputedStyle(document.documentElement);
        const luminance = (name) => {
          const hex = variables.getPropertyValue('--' + name).trim().slice(1);
          return hex.match(/../g).map((channel) => parseInt(channel, 16) / 255)
            .map((x) => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4)
            .reduce((sum, x, i) => sum + x * [.2126, .7152, .0722][i], 0);
        };
        const contrast = Object.fromEntries([
          ['ink', 'paper'], ['ink', 'surface'], ['muted', 'paper'], ['muted', 'surface'],
          ['muted', 'inset'], ['ink', 'stripe'], ['on-accent', 'accent'],
          ['known-ink', 'known-bg'], ['unknown-ink', 'unknown-bg'], ['loss-ink', 'loss-bg'],
          ['absent-ink', 'absent-bg'], ['loss-ink', 'inset'], ['focus', 'surface'],
          ['focus', 'loss-bg'], ['line', 'surface'],
        ].map(([fg, bg]) => {
          const [low, high] = [luminance(fg), luminance(bg)].sort((a, b) => a - b);
          return [fg + '/' + bg, Number(((high + .05) / (low + .05)).toFixed(2))];
        }));
        return {
          theme: document.documentElement.dataset.theme,
          viewport: [innerWidth, innerHeight], documentWidth: document.documentElement.scrollWidth,
          matrixWidth: matrix.clientWidth, matrixScrollWidth: matrix.scrollWidth,
          selectedVisible: selected.left >= clip.left && selected.right <= clip.right
            && selected.top >= clip.top && selected.bottom <= clip.bottom,
          svgTextOutside: [...svg.querySelectorAll('text')].filter((text) => {
            const r = text.getBoundingClientRect();
            return r.left < bounds.left || r.right > bounds.right || r.top < bounds.top || r.bottom > bounds.bottom;
          }).map((text) => text.textContent),
          overflowingPanels: [...document.querySelectorAll('.panel, .panel-heading, #evidence')]
            .filter((element) => element.scrollWidth > element.clientWidth)
            .map((element) => element.id || element.className),
          contrast,
        };
      })())`);
      assert.deepEqual(layout.viewport, [viewport.width, viewport.height]);
      assert.equal(layout.theme, theme);
      measurements.push({ ...layout, selectedLossMs, tabOrder });
    }
  }
  console.log(JSON.stringify({ browser: 'Floorp', browserVersion, measurements }, null, 2));
} finally {
  if (context) await send('browsingContext.close', { context }).catch(() => {});
  if (session) await send('session.end').catch(() => {});
  socket.close();
}
