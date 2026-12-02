/**
 *   npm run login
 *
 * Opens the runner's own Chrome window on the LinkedIn sign-in page. You type
 * your email, password and any 2FA code yourself; the runner never sees or
 * stores them. The sign-in stays in linkedin-runner/browser-profile/, which is
 * git-ignored, so later runs start signed in.
 */
import { getBrowser, getPage, closeBrowser } from './linkedin/chrome';
import { checkSession, waitForLogin } from './linkedin/session';
import { log } from './logger';

async function main(): Promise<void> {
  await getBrowser();
  const page = await getPage();
  try {
    const now = await checkSession(page);
    if (now.state === 'ok') {
      log.ok('Already signed in to LinkedIn. Nothing to do.');
      return;
    }
    log.step('Sign in to LinkedIn in the Chrome window that just opened (you have 10 minutes)…');
    const s = await waitForLogin(page);
    if (s.state === 'ok') log.ok('Signed in. You can close this; job runs will reuse the sign-in.');
    else {
      log.error(`Not signed in: ${'detail' in s ? s.detail : s.state}`);
      process.exitCode = 1;
    }
  } finally {
    await closeBrowser();
  }
}

main().catch((e) => {
  log.error(e.stack ?? e.message);
  process.exit(1);
});
