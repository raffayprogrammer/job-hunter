/**
 * Chrome lifecycle. Drives the locally installed Google Chrome against a
 * profile dedicated to this application, so automation never mixes with
 * everyday browsing and your normal Chrome can stay open alongside it.
 */
import puppeteer, { type Browser, type Page } from 'puppeteer-core';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config';
import { log } from '../logger';

const WINDOWS_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA ?? '', 'Google\\Chrome\\Application\\chrome.exe'),
];
const MAC_CANDIDATES = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
const LINUX_CANDIDATES = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium'];

export class ChromeNotFoundError extends Error {}

export function detectChrome(): string {
  const explicit = config.browser.chromeExecutablePath.trim();
  if (explicit) {
    if (!fs.existsSync(explicit)) {
      throw new ChromeNotFoundError(`CHROME_EXECUTABLE_PATH points at "${explicit}", which does not exist.`);
    }
    return explicit;
  }
  const candidates =
    process.platform === 'win32' ? WINDOWS_CANDIDATES
      : process.platform === 'darwin' ? MAC_CANDIDATES
        : LINUX_CANDIDATES;
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  throw new ChromeNotFoundError(
    'Could not find Google Chrome. Install it, or set CHROME_EXECUTABLE_PATH in .env ' +
      '(usually C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe).'
  );
}

/**
 * Chrome on Windows prints nothing for --version. Its installer keeps a folder
 * named after the version beside chrome.exe, which is instant to read.
 */
export function chromeVersion(executablePath: string): string {
  try {
    if (process.platform === 'win32') {
      const versions = fs
        .readdirSync(path.dirname(executablePath))
        .filter((n) => /^\d+\.\d+\.\d+\.\d+$/.test(n))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      return versions[0] ?? 'unknown';
    }
    return execFileSync(executablePath, ['--version'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

export const profileDir = (): string => path.join(config.browser.profileDir, 'chrome');

let browser: Browser | null = null;

/**
 * True when we attached to a Chrome someone else started (e.g. the window you
 * signed in with). That one is only ever disconnected from, never closed.
 */
let attached = false;

function cdpEndpoint(): string {
  return `http://127.0.0.1:${config.browser.debugPort}`;
}

/** Is a Chrome already listening on our debug port? */
async function isRunning(): Promise<boolean> {
  try {
    const res = await fetch(`${cdpEndpoint()}/json/version`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function getBrowser(): Promise<Browser> {
  if (browser?.connected) return browser;

  // A Chrome still holding our dedicated profile from a crashed run: attach to
  // it rather than fail on the profile lock. Only the port we own is checked,
  // and our profile is the only one ever launched on it.
  if (await isRunning()) {
    browser = await puppeteer.connect({ browserURL: cdpEndpoint(), defaultViewport: null, protocolTimeout: 120_000 });
    attached = true;
    log.info(`Attached to the runner's Chrome already open on port ${config.browser.debugPort}.`);
    return browser;
  }
  attached = false;

  const dir = profileDir();
  fs.mkdirSync(dir, { recursive: true });
  const args = [
    `--remote-debugging-port=${config.browser.debugPort}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    // LinkedIn's cache would otherwise grow without bound.
    '--disk-cache-size=52428800',
    '--window-size=1440,900',
  ];

  if (process.platform === 'win32' && !config.browser.headless) {
    // On Windows, Chrome is started through the shell (`start`) as a window of
    // its own, then attached to — never as a child of this process. A child
    // inherits node's window state: started from a hidden or background
    // process it came up invisible, and it lived and died with node's console.
    // Built by hand: `start` needs an empty "" title first, which Node's
    // automatic argument quoting would mangle.
    const q = (s: string) => `"${s}"`;
    const line = ['/c', 'start', '""', q(detectChrome()), q(`--user-data-dir=${dir}`), ...args.map(q), 'about:blank'].join(' ');
    spawn('cmd.exe', [line], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true }).unref();
    for (let waited = 0; !(await isRunning()); waited += 500) {
      if (waited > 30_000) throw new Error('Chrome did not open its debug port within 30s.');
      await new Promise((r) => setTimeout(r, 500));
    }
    browser = await puppeteer.connect({ browserURL: cdpEndpoint(), defaultViewport: null, protocolTimeout: 120_000 });
    attached = false; // we started it, so we close it at the end of the tick
    return browser;
  }

  browser = await puppeteer.launch({
    executablePath: detectChrome(),
    userDataDir: dir,
    headless: config.browser.headless,
    defaultViewport: { width: 1440, height: 900 },
    protocolTimeout: 120_000,
    args,
  });
  return browser;
}

export async function getPage(): Promise<Page> {
  const b = await getBrowser();
  const page = (await b.pages()).find((p) => !p.url().startsWith('devtools://')) ?? (await b.newPage());
  // A tab that is not in front — or a window behind others — is throttled by
  // Chrome and LinkedIn's feed never hydrates: the posts page read as empty on
  // 2026-09-30 while VS Code covered the window.
  await page.bringToFront().catch(() => undefined);
  page.setDefaultTimeout(20_000);
  page.setDefaultNavigationTimeout(45_000);
  return page;
}

export async function closeBrowser(): Promise<void> {
  if (!browser) return;
  if (attached) await browser.disconnect().catch(() => undefined);
  else await browser.close().catch(() => undefined);
  browser = null;
  attached = false;
}
