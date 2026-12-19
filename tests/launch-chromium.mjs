import { chromium } from 'playwright';

/**
 * Start one headless browser for the UI gates.
 *
 * A clean checkout only installs Playwright's package, not its bundled
 * Chromium, so prefer the bundled build and fall back to the system Microsoft
 * Edge. `CA_BROWSER_CHANNEL` pins an explicit channel (for example `chrome`)
 * for machines that have neither.
 */
export async function launchHeadlessChromium() {
  const channel = process.env.CA_BROWSER_CHANNEL?.trim();
  if (channel) return chromium.launch({ channel, headless: true });
  try {
    return await chromium.launch({ headless: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    console.warn(`[verify:ui] bundled Chromium unavailable (${reason}); falling back to msedge`);
    return chromium.launch({ channel: 'msedge', headless: true });
  }
}
