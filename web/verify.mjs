import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const base = new URL(process.env.BASE_URL || 'http://127.0.0.1:18743/');
assert(['localhost', '127.0.0.1', '[::1]'].includes(base.hostname),
  'Run against the local demo only. The test creates a document.');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const name = `Field test ${Date.now()}`;
const edits = ['Alice recorded a trail marker.', 'Sam mapped the ridge.'];
const editor = page => page.locator('#editor .tiptap');
const saved = page => page.locator('#sync[data-state="saved"]').waitFor();

async function open(context, url) {
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on('pageerror', err => console.error(err));
  await page.goto(url);
  await editor(page).waitFor();
  await saved(page);
  return page;
}

async function switchTo(page, account) {
  await page.click('#account');
  await Promise.all([page.waitForEvent('load'),page.click('#accountMenu [value="'+account+'"]')]);
  await editor(page).waitFor();
  await saved(page);
  assert.equal(await page.locator('#account').getAttribute('value'), account);
  assert.equal(await page.inputValue('#title'), name);
}

async function append(page, text) {
  await editor(page).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.insertText(text);
  await editor(page).filter({ hasText: text }).waitFor();
}

async function merged(page) {
  for (const edit of edits) await editor(page).filter({ hasText: edit }).waitFor();
  await saved(page);
  const content = await editor(page).innerText();
  for (const edit of edits) assert.equal(content.split(edit).length, 2, 'Expected one copy of each edit');
  return content;
}

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: 1 });
  const alice = await open(context, base.href);
  await alice.locator('#docs .doc').filter({ hasText: 'Expedition brief' }).first().click();
  await alice.waitForFunction(() => document.querySelector('#title').value === 'Expedition brief');
  await saved(alice);
  await alice.evaluate(() => document.fonts.ready);
  await mkdir('.local', { recursive: true });
  await alice.screenshot({ path: '.local/relay.png', animations: 'disabled' });

  const firstUrl = alice.url();
  await alice.click('#newDoc');
  await alice.waitForURL(url => url.href !== firstUrl && url.hash.length > 1);
  await saved(alice);
  await alice.fill('#title', name);
  await alice.locator('#title').blur();
  await alice.locator('#docs .doc').filter({ hasText: name }).waitFor();
  await saved(alice);
  await alice.fill('#search', name);
  await alice.waitForFunction(() => [...document.querySelectorAll('#docs .doc')]
    .filter(button => button.getClientRects().length).length === 1);
  await alice.fill('#search', '');
  const url = alice.url();
  const sam = await open(context, url);
  await switchTo(sam, 'sam');
  console.log('PASS  create, rename, search and open as editor');

  await alice.click('#presence')
  await alice.click('#demo');
  await alice.locator('#reconnect').filter({ hasText: 'Reconnect' }).waitFor();
  await append(alice, edits[0]);
  const previous = await sam.innerText('#revision');
  await append(sam, edits[1]);
  await sam.waitForFunction(before => document.querySelector('#revision').innerText !== before, previous);
  await saved(sam);
  assert(!(await sam.locator('#editor').innerText()).includes(edits[0]), 'Offline edit leaked before reconnect');
  await alice.click('#reconnect');
  const [left, right] = await Promise.all([merged(alice), merged(sam)]);
  assert.equal(left, right, 'The two clients must agree on order');
  await alice.reload();
  assert.equal(await merged(alice), left);
  console.log('PASS  reconnect, converge without duplicates, reload');

  // Use fresh storage to prove the result came from the server.
  const fresh = await browser.newContext();
  const eve = await open(fresh, url);
  await switchTo(eve, 'eve');
  assert.equal(await merged(eve), left);
  assert.equal(await editor(eve).evaluate(element => element.isContentEditable), false);
  assert.equal(await eve.locator('#title').isEditable(), false);
  console.log('PASS  fresh browser reads durable result, viewer is read-only');
} finally {
  await browser.close();
}
