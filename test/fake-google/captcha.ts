// Waiting for the fake captcha before sending it real input.
import { setTimeout as delay } from 'node:timers/promises';
import type { Frame, Page } from 'puppeteer-core';
import { CAPTCHA_ORIGIN, CAPTCHA_TARGETS } from './router.ts';

const TIMEOUT_MS = 15_000;

/**
 * Resolves with the captcha's frame once real mouse input reaches it. The frame's DOM exists before the browser can
 * hit-test into its process, and a click or key sent in between is lost, which made tests time out now and then.
 */
export async function captchaReady(page: Page): Promise<Frame> {
  const frame = await page.waitForFrame((candidate) => candidate.url().startsWith(CAPTCHA_ORIGIN));
  await frame.waitForSelector('#solve');
  await frame.evaluate(() => addEventListener('mousemove', () => (document.body.dataset.hit = '1'), { once: true }));
  const { x, y } = CAPTCHA_TARGETS.input;
  const deadline = Date.now() + TIMEOUT_MS;
  for (let nudge = 0; !(await frame.evaluate(() => document.body.dataset.hit)); nudge ^= 1) {
    if (Date.now() > deadline) throw new Error('no mouse input reaches the captcha frame');
    await page.mouse.move(x + nudge, y);
    await delay(50);
  }
  return frame;
}

/** After a click on the captcha's input: resolves when keys would go to it. */
export async function captchaInputFocused(frame: Frame): Promise<void> {
  await frame.waitForFunction(() => document.hasFocus() && document.activeElement?.id === 'answer');
}
