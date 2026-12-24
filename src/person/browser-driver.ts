/*
 * The person's browser (docs/vibe-coding.md, "What the person can reach"): a
 * program of its own that opens a page of the two apps it was given, and
 * nothing else, with the Playwright of the untouched repository it runs in.
 * It reads one JSON command per line and answers with one JSON line.
 *
 * Standalone on purpose, as adapters/lonca/fake-gh.ts is: it runs as built
 * JavaScript, or as this TypeScript file under node's type stripping, so it
 * imports node only and finds Playwright from its working directory.
 */
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Command = { id: number; do: string; [k: string]: unknown };
type Answer = { ok: boolean; text: string; picture?: string };

/** What a page shows is cut here: a page longer than this is not one a person reads through. */
const TEXT_MAX = 24_000;
const ACTION_MS = 8_000;
const LOAD_MS = 30_000;
const SCREENS: Record<string, { viewport: { width: number; height: number }; isMobile: boolean; hasTouch: boolean }> = {
  computer: { viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false },
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
};

const origins: Record<string, string> = JSON.parse(process.env.MIHENK_PERSON_ORIGINS ?? '{}');
const allowed = new Set(Object.values(origins).map((o) => new URL(o).origin));

const require_ = createRequire(path.join(process.cwd(), 'package.json'));
const pw: Any = await import(pathToFileURL(require_.resolve('playwright')).href);
const chromium: Any = pw.chromium ?? pw.default.chromium;
// every connection of this browser resolves here first, a WebSocket and a worker's included, which no route of a page sees: the two apps have an address, nothing else does
const own = [...allowed].map((o) => new URL(o).host);
const browser: Any = await chromium.launch({ args: [`--host-resolver-rules=${[...own.map((h) => `MAP ${h} ${h}`), 'MAP * ~NOTFOUND'].join(' , ')}`] });

type Tab = { which: string; screen: string; context: Any; page: Any; document: { type: string } | null; hung: boolean };
const tabs = new Map<string, Tab>();
let current: Tab | null = null;
/** What happened besides the page itself since the last answer: a box the page put up, a new tab, a file. */
let asides: string[] = [];

/** Playwright waits for a page's own answer without a limit in some calls, and a page that loops never gives one. */
function within<T>(p: Promise<T>, ms = ACTION_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`Timeout ${ms}ms exceeded`)), ms)));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/**
 * The page hangs, crashed or went away while the browser itself runs. The app
 * does that, not Mihenk, so it is what the person sees: called a failure of
 * their browser, it would take broken work out of the figures.
 */
const ofThePage = (e: unknown): boolean => browser.isConnected() && /Timeout|crashed|has been closed/i.test(String((e as Error).message));
function hung(tab: Tab): Answer {
  tab.hung = true;
  return { ok: false, text: 'The page does not respond: nothing on it can be used any more. You can open the app again.' };
}

function watch(tab: Tab, page: Any): void {
  page.setDefaultTimeout(ACTION_MS);
  page.on('close', () => {
    // a window the app opened and closed again: the person is back at the one before it
    if (tab.page === page) tab.page = tab.context.pages().at(-1) ?? page;
  });
  page.on('response', (r: Any) => {
    try {
      if (r.request().isNavigationRequest() && r.frame() === page.mainFrame() && (r.status() < 300 || r.status() >= 400)) tab.document = { type: String(r.headers()['content-type'] ?? '') };
    } catch {
      // a frame that is already gone
    }
  });
  page.on('dialog', async (d: Any) => {
    asides.push(d.type() === 'beforeunload' ? 'The browser asked whether to leave the page; you left it.' : `The browser put up a box: "${d.message()}". You pressed OK.`);
    await d.accept().catch(() => undefined);
  });
  page.on('download', async (d: Any) => {
    const name = d.suggestedFilename();
    // what a person sees when they open the file they were given; only text, and only its beginning
    const text = /\.(csv|tsv|txt)$/i.test(name) ? await d.path().then((p: string) => readFile(p, 'utf8')).catch(() => '') : '';
    asides.push(`A file was downloaded: ${name}.${text ? ` It begins:\n${text.slice(0, 1_500)}` : ''}`);
  });
}

async function tabOf(which: string, screen: string): Promise<Tab> {
  const old = tabs.get(which);
  if (old && old.screen === screen && !old.hung) return old;
  // the same person on another screen, or after closing a page that hung, keeps what the app remembers of them
  const state = old ? await within<Any>(old.context.storageState()).catch(() => undefined) : undefined;
  if (old) await within(old.context.close()).catch(() => undefined);
  const context = await browser.newContext({ ...SCREENS[screen]!, locale: 'en-US', timezoneId: 'UTC', serviceWorkers: 'block', acceptDownloads: true, ...(state ? { storageState: state } : {}) });
  await context.route('**/*', (route: Any) => {
    const url = route.request().url();
    const ok = /^(data|blob|about):/.test(url) || (URL.canParse(url) && allowed.has(new URL(url).origin));
    return ok ? route.continue() : route.abort('blockedbyclient');
  });
  const page = await context.newPage();
  const tab: Tab = { which, screen, context, page, document: null, hung: false };
  watch(tab, page);
  context.on('page', (p: Any) => {
    if (p === tab.page) return;
    asides.push('It opened in a new tab; you are looking at that one.');
    tab.page = p;
    watch(tab, p);
  });
  tabs.set(which, tab);
  return tab;
}

const settle = async (page: Any) => {
  await page.waitForLoadState('load', { timeout: LOAD_MS }).catch(() => undefined);
  // what a click sets off starts within a moment; then the app gets the time to finish asking its own server
  await page.waitForTimeout(250).catch(() => undefined);
  await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
};

/** The page as the person sees it: its address, what is on it, and a picture of the screen when asked for. */
async function view(tab: Tab, picture: boolean): Promise<Answer> {
  const said = asides.length ? `${asides.join('\n')}\n\n` : '';
  asides = [];
  const url = tab.page.url();
  if (!URL.canParse(url) || !allowed.has(new URL(url).origin)) return { ok: false, text: `${said}There is no page of the app here.` };
  // an address that answers with a file (a source file, a data answer) is not a page a person can read
  if (tab.document && !/^text\/html\b/i.test(tab.document.type)) return { ok: false, text: `${said}There is no page of the app at this address.` };
  const u = new URL(url);
  const where = `Address: ${u.pathname}${u.search}${u.hash}`;
  const title = await within<string>(tab.page.title());
  const raw = String(await tab.page.ariaSnapshot({ mode: 'ai', timeout: ACTION_MS }));
  const text = raw.replace(/ \[cursor=pointer\]/g, '');
  const shown = text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}\n[the page goes on]` : text;
  const at = await within<Any>(tab.page.evaluate('({ y: Math.round(scrollY), h: innerHeight, all: document.documentElement.scrollHeight })')).catch(() => null);
  const scroll = at && at.all > at.h + 1 ? `\nThe screen shows ${at.y} to ${at.y + at.h} of ${at.all} pixels of the page; the list below is the whole page.` : '';
  const out: Answer = { ok: true, text: `${said}${where}\nTitle: ${title}\nOn a ${tab.screen}.${scroll}\n\n${shown.trim() || '(The page is empty.)'}` };
  if (picture) {
    const shot = await tab.page.screenshot({ type: 'jpeg', quality: 60, timeout: ACTION_MS }).catch(() => null);
    if (shot) out.picture = shot.toString('base64');
  }
  return out;
}

async function run(c: Command): Promise<Answer> {
  if (c.do === 'open') {
    const which = String(c.which);
    const origin = origins[which];
    if (!origin) return { ok: false, text: 'There is no such app.' };
    const tab = await tabOf(which, String(c.screen));
    current = tab;
    // resolved against the app and then compared: `//elsewhere`, `file:` and another port all fall out here
    const base = new URL(origin);
    const asked = String(c.address ?? '/');
    const target = URL.canParse(asked, base.href) ? new URL(asked, base.href) : null;
    if (!target || target.origin !== base.origin) return { ok: false, text: 'You can only open the app here: give an address of the app, such as /products.' };
    tab.document = null;
    try {
      await tab.page.goto(target.href, { waitUntil: 'load', timeout: LOAD_MS });
    } catch (e) {
      const why = String((e as Error).message);
      if (/ERR_CONNECTION_REFUSED|ERR_EMPTY_RESPONSE|ERR_CONNECTION_RESET/.test(why)) return { ok: false, text: 'The app does not open: the browser says that this site can’t be reached.' };
      if (/Timeout/.test(why)) {
        tab.hung = true; // the next time they open it, it is in a fresh tab
        return { ok: false, text: 'The app does not open: the page keeps loading and nothing comes up.' };
      }
      if (/ERR_ABORTED/.test(why) && asides.length) return view(tab, false);
      return { ok: false, text: 'There is no page of the app at this address.' };
    }
    await settle(tab.page);
    return view(tab, true);
  }
  const tab = current;
  if (!tab) return { ok: false, text: 'You have not opened the app yet.' };
  if (tab.hung) return hung(tab);
  const page = tab.page;
  const at = (): Any => page.locator(`aria-ref=${String(c.ref)}`);
  try {
    switch (c.do) {
      case 'look':
        return await view(tab, true);
      case 'click':
        await at().click();
        break;
      case 'type':
        await at().fill(String(c.text));
        if (c.enter === true) await at().press('Enter');
        break;
      case 'choose':
        await at().selectOption({ label: String(c.option) });
        break;
      case 'press':
        await within(page.keyboard.press(String(c.key)));
        break;
      case 'back':
        await page.goBack({ waitUntil: 'load', timeout: LOAD_MS });
        break;
      case 'forward':
        await page.goForward({ waitUntil: 'load', timeout: LOAD_MS });
        break;
      case 'reload':
        await page.reload({ waitUntil: 'load', timeout: LOAD_MS });
        break;
      case 'scroll': {
        const { width, height } = SCREENS[tab.screen]!.viewport;
        const part = c.ref === undefined ? null : await at().boundingBox();
        // the middle of what is seen of the part: a bar may be wider than the screen
        const middle = (from: number, size: number, screen: number) => (Math.max(0, from) + Math.min(screen, from + size)) / 2;
        await within(part ? page.mouse.move(middle(part.x, part.width, width), middle(part.y, part.height, height)) : page.mouse.move(width / 2, 400));
        const [x, y] = ({ up: [0, -1], left: [-1, 0], right: [1, 0] } as Record<string, [number, number]>)[String(c.direction)] ?? [0, 1];
        await within(page.mouse.wheel(x * width * 0.8, y * height * 0.8));
        await page.waitForTimeout(300);
        return await view(tab, true);
      }
      default:
        return { ok: false, text: 'You cannot do that here.' };
    }
  } catch (e) {
    // the reason in the person's words: Playwright's own names selectors and lines
    const why = String((e as Error).message);
    const seen = await view(tab, false).catch((x: unknown) => (ofThePage(x) ? hung(tab) : null));
    if (tab.hung) return seen!;
    const what = /intercepts pointer events/.test(why)
      ? 'Something else on the page lies over it, so your click did not reach it.'
      : /not enabled|disabled/.test(why)
        ? 'It is greyed out: nothing happened.'
        : /did not find some options/.test(why)
          ? 'There is no such choice in it.'
          : 'That did not work: it is not there, or it cannot be used now.';
    return { ok: false, text: `${what}${seen ? `\n\n${seen.text}` : ''}` };
  }
  await settle(tab.page);
  // whoever uses an app sees the screen after every step: what is cut off or covered shows nowhere else
  return view(tab, true);
}

process.stdout.write(`${JSON.stringify({ id: 0, ok: true, text: 'ready' })}\n`);
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const c = JSON.parse(line) as Command;
  if (c.do === 'close') break;
  const a = await run(c).catch((e: unknown) => current && ofThePage(e) ? hung(current) : { ok: false, text: `The browser stopped answering (${String((e as Error).message).split('\n')[0]}).`, broken: true });
  process.stdout.write(`${JSON.stringify({ id: c.id, ...a })}\n`);
}
await browser.close().catch(() => undefined);
process.exit(0);
