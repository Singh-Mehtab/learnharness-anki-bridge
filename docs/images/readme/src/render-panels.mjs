// Capture the built plugin with synthetic sessions, review results and host controls.
// No LearnHarness server, profile, backend or network access. See README.md here.
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
const { chromium } = await import(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const root = path.resolve(import.meta.dirname, '../../../..');
const css = process.env.LH_CSS;
if (!css) throw new Error('Set LH_CSS to the LearnHarness theme CSS in .next/static/chunks.');
const fake = stripTypeScriptTypes(await readFile(path.join(root, 'tests/fake-ui.ts'), 'utf8'));
const manifest = JSON.parse(await readFile(path.join(root, 'dist/manifest.json'), 'utf8'));
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 1400 }, deviceScaleFactor: 2, timezoneId: 'UTC', locale: 'en-US' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('requestfailed', request => errors.push(request.url()));
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html class="dark">
      <link rel="stylesheet" href="/chunks/theme.css"><link rel="stylesheet" href="/styles.css">
      <style>:root { --font-jetbrains: 'JetBrains Mono', monospace; --font-sans3: 'Source Sans 3', sans-serif; }</style>
      <body class="font-ui antialiased"><main></main>` });
    if (pathname === '/fake.js') return route.fulfill({ contentType: 'text/javascript', body: fake });
    if (pathname === '/chunks/theme.css') return route.fulfill({ path: css });
    if (/^\/media\/[\w.-]+\.woff2?$/.test(pathname)) return route.fulfill({ path: path.resolve(path.dirname(css), '..', pathname.slice(1)) });
    if (['/main.js', '/styles.css'].includes(pathname)) return route.fulfill({ path: path.join(root, 'dist', pathname) });
    return route.abort();
  });
  await page.goto('http://panels.invalid/');
  await page.evaluate(async manifest => {
    const { activate } = await import('/main.js');
    const { fakeUi } = await import('/fake.js');
    const ui = fakeUi();
    const mountButton = ui.mountButton;
    ui.mountButton = (container, props, options) => {
      const handle = mountButton(container, props, options);
      const style = { ghost: '', outline: 'border border-input', secondary: 'bg-secondary text-secondary-foreground' };
      container.lastChild.className = `inline-flex items-center rounded-md px-3 h-8 text-sm font-medium disabled:opacity-50 ${style[props.variant] ?? 'bg-primary text-primary-foreground'}`;
      return handle;
    };
    ui.mountModelPicker = container => {
      const button = document.createElement('button');
      button.className = 'border border-border rounded-full px-2 h-7 text-xs';
      button.textContent = '— ▾'; container.append(button);
      return { update() {}, dispose: () => button.remove() };
    };
    const checkedAt = Date.parse('2026-12-10T12:00:00Z');
    const destination = { profile: 'Throwaway', url: 'http://127.0.0.1:8765/' };
    const topic = (id, nodeName, name, front, back, deck, lapses, reps, days) => {
      const recentAgain = days.map(n => checkedAt - n * 86400000);
      const sessionId = `session-${id}`;
      return { nodeId: `n${id}`, nodeName, inGraph: true, sessions: [{ id: sessionId, name }],
        totals: { lapses, recentAgain: days.length, leech: 0, cards: 1, cardsChecked: 1 },
        cards: [{ lhId: `c${id}`, noteId: id, sessionId, sessionName: name, kind: 'fact', front, back, lapses, reps, recentAgain, decks: [deck] }] };
    };
    const topics = [
      topic(1, 'Refrigerator coefficient of performance', 'Heat engines and the second law',
        'What does the coefficient of performance of a refrigerator compare?', 'Heat removed from the cold reservoir per unit of work put in.', 'Physics::Thermodynamics', 4, 15, [27, 19, 7]),
      topic(2, 'Michaelis constant', 'Enzyme kinetics', 'What does the Michaelis constant measure?',
        'The substrate concentration at which the reaction rate is half its maximum.', 'Biochemistry', 2, 11, [12, 6]),
    ];
    const session = { id: 'session-1', title: topics[0].sessions[0].name, exists: true, nodeCount: 1, flagCount: 0, waitingCount: 0 };
    const state = { destination, settings: { url: destination.url, tagTemplate: '{deck}' }, cards: [], generations: [], regenerations: [],
      generationSettings: { cardsPerNode: 2, enabledKinds: ['fact', 'equation'], model: null, cloze: 'prefer' } };
    const idea = { id: 'carnot', name: 'Carnot efficiency', statement: 'The efficiency depends on the two reservoir temperatures.',
      cards: { waiting: 0, sent: 0, sentElsewhere: 0 }, coverage: { state: 'no-cards', selectable: true, uncarded: true } };
    const coverage = { nodes: [idea], flags: [], missing: [], cardsPerNode: 2, paired: true };
    const responses = { snapshot: state, generationStatus: state, sessions: { sessions: [session], unresolved: [] },
      coverageContext: coverage, sessionFlow: { ...coverage, session }, connection: { profile: destination.profile, decks: [], tags: [] },
      lastReviewCheck: { running: false, check: { checkedAt, destination, topics, counts: { sent: 2, checked: 2, quietTopics: 0, notReviewed: 0 } } } };
    let bridge;
    const noop = () => {};
    activate({ manifest, ui, signal: new AbortController().signal, cleanup: noop, registerAction: noop, placeAction: noop,
      registerSettings: noop, onAppEvent: noop, onResync: () => noop, app: {},
      registerView(view) { if (view.id === 'bridge') bridge = view; },
      async call(name) {
        if (!(name in responses)) throw new Error(`Missing screenshot fixture: ${name}`);
        return structuredClone(responses[name]);
      } });
    await bridge.mount(document.querySelector('main'), new AbortController().signal);
  }, manifest);
  const capture = async (panel, name) => {
    await page.evaluate(() => document.fonts.ready);
    if (errors.length) throw new Error(errors.join('\n'));
    await panel.screenshot({ path: path.resolve(import.meta.dirname, '..', `${name}.png`), animations: 'disabled' });
  };
  await page.getByText('Blank uses the strong model and its reasoning level.').waitFor();
  await page.getByRole('checkbox', { name: 'Select Carnot efficiency' }).check({ timeout: 3000 });
  await page.getByRole('button', { name: 'Write cards for 1 idea' }).waitFor({ timeout: 3000 });
  await capture(page.locator('section.ab-step').filter({ has: page.locator('.ab-write-settings') }), 'write');
  await page.getByRole('tab', { name: 'Check Anki reviews' }).click();
  await page.getByRole('checkbox', { name: /Select Refrigerator/ }).check();
  await page.getByRole('button', { name: 'Practise selected (1)' }).waitFor();
  await capture(page.getByRole('tabpanel'), 'topics');
} finally { await browser.close(); }
