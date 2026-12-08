// One probe run for crbug 425906330: does a ChromeDriver deliver BiDi intercept replies while it waits?
// Node >= 22, no dependencies, headless. Prints one line "RESULT <json>".
//
//   CHROMEDRIVER=/path [CHROME=/path] [LOG_PATH=/path/driver.log] node probe.mjs <case> [normal|eager|none]
//
// Every case starts a fresh ChromeDriver and session. Pages come from two origins on one local
// server, 127.0.0.1 (A) and localhost (B), so A -> B navigations are cross-site and swap process.
// outcome: pass | hang (a reply, event or command did not come back in time) | wrong (came back,
// wrong result) | delayed (latency cases: answered, but later than 500 ms) | n/a (the navigation
// never reached the network, so nothing could be intercepted) | error (the probe itself failed).
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const [CASE, STRATEGY = 'normal'] = process.argv.slice(2);
const CASE_NAMES = [
  'nav-continue', 'nav-fail', 'nav-provide', 'nav-auth', 'refresh', 'back', 'forward',
  'click-link', 'click-submit', 'actions-link', 'script-nav', 'script-fetch-sync', 'script-fetch-async',
  'tracker-bidi', 'tracker-classic', 'tracker-classic-get', 'bidi-nav-cross',
  'pause-latency', 'implicit-latency', 'sanity-classic', 'sanity-bidi',
];
if (CASE === '--list') { console.log(CASE_NAMES.join('\n')); process.exit(0); }
const PAGE_LOAD_MS = 10000;
const BIDI_MS = 12000;
const HTTP_MS = 25000;
const EVENT_MS = 12000;
const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

const result = { case: CASE, strategy: STRATEGY, outcome: 'pass', notes: [], t: {} };
const hang = (why) => { result.outcome = 'hang'; result.notes.push(why); };
const wrong = (why) => { if (result.outcome === 'pass') result.outcome = 'wrong'; result.notes.push(why); };
const note = (why) => result.notes.push(why);

// ---------- local server ----------
const hits = {};
const held = [];
const server = http.createServer((req, res) => {
  const path = req.url.split('?')[0];
  hits[path] = (hits[path] || 0) + 1;
  const html = (title, body = '') => {
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
    res.end(`<html><head><title>${title}</title></head><body>${body}</body></html>`);
  };
  switch (path) {
    case '/start':
      return html('start', `<a id="link" href="${B}/target">link</a>
        <form id="form" action="${B}/target" method="get"><input name="q" value="1"><button id="submit" type="submit">go</button></form>`);
    case '/target': return html('target', `<p id="t">target hit ${hits[path]}</p>`);
    case '/a': return html('a');
    case '/b': return html('b');
    case '/slow': return html('slow', '<img src="/slow-img">');
    case '/slow-img': held.push(res); return undefined;
    case '/release':
      for (const r of held.splice(0)) { r.writeHead(200, { 'content-type': 'image/gif' }); r.end(GIF); }
      return res.end('released');
    case '/data':
      res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
      return res.end('data-body');
    case '/auth':
      if (req.headers.authorization === `Basic ${Buffer.from('user:pass').toString('base64')}`) return html('authed');
      res.writeHead(401, { 'www-authenticate': 'Basic realm="probe"', 'content-type': 'text/html' });
      return res.end('<html><head><title>unauthorized</title></head></html>');
    default:
      res.writeHead(404); return res.end();
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const A = `http://127.0.0.1:${port}`;
const B = `http://localhost:${port}`;
const release = () => fetch(`${A}/release`);
const pattern = (host, pathname) => ({ type: 'pattern', protocol: 'http', hostname: host, port: String(port), pathname });

// ---------- driver ----------
const freePort = () => new Promise((resolve) => { const srv = net.createServer(); srv.listen(0, () => { const p = srv.address().port; srv.close(() => resolve(p)); }); });
const DRIVER_PORT = await freePort();
const driverArgs = [`--port=${DRIVER_PORT}`];
if (process.env.LOG_PATH) driverArgs.push('--verbose', `--log-path=${process.env.LOG_PATH}`);
const driver = spawn(process.env.CHROMEDRIVER, driverArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
await new Promise((resolve, reject) => {
  driver.stdout.on('data', (d) => { if (String(d).includes('started successfully')) resolve(); });
  driver.on('exit', (c) => reject(new Error(`driver exited ${c}`)));
});

const classic = async (method, path, body, timeoutMs = HTTP_MS) => {
  const t0 = Date.now();
  try {
    const res = await fetch(`http://localhost:${DRIVER_PORT}${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await res.json();
    return { ok: res.ok, value: json.value, elapsed: Date.now() - t0 };
  } catch {
    return { ok: false, clientTimeout: true, elapsed: Date.now() - t0 };
  }
};
const describe = (r) => {
  if (r.clientTimeout) return `no HTTP response in ${r.elapsed} ms`;
  if (r.timeout) return `no BiDi answer in ${r.elapsed} ms`;
  if (r.type) return `${r.type}${r.error ? ` ${r.error}` : ''} in ${r.elapsed} ms`;
  return r.ok ? `success in ${r.elapsed} ms` : `error ${r.value?.error} in ${r.elapsed} ms: ${String(r.value?.message).split('\n')[0].slice(0, 160)}`;
};

const chromeOptions = (extraArgs = []) => {
  const o = { args: ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', ...extraArgs] };
  if (process.env.CHROME) o.binary = process.env.CHROME;
  return o;
};
const capabilities = ({ bidi = true, extraArgs = [] } = {}) => {
  const alwaysMatch = { browserName: 'chrome', 'goog:chromeOptions': chromeOptions(extraArgs), pageLoadStrategy: STRATEGY };
  if (bidi) alwaysMatch.webSocketUrl = true;
  return { alwaysMatch };
};

let ws;
let sessionId;
let nextId = 1;
const pending = new Map();
const events = [];
const waiters = [];
function onMessage({ data }) {
  const msg = JSON.parse(data);
  if (msg.id !== undefined) {
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); p(msg); }
  } else if (msg.method) {
    const ev = { method: msg.method, params: msg.params, at: Date.now() };
    events.push(ev);
    for (const w of waiters.splice(0)) { if (w.method === ev.method && w.filter(ev.params)) w.resolve(ev); else waiters.push(w); }
  }
}
function bidi(method, params = {}, timeoutMs = BIDI_MS) {
  const id = nextId++;
  const t0 = Date.now();
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve) => {
    const timer = setTimeout(() => { pending.delete(id); resolve({ timeout: true, elapsed: Date.now() - t0 }); }, timeoutMs);
    pending.set(id, (msg) => { clearTimeout(timer); resolve({ ...msg, elapsed: Date.now() - t0 }); });
  });
}
function waitEvent(method, filter = () => true, timeoutMs = EVENT_MS, since = 0) {
  const seen = events.find((e) => e.at >= since && e.method === method && filter(e.params));
  if (seen) return Promise.resolve(seen);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    waiters.push({ method, filter, resolve: (ev) => { clearTimeout(timer); resolve(ev); } });
  });
}
const openSocket = async (url) => {
  ws = new WebSocket(url);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = onMessage;
};

async function newClassicSession(opts) {
  const r = await classic('POST', '/session', { capabilities: capabilities(opts) });
  if (!r.ok) throw new Error(`new session: ${describe(r)}`);
  sessionId = r.value.sessionId;
  const caps = r.value.capabilities;
  result.browserVersion = caps.browserVersion;
  result.driverVersion = caps.chrome?.chromedriverVersion?.split(' ')[0];
  await classic('POST', `/session/${sessionId}/timeouts`, { pageLoad: PAGE_LOAD_MS, script: 15000 });
  if (caps.webSocketUrl) await openSocket(caps.webSocketUrl);
}
async function newBidiSession(opts) {
  await openSocket(`ws://localhost:${DRIVER_PORT}/session`);
  const r = await bidi('session.new', { capabilities: capabilities({ ...opts, bidi: false }) });
  if (r.type !== 'success') throw new Error(`session.new: ${JSON.stringify(r)}`);
  result.browserVersion = r.result.capabilities.browserVersion;
}
const s = (p) => `/session/${sessionId}${p}`;
let context;
const topContext = async () => { context = (await bidi('browsingContext.getTree')).result.contexts[0].context; return context; };
const subscribe = (evs) => bidi('session.subscribe', { events: evs });
const title = async () => {
  const r = await bidi('script.evaluate', { expression: 'document.title', target: { context }, awaitPromise: false }, 5000);
  return r.timeout ? null : r.result?.result?.value;
};
const classicGet = (url) => classic('POST', s('/url'), { url });
const findElement = async (css) => (await classic('POST', s('/element'), { using: 'css selector', value: css })).value[ELEMENT];

// ---------- the shared intercept routine ----------
const REPLIES = {
  continue: (id) => ['network.continueRequest', { request: id }],
  fail: (id) => ['network.failRequest', { request: id }],
  provide: (id) => ['network.provideResponse', {
    request: id, statusCode: 200,
    headers: [{ name: 'content-type', value: { type: 'string', value: 'text/html' } }],
    body: { type: 'string', value: '<html><head><title>stubbed</title></head><body>stubbed</body></html>' },
  }],
  auth: (id) => ['network.continueWithAuth', { request: id, action: 'provideCredentials', credentials: { type: 'password', username: 'user', password: 'pass' } }],
};
const failed = (c) => c.clientTimeout || c.timeout || c.ok === false || c.type === 'error';

// Installs an intercept, runs the trigger (a promise-returning command), replies to the blocked
// request, and checks the command result and, if given, the resulting page title.
async function intercepted({ urlPattern, matches, trigger, reply = 'continue', phase = 'beforeRequestSent', expectTitle, check }) {
  const eventName = phase === 'authRequired' ? 'network.authRequired' : 'network.beforeRequestSent';
  const add = await bidi('network.addIntercept', { phases: [phase], urlPatterns: [urlPattern] });
  if (add.type !== 'success') throw new Error(`addIntercept: ${JSON.stringify(add)}`);
  const t0 = Date.now();
  const isBlocked = (p) => p.isBlocked && matches(p.request.url);
  const blocked = waitEvent(eventName, isBlocked, EVENT_MS, t0);
  let done = null;
  const cmd = trigger().then((r) => { done = r; return r; });
  const ev = await blocked;
  let late = null;
  if (ev) {
    result.t.event = ev.at - t0;
  } else {
    await cmd;
    late = await waitEvent(eventName, isBlocked, 3000, t0);
    if (!late && done && !failed(done)) {
      result.outcome = 'n/a';
      note(`no request was intercepted; command ${describe(done)}`);
      return;
    }
    hang(`blocked ${eventName} not delivered within ${EVENT_MS} ms of the command`
      + (late ? `; arrived at ${late.at - t0} ms, after the command ended (${describe(done)})` : `; never arrived (command ${describe(done)})`));
  }
  const target = ev || late;
  if (!target) return;
  const [m, params] = REPLIES[reply](target.params.request.request);
  const r = await bidi(m, params);
  result.t.reply = r.elapsed;
  if (r.timeout) hang(`${m} not answered within ${BIDI_MS} ms`);
  else if (r.type !== 'success') wrong(`${m} returned ${r.error}: ${r.message}`);
  const c = await cmd;
  result.t.command = c.elapsed;
  result.command = describe(c);
  if (c.clientTimeout || c.timeout) hang(`command: ${describe(c)}`);
  else if (c.ok === false && c.value?.error === 'timeout') hang(`command hit the page load timeout: ${describe(c)}`);
  if (expectTitle !== undefined) {
    await sleep(300);
    const t = await title();
    result.title = t;
    if (t === null) hang('script.evaluate for the title got no answer');
    else if (typeof expectTitle === 'function' ? !expectTitle(t) : t !== expectTitle) wrong(`page title "${t}"`);
  }
  if (check) await check(c);
}

// The navigation tracker race from repro.mjs: /slow's load event fires while the cross-site target is paused.
async function trackerRace(navigate) {
  await subscribe(['network.beforeRequestSent']);
  await topContext();
  await bidi('browsingContext.navigate', { context, url: `${A}/slow`, wait: 'none' });
  await bidi('network.addIntercept', { phases: ['beforeRequestSent'], urlPatterns: [pattern('localhost', '/target')] });
  const t0 = Date.now();
  const blocked = waitEvent('network.beforeRequestSent', (p) => p.isBlocked && p.request.url.startsWith(`${B}/target`), EVENT_MS, t0);
  const nav = navigate(`${B}/target`);
  const ev = await blocked;
  if (!ev) {
    await release();
    hang('blocked beforeRequestSent not delivered');
    result.command = describe(await nav);
    return;
  }
  result.t.event = ev.at - t0;
  await release();
  await sleep(1000);
  const [m, params] = REPLIES.provide(ev.params.request.request);
  const r = await bidi(m, params);
  result.t.reply = r.elapsed;
  if (r.timeout) hang(`${m} not answered within ${BIDI_MS} ms`);
  const n = await nav;
  result.t.command = n.elapsed;
  result.command = describe(n);
  if (n.timeout || n.clientTimeout) hang(`navigate: ${describe(n)}`);
  else if (n.ok === false && n.value?.error === 'timeout') hang(`navigate hit the page load timeout: ${describe(n)}`);
  else if (failed(n)) wrong(`navigate: ${describe(n)}`);
  const t = await title();
  result.title = t;
  if (t === null) hang('session no longer answers script.evaluate');
  else if (t !== 'stubbed') wrong(`page title "${t}"`);
}

// A BiDi round trip and a console event while a Classic command sits in a wait.
async function latencyDuring(startClassic) {
  await subscribe(['log.entryAdded']);
  await topContext();
  await classicGet(`${A}/a`);
  const cmd = startClassic();
  await sleep(500);
  const t0 = Date.now();
  const logged = waitEvent('log.entryAdded', (p) => p.text === 'ping', 8000, t0);
  const r = await bidi('script.evaluate', { expression: "console.log('ping'); 1", target: { context }, awaitPromise: false }, 8000);
  const ev = await logged;
  const c = await cmd;
  result.t.reply = r.elapsed;
  result.t.event = ev ? ev.at - t0 : null;
  result.t.command = c.elapsed;
  result.command = describe(c);
  if (r.timeout) hang('script.evaluate not answered within 8 s');
  if (!ev) hang('log.entryAdded not delivered within 8 s');
  if (result.outcome === 'pass' && (r.elapsed > 500 || ev.at - t0 > 500)) { result.outcome = 'delayed'; note(`reply ${r.elapsed} ms, event ${ev.at - t0} ms`); }
}

// Ordinary Classic behaviour, no intercept.
async function sanity() {
  const steps = [];
  const step = async (label, r, expect) => {
    const t = (await classic('GET', s('/title'))).value;
    steps.push(`${label} ${r.ok ? 'ok' : r.value?.error ?? 'no response'} ${r.elapsed} ms -> "${t}"`);
    if (!r.ok) (r.clientTimeout || r.value?.error === 'timeout' ? hang : wrong)(`${label}: ${describe(r)}`);
    else if (STRATEGY === 'normal' && t !== expect) wrong(`${label}: title "${t}", expected "${expect}"`);
  };
  await step('get', await classicGet(`${A}/start`), 'start');
  await step('click', await classic('POST', s(`/element/${await findElement('#link')}/click`), {}), 'target');
  await step('back', await classic('POST', s('/back'), {}), 'start');
  await step('forward', await classic('POST', s('/forward'), {}), 'target');
  await step('refresh', await classic('POST', s('/refresh'), {}), 'target');
  await step('script nav', await classic('POST', s('/execute/sync'), { script: 'location.href = arguments[0]', args: [`${A}/start`] }), 'start');
  await step('form', await classic('POST', s(`/element/${await findElement('#submit')}/click`), {}), 'target');
  const e = await classic('POST', s('/execute/async'), { script: 'const done = arguments[arguments.length - 1]; setTimeout(() => done(7), 100)', args: [] });
  if (e.value !== 7) wrong(`execute async returned ${JSON.stringify(e.value)}`);
  note(steps.join('; '));
}

// ---------- cases ----------
const classicNav = (reply, urlPath = '/target', expectTitle = 'target', phase = 'beforeRequestSent') => async () => {
  await newClassicSession();
  await subscribe(['network.beforeRequestSent', 'network.authRequired']);
  await classicGet(`${A}/start`);
  await topContext();
  await intercepted({
    urlPattern: pattern('localhost', urlPath), matches: (u) => u.startsWith(`${B}${urlPath}`), phase, reply,
    trigger: () => classicGet(`${B}${urlPath}`), expectTitle,
  });
};
const classicFromStart = async () => {
  await newClassicSession();
  await subscribe(['network.beforeRequestSent']);
  await classicGet(`${A}/start`);
  await topContext();
};
const toTarget = { urlPattern: null, matches: null, expectTitle: 'target' };
const targetPattern = () => ({ ...toTarget, urlPattern: pattern('localhost', '/target'), matches: (u) => u.startsWith(`${B}/target`) });
const dataPattern = () => ({ urlPattern: pattern('127.0.0.1', '/data'), matches: (u) => u.startsWith(`${A}/data`) });
const returnsData = (c) => { if (c.ok && c.value !== 'data-body') wrong(`script returned ${JSON.stringify(c.value)}`); };

const CASES = {
  'nav-continue': classicNav('continue'),
  'nav-fail': classicNav('fail', '/target', (t) => t !== 'target'),
  'nav-provide': classicNav('provide', '/target', 'stubbed'),
  'nav-auth': classicNav('auth', '/auth', 'authed', 'authRequired'),
  refresh: async () => {
    await newClassicSession();
    await subscribe(['network.beforeRequestSent']);
    await classicGet(`${B}/target`);
    await topContext();
    await intercepted({
      ...targetPattern(), trigger: () => classic('POST', s('/refresh'), {}),
      check: () => { if (hits['/target'] !== 2) wrong(`server saw ${hits['/target']} requests for /target`); },
    });
  },
  back: async () => {
    await newClassicSession({ extraArgs: ['--disable-features=BackForwardCache'] });
    await subscribe(['network.beforeRequestSent']);
    await classicGet(`${A}/a`);
    await classicGet(`${B}/b`);
    await topContext();
    await intercepted({ urlPattern: pattern('127.0.0.1', '/a'), matches: (u) => u.startsWith(`${A}/a`), trigger: () => classic('POST', s('/back'), {}), expectTitle: 'a' });
  },
  forward: async () => {
    await newClassicSession({ extraArgs: ['--disable-features=BackForwardCache'] });
    await subscribe(['network.beforeRequestSent']);
    await classicGet(`${A}/a`);
    await classicGet(`${B}/b`);
    await classic('POST', s('/back'), {});
    await topContext();
    await intercepted({ urlPattern: pattern('localhost', '/b'), matches: (u) => u.startsWith(`${B}/b`), trigger: () => classic('POST', s('/forward'), {}), expectTitle: 'b' });
  },
  'click-link': async () => {
    await classicFromStart();
    const el = await findElement('#link');
    await intercepted({ ...targetPattern(), trigger: () => classic('POST', s(`/element/${el}/click`), {}) });
  },
  'click-submit': async () => {
    await classicFromStart();
    const el = await findElement('#submit');
    await intercepted({ ...targetPattern(), trigger: () => classic('POST', s(`/element/${el}/click`), {}) });
  },
  'actions-link': async () => {
    await classicFromStart();
    const el = await findElement('#link');
    const actions = [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [
      { type: 'pointerMove', duration: 0, origin: { [ELEMENT]: el }, x: 0, y: 0 }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }];
    await intercepted({ ...targetPattern(), trigger: () => classic('POST', s('/actions'), { actions }) });
  },
  'script-nav': async () => {
    await classicFromStart();
    await intercepted({ ...targetPattern(), trigger: () => classic('POST', s('/execute/sync'), { script: 'location.href = arguments[0]', args: [`${B}/target`] }) });
  },
  'script-fetch-sync': async () => {
    await classicFromStart();
    await intercepted({ ...dataPattern(), check: returnsData,
      trigger: () => classic('POST', s('/execute/sync'), { script: "return fetch('/data').then((r) => r.text())", args: [] }) });
  },
  'script-fetch-async': async () => {
    await classicFromStart();
    await intercepted({ ...dataPattern(), check: returnsData,
      trigger: () => classic('POST', s('/execute/async'), { script: "const done = arguments[arguments.length - 1]; fetch('/data').then((r) => r.text()).then(done)", args: [] }) });
  },
  'tracker-bidi': async () => { await newBidiSession(); await trackerRace((url) => bidi('browsingContext.navigate', { context, url, wait: 'complete' }, 20000)); },
  'tracker-classic': async () => { await newClassicSession(); await trackerRace((url) => bidi('browsingContext.navigate', { context, url, wait: 'complete' }, 20000)); },
  'tracker-classic-get': async () => { await newClassicSession(); await trackerRace((url) => classicGet(url)); },
  'bidi-nav-cross': async () => {
    await newBidiSession();
    await subscribe(['network.beforeRequestSent']);
    await topContext();
    await bidi('browsingContext.navigate', { context, url: `${A}/start`, wait: 'complete' });
    await intercepted({ ...targetPattern(), trigger: () => bidi('browsingContext.navigate', { context, url: `${B}/target`, wait: 'complete' }, 20000) });
  },
  'pause-latency': async () => {
    await newClassicSession();
    await latencyDuring(() => classic('POST', s('/actions'), { actions: [{ type: 'none', id: 'n', actions: [{ type: 'pause', duration: 3000 }] }] }));
  },
  'implicit-latency': async () => {
    await newClassicSession();
    await classic('POST', s('/timeouts'), { implicit: 3000 });
    await latencyDuring(() => classic('POST', s('/element'), { using: 'css selector', value: '#missing' }));
  },
  'sanity-classic': async () => { await newClassicSession({ bidi: false }); await sanity(); },
  'sanity-bidi': async () => { await newClassicSession(); await topContext(); await sanity(); },
};

// ---------- run ----------
if (Object.keys(CASES).join() !== CASE_NAMES.join()) throw new Error('CASE_NAMES is out of date');
try {
  if (!CASES[CASE]) throw new Error(`unknown case ${CASE}; one of ${Object.keys(CASES).join(', ')}`);
  await CASES[CASE]();
  if (ws && result.outcome !== 'n/a') {
    const alive = await bidi('browsingContext.getTree', {}, 5000);
    if (alive.timeout) hang('session no longer answers browsingContext.getTree');
  }
} catch (e) {
  result.outcome = 'error';
  note(String(e?.stack || e).split('\n').slice(0, 3).join(' | '));
}
if (sessionId) await classic('DELETE', `/session/${sessionId}`, undefined, 5000);
console.log(`RESULT ${JSON.stringify(result)}`);
ws?.close();
driver.kill('SIGKILL');
server.closeAllConnections();
server.close();
process.exit(0);
