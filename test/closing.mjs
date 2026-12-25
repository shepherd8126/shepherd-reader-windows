/* Closed while a book is still opening, the app keeps the reader's place:  node test/closing.mjs   (see page.mjs for what it needs)
 *
 * The page saves the place as it is left. Until 25 December 2026 it did so from the moment a book began to open, before it had
 * gone to the kept place: a large book closed too soon, or one that did not open, was put back at its first page, or at the page
 * the book before it was on. A book chosen while another was still opening lost its place too: the first came late, and went on as
 * if it were the second. The books here are pictures in a zip, as comics are. */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { API, check, docs, done, open, sleep } from './page.mjs';

/** A zip whose files are stored as they are. */
function zip(files) {
  const out = [], list = [];
  let at = 0;
  for (const [name, b] of files) {
    const n = Buffer.from(name), h = Buffer.alloc(30), c = Buffer.alloc(46);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt32LE(crc32(b), 14); h.writeUInt32LE(b.length, 18); h.writeUInt32LE(b.length, 22); h.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt32LE(crc32(b), 16); c.writeUInt32LE(b.length, 20); c.writeUInt32LE(b.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42);
    out.push(h, n, b); list.push(c, n); at += 30 + n.length + b.length;
  }
  const dir = Buffer.concat(list), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...out, dir, end]);
}
const dot = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFUlEQVR42mNk+M9QzwAEjDAGNzYAAFMvAQFh1TqEAAAAAElFTkSuQmCC', 'base64');
const book = join(docs, 'Nine Pages.cbz'), other = join(docs, 'Another Nine.cbz'), four = join(docs, 'Four Pages.cbz');
for (const f of [book, other, four]) writeFileSync(f, zip(Array.from({ length: f === four ? 4 : 9 }, (_, i) => [`p${i + 1}.png`, dot])));

const own = { 'Sec-Fetch-Site': 'same-origin', Origin: API, 'Content-Type': 'application/json' };
const ask = (method, target, body) => fetch(API + target, { method, headers: own, body: body && JSON.stringify(body) });
const books = async () => { const l = await (await ask('GET', '/api/library')).json(); return l.books ?? l; };
await ask('POST', '/api/scan', {});
let ids = [];
for (let i = 0; i < 150 && ids.filter(Boolean).length < 3; i++) { await sleep(200); const l = await books(); ids = [book, other, four].map((p) => l.find((b) => b.path === p)?.id); }
if (ids.filter(Boolean).length < 3) throw new Error('the books did not come into the library');
const place = async (n) => { const b = (await books()).find((x) => x.id === ids[n]); return `page ${b.currentPage + 1}, ${Math.round((b.progress ?? 0) * 100)}%`; };
const put = async (n, page) => { const r = await ask('POST', '/api/book?id=' + encodeURIComponent(ids[n]), { currentPage: page, scrollX: 0, scrollY: 0, progress: page / 8 }); if (r.status !== 204) throw new Error('no place put: ' + r.status); };
/** In the page, before its own scripts: once told to, what it asks about a book's pages never comes, or comes back as a fault. */
const hold = () => {
  const real = window.fetch;
  window.fetch = (u, ...r) => {
    const to = String(u?.url ?? u);
    if (window.__slow && to.includes('/api/comic?id=' + window.__slow)) { window.__slowAsked = true; return new Promise((go) => { window.__go = go; }).then((how) => { if (how === 'fail') throw new Error('gone'); return real(u, ...r); }); }
    if (!window.__hold || !to.includes(window.__hold.id) || /\/api\/(book|annot)/.test(to)) return real(u, ...r);
    window.__held = to;
    return window.__hold.fail ? Promise.reject(new Error('gone')) : new Promise(() => {});
  };
};
const start = async () => {
  const page = await open('/', hold);
  await page.until(() => typeof window.__externalOpen === 'function' && document.querySelectorAll('#grid > *').length > 0);
  await sleep(400);
  return page;
};
const show = (page, f) => page.run((p) => { window.__externalOpen(p); }, f);
const ready = (page) => page.until(() => document.body.dataset.view === 'reader' && document.querySelector('#loading').hidden && document.querySelectorAll('#pages .pg').length > 0);

console.log('closed while a book is opening');
{
  await put(0, 5);
  const page = await start();
  await page.run((id) => { window.__hold = { id }; }, ids[0]);
  await show(page, book);
  const held = await page.until(() => window.__held, 15000);
  await page.leave();
  await sleep(900);
  const at = await place(0);
  check(!!held && at === 'page 6, 63%', 'the app closed: the place is kept', held ? at : 'the opening was not held');
  await page.close();
}
{
  await put(0, 5);
  await put(1, 2);
  const page = await start();
  await show(page, other);
  const up = await ready(page);
  await sleep(1000);
  await page.run((id) => { window.__hold = { id }; }, ids[0]);
  await show(page, book);
  const held = await page.until(() => window.__held, 15000);
  await page.leave();
  await sleep(900);
  const at = await place(0);
  check(!!up && !!held && at === 'page 6, 63%', "after another book: it does not take that one's page", held ? at : 'the opening was not held');
  check((await place(1)).startsWith('page 3,'), 'and that one keeps its own', await place(1));
  await page.close();
}
{
  await put(0, 5);
  const page = await start();
  await page.run((id) => { window.__hold = { id, fail: true }; }, ids[0]);
  await show(page, book);
  const said = await page.until(() => !document.querySelector('#reader-error').hidden && document.querySelector('#reader-error').textContent, 15000);
  await page.leave();
  await sleep(900);
  const at = await place(0);
  check(!!said && at === 'page 6, 63%', 'a book that did not open keeps its place', said ? at : 'it opened');
  await page.close();
}

console.log('\nchosen while another is still opening');
for (const how of ['late', 'fail']) {
  await put(0, 5);
  await put(2, 2);
  const page = await start();
  await page.run((id) => { window.__slow = id; }, ids[2]);
  await show(page, four);
  const slow = await page.until(() => window.__slowAsked, 15000);
  await page.run((id) => { window.__hold = { id }; }, ids[0]);
  await show(page, book);
  const held = await page.until(() => window.__held, 15000);
  await page.run((h) => { window.__go(h); }, how);
  await sleep(1200);
  const seen = await page.run(() => [document.querySelector('#tb-title').textContent, document.querySelectorAll('#pages .pg').length, document.querySelector('#loading').hidden, document.querySelector('#reader-error').hidden].join(', '));
  const what = how === 'late' ? 'the first comes late' : 'the first fails late';
  check(!!slow && !!held && seen === 'Nine Pages, 0, false, true', what + ': the second is still the one opening', seen);
  await page.leave();
  await sleep(900);
  check((await place(0)) === 'page 6, 63%' && (await place(2)).startsWith('page 3,'), '  and both keep their places', (await place(0)) + '; ' + (await place(2)));
  await page.close();
}
{
  await put(0, 5);
  const page = await start();
  await page.run((id) => { window.__slow = id; }, ids[2]);
  await show(page, four);
  const slow = await page.until(() => window.__slowAsked, 15000);
  await show(page, book);
  const up = await page.until(() => document.querySelector('#loading').hidden && document.querySelectorAll('#pages .pg').length === 9);
  await sleep(900);
  await page.run(() => { window.__go(); });
  await sleep(1200);
  const seen = await page.run(() => [document.querySelector('#tb-title').textContent, document.querySelectorAll('#pages .pg').length].join(', '));
  check(!!slow && !!up && seen === 'Nine Pages, 9', 'the second is open when the first comes: its pages stay', seen);
  await page.leave();
  await sleep(900);
  check((await place(0)).startsWith('page 6,') && (await place(2)).startsWith('page 3,'), '  and both keep their places', (await place(0)) + '; ' + (await place(2)));
  await page.close();
}

console.log('\nclosed while it is read');
{
  await put(0, 5);
  const page = await start();
  await show(page, book);
  const up = await ready(page);
  await sleep(1200);
  check(!!up && (await place(0)).startsWith('page 6,'), 'it opens at the kept place', await place(0));
  await page.key('Home');
  await page.leave();
  await sleep(900);
  check((await place(0)).startsWith('page 1,'), 'the last move is saved, however soon it is closed', await place(0));
}
await done();
