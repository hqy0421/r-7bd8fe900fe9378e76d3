
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createFolioServer, listenLocal } from '../origin/http.mjs';
import { browserExecutable } from './browser-env.mjs';

const built = (relative) => fileURLToPath(new URL('../dist/' + relative, import.meta.url));
let browser;
let server;
let site;

before(async () => {
  server = await createFolioServer({ siteRoot: built('site/'), dataRoot: built('data/') });
  site = await listenLocal(server);
  browser = await chromium.launch({ executablePath: browserExecutable(), headless: true });
  console.log('Chromium ' + browser.version());
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  if (server) await new Promise((resolve) => server.close(resolve));
});

async function workbench(scenario, hash = '') {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(site + '/' + hash);
    await page.locator('.sheet[data-state="ready"]').first().waitFor();
    await scenario(page);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

test('real Chromium requests the indexed range, draws a sheet and reopens its downloaded handoff', async () => {
  await workbench(async (page) => {
    await page.locator('.sheet[data-sheet="N-02"][data-state="ready"] figure canvas').waitFor();
    const body = await page.locator('.sheet[data-sheet="N-02"] .sheet-details').textContent();
    assert.match(body, /潮尺横断两岸同时复测/);

    const trace = await page.locator('#trace-rows tr[data-source="卷 HTTP"]').allTextContents();
    assert.equal(trace.length, 3);
    assert.ok(trace.every((row) => row.includes('206')));
    assert.match(await page.locator('#available').textContent(), /N01–N03/);

    const download = page.waitForEvent('download');
    await page.locator('#handoff-window').click();
    const file = await download;
    const path = await file.path();
    const packet = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(packet.count.included, 3);
    await page.locator('#check-file').setInputFiles({ name: file.suggestedFilename(), mimeType: 'application/json', buffer: await readFile(path) });
    await page.locator('#handoff-check [data-check="checked"]').first().waitFor();
    assert.equal(await page.locator('#handoff-check [data-check="checked"]').count(), 3);
  });
});

test('real Chromium opens a native local volume and renders a changed edition’s alias choices', async () => {
  await workbench(async (page) => {
    const file = page.waitForEvent('download');
    await page.locator('#download-volume').click();
    const artifact = await file;
    await page.locator('#volume-file').setInputFiles({
      name: artifact.suggestedFilename(), mimeType: 'application/octet-stream', buffer: await readFile(await artifact.path()),
    });
    await page.locator('#trace-rows tr[data-source="本地文件"]').waitFor();
    assert.match(await page.locator('#edition-summary').textContent(), /range-folio-spring.rfv/);

    await page.locator('#edition').selectOption('autumn');
    await page.getByText(/北湾测绘卷 · 秋测复核版/).first().waitFor();
    await page.locator('#label-input').fill('N02');
    await page.locator('#label-form button').click();
    await page.locator('#label-matches button').first().waitFor();
    assert.equal(await page.locator('#label-matches button').count(), 2);
  });
});

test('real Chromium observes a short response and the user recovers through the existing retry', async () => {
  await workbench(async (page) => {
    await page.locator('#line').selectOption('short');
    const failure = page.locator('.sheet[data-sheet="N-02"][data-state="error"]');
    await failure.waitFor();
    assert.match(await failure.textContent(), /交付连接提前关闭/);
    await failure.getByRole('button', { name: '重读该页' }).click();
    await page.locator('.sheet[data-sheet="N-02"][data-state="ready"]').waitFor();
    assert.match(await page.locator('#available').textContent(), /N01–N03/);
  });
});

async function jumpTo(page, ordinal) {
  await page.locator('#ordinal').fill(String(ordinal));
  await page.locator('#jump-form button').click();
}

test('text-only mode delivers header and note bytes only, and page 17 reads without a raster', async () => {
  await workbench(async (page) => {
    await page.locator('#mode').selectOption('text');
    await jumpTo(page, 17);
    await page.locator('.sheet[data-sheet="S-01"][data-state="ready"]').waitFor();

    const details = page.locator('.sheet[data-sheet="S-01"] .sheet-details');
    await details.waitFor();
    const text = await details.textContent();
    assert.match(text, /进港导线/);
    assert.equal(await page.locator('.sheet[data-sheet="S-01"] canvas').count(), 0);

    const rows = await page.locator('#trace-rows tr[data-source="卷 HTTP"]').evaluateAll((nodes) => nodes.map((node) => ({
      item: node.firstElementChild.textContent,
      title: node.getAttribute('title'),
      cells: [...node.children].map((cell) => cell.textContent),
    })));
    const forPage = rows.filter((row) => row.item.startsWith('S-01'));
    assert.deepEqual(forPage.map((row) => row.item), ['S-01 · 正文']);
    for (const row of forPage) {
      assert.ok(row.title.includes('bytes ') && row.title.includes('/5560308'), row.title);
    }
    const arrived = forPage.reduce((sum, row) => {
      const match = /^bytes (\d+)-(\d+)\//u.exec(row.title ?? '');
      assert.ok(match, row.title);
      return sum + (Number(match[2]) - Number(match[1]) + 1);
    }, 0);
    assert.equal(arrived, 1256);
    assert.ok(rows.every((row) => !row.item.startsWith('S-04')));
  });
});

test('a figure is fetched only for the opened sheet and keeps the reader in place', async () => {
  await workbench(async (page) => {
    await page.locator('#line').selectOption('slow');
    await page.locator('#mode').selectOption('text');
    await page.locator('#window-length').selectOption('3');
    await jumpTo(page, 15);
    await page.locator('.sheet[data-sheet="S-01"][data-state="ready"]').waitFor();

    await page.evaluate(() => {
      const viewport = document.getElementById('viewport');
      const sheet = document.querySelector('.sheet[data-sheet="S-01"]');
      viewport.scrollTop = sheet.offsetTop - 120;
    });
    const place = () => page.evaluate(() => {
      const viewport = document.getElementById('viewport').getBoundingClientRect();
      const sheet = document.querySelector('.sheet[data-sheet="S-01"]').getBoundingClientRect();
      return sheet.top - viewport.top;
    });
    const before = await place();
    const beforeRows = await page.locator('#trace-rows tr').count();

    const sheet = page.locator('.sheet[data-sheet="S-01"]');
    await sheet.locator('[data-action="picture"]').click();
    await sheet.locator('canvas').waitFor();
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    const after = await place();
    assert.ok(Math.abs(after - before) < 1, 'reader drifted ' + (after - before) + 'px');
    assert.equal(await page.locator('.sheet[data-sheet="S-01"] canvas').count(), 1);
    assert.equal(await page.locator('.sheet[data-sheet="S-02"] canvas').count(), 0);
    assert.equal(await page.locator('.sheet[data-sheet="S-03"] canvas').count(), 0);

    const figureRows = await page.locator('#trace-rows tr').evaluateAll((nodes) => nodes
      .slice(0)
      .filter((node) => node.textContent.includes('图件'))
      .map((node) => node.textContent));
    assert.equal(figureRows.length, 1);
    assert.match(figureRows[0], /S-01 · 图件/);
    assert.match(figureRows[0], /阅图／卷 HTTP/);
    assert.equal(await page.locator('#trace-rows tr').count(), beforeRows + 1);
    assert.match(await sheet.locator('.sheet-actions').textContent(), /下载图件/);
  });
});

test('a figure that arrives after a fast jump stays with its own sheet', async () => {
  await workbench(async (page) => {
    await page.locator('#line').selectOption('slow');
    await page.locator('#mode').selectOption('text');
    await page.locator('#window-length').selectOption('3');
    await jumpTo(page, 15);
    const source = page.locator('.sheet[data-sheet="S-01"]');
    await source.waitFor();
    await page.locator('.sheet[data-sheet="S-01"][data-state="ready"]').waitFor();

    await source.locator('[data-action="picture"]').click();
    await page.waitForFunction(() => [...document.querySelectorAll('#trace-rows tr')]
      .some((row) => row.textContent.includes('S-01 · 图件')));

    await jumpTo(page, 20);
    await page.locator('.sheet[data-sheet="S-04"][data-state="ready"]').waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll('#trace-rows tr')]
      .some((row) => row.textContent.includes('S-01 · 图件') && row.textContent.includes('读完')));

    assert.equal(await page.locator('.sheet canvas').count(), 0);
    const later = await page.locator('.sheet[data-sheet="S-04"] .sheet-details').textContent();
    assert.match(later, /近岸浅槽/);

    await jumpTo(page, 15);
    await page.locator('.sheet[data-sheet="S-01"][data-state="ready"]').waitFor();
    assert.equal(await page.locator('.sheet[data-sheet="S-01"] canvas').count(), 1);
    assert.equal(await page.locator('.sheet[data-sheet="S-02"] canvas').count(), 0);
    assert.match(await page.locator('.sheet[data-sheet="S-01"] .sheet-actions').textContent(), /下载图件/);
  });
});
