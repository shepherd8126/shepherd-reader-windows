/* What a book may do inside the app:  node test/documents.mjs   (see page.mjs for what it needs)
 *
 * An EPUB is a small website: its chapters may carry scripts, forms and pictures that run something. The engine answers the
 * app's own page, so nothing of a book's may run in it. What a book here would have done is a mark left on the page.
 * For PDFs: PDF.js 3.11.174, the one in lib/, is in the range of CVE-2024-4367, whose answer in older versions is the setting
 * `isEvalSupported: false`. Each call is read for it, and the page could make no code out of text if one forgot. There is no
 * file here that tries, and none is needed. */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { alone, check, docs, done, headers, open, ROOT, sleep, walls } from './page.mjs';

/** A zip whose files are stored as they are: all an EPUB needs. */
function zip(files) {
  const out = [], list = [];
  let at = 0;
  for (const [name, body] of Object.entries(files)) {
    const n = Buffer.from(name), b = Buffer.from(body), h = Buffer.alloc(30), c = Buffer.alloc(46);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt32LE(crc32(b), 14); h.writeUInt32LE(b.length, 18); h.writeUInt32LE(b.length, 22); h.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt32LE(crc32(b), 16); c.writeUInt32LE(b.length, 20); c.writeUInt32LE(b.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42);
    out.push(h, n, b); list.push(c, n); at += 30 + n.length + b.length;
  }
  const dir = Buffer.concat(list), end = Buffer.alloc(22), k = Object.keys(files).length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(k, 8); end.writeUInt16LE(k, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...out, dir, end]);
}
const chapter = (body, head = '') => `<?xml version="1.0" encoding="utf-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink"><head><title>c</title>${head}</head><body>${body}</body></html>`;
const dot = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFUlEQVR42mNk+M9QzwAEjDAGNzYAAFMvAQFh1TqEAAAAAElFTkSuQmCC', 'base64');
const ran = (what) => `window.__ran=(window.__ran||'')+'${what} '`;
const many = Array.from({ length: 30 }, (_, i) => `<p>Paragraph ${i + 1} of a long chapter, with a few more words so that it is read as one.</p>`).join('');
const chapters = {
  one: chapter(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><image width="8" height="8" xlink:href="../images/dot.png"/></svg><h1 id="modal">The first chapter</h1>
    <p>Plain <em>words</em>, <strong>strong</strong> ones and a <a href="two.xhtml">way to the second</a>, and <a href="https://example.com/">one out</a>.</p>
    <p style="text-align: center">In the middle</p><table><tr><td colspan="2">A table</td></tr></table><blockquote><p>A quotation</p></blockquote>
    <img src="../images/dot.png" alt="a dot"/><ul><li>One</li><li>Two</li></ul>
    <math xmlns="http://www.w3.org/1998/Math/MathML"><mfrac><mi>a</mi><mn>2</mn></mfrac></math>
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10"><title>a drawing</title><rect width="20" height="10" fill="teal"/></svg>${many}`),
  two: chapter(`<h1>The second chapter</h1><p>It would act.</p>
    <img src="none.png" onerror="${ran('picture')}"/><p onclick="${ran('press')}" class="act">Press this line</p>
    <svg xmlns="http://www.w3.org/2000/svg" onload="${ran('drawing')}"><script>${ran('inside')}</script><a xlink:href="one.xhtml"><text y="9">x</text></a></svg>
    <form action="/api/scan" method="post"><button class="send">Go on</button><input name="a"/></form>
    <iframe src="one.xhtml"></iframe><object data="one.xhtml"></object><script>${ran('script')}</script><details open="open" ontoggle="${ran('part')}"><p>Hidden part</p></details>
    <p><a class="js" href="javascript:void(${ran('address')})">An address that runs</a></p>
    <div class="over" style="position:fixed;left:0;top:0;z-index:99999">Laid over the app</div>${many}`,
  `<style>body{letter-spacing:3px}</style><script>document.documentElement.setAttribute('data-ran','yes')</script>`),
};
const book = join(docs, 'A Small Book.epub');
writeFileSync(book, zip({
  mimetype: 'application/epub+zip',
  'META-INF/container.xml': '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
  'OEBPS/content.opf': '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="i"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>A Small Book</dc:title><dc:creator>Nobody</dc:creator><dc:language>en</dc:language><dc:identifier id="i">x</dc:identifier></metadata><manifest><item id="a" href="text/one.xhtml" media-type="application/xhtml+xml"/><item id="b" href="text/two.xhtml" media-type="application/xhtml+xml"/><item id="p" href="images/dot.png" media-type="image/png"/><item id="s" href="own.dat" media-type="application/javascript"/><item id="t" href="own.txt" media-type="text/plain&#13;&#10;X-Added: yes"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>',
  'OEBPS/text/one.xhtml': chapters.one, 'OEBPS/text/two.xhtml': chapters.two, 'OEBPS/images/dot.png': dot, 'OEBPS/own.dat': 'void 0;', 'OEBPS/own.txt': 'words', 'OEBPS/own.js': 'void 0;',
}));
const code = join(docs, 'code.js');
writeFileSync(code, "window.__ran = (window.__ran || '') + 'file ';");

const page = await open('/');
await page.until(() => typeof window.__externalOpen === 'function');
await sleep(500);
await page.run(() => fetch('/api/scan', { method: 'POST' }).then((r) => r.text()));
const id = await page.until(async (p) => {
  const l = await (await fetch('/api/library')).json();
  return (l.books ?? l).find?.((b) => b.path === p)?.id;
}, 30000, book);
const show = async (p) => { await page.run((f) => window.__externalOpen(f), p); };

console.log('a book that is only read');
await show(book);
check(!!(await page.until(() => /The first chapter/.test(document.querySelector('.epub-doc')?.textContent ?? ''))), 'it opens', id ? '' : 'not in the library');
await sleep(700);
const first = await page.run(() => {
  const c = document.querySelector('.epub-doc'), n = (q) => c.querySelectorAll(q).length;
  return {
    parts: [n('h1'), n('em'), n('strong'), n('td[colspan="2"]'), n('blockquote p'), n('li'), n('mfrac')].join(' '),
    pictures: [...c.querySelectorAll('img')].map((i) => i.naturalWidth).join(' '),
    middle: getComputedStyle([...c.querySelectorAll('p')].find((p) => p.textContent === 'In the middle')).textAlign,
    out: [...c.querySelectorAll('a')].find((a) => a.textContent === 'one out')?.target, own: document.getElementById('modal')?.closest('.epub-doc') ? 'the book' : 'the app',
  };
});
check(first.parts === '1 1 1 1 1 2 1', 'its headings, words, table, quotation, list and formula are there', first.parts);
check(/^8 8 [1-9]/.test(first.pictures), 'its picture, its cover drawn the way Calibre draws one, and a drawing', first.pictures || 'none');
check(first.middle === 'center' && first.out === '_blank', 'what stood in the middle still does, and a way out opens outside', JSON.stringify(first));
check(first.own === 'the app', "a name in the book does not take the place of one of the app's", first.own);
await page.press(() => [...document.querySelectorAll('.epub-doc a')].find((a) => a.textContent === 'way to the second'));
check(!!(await page.until(() => [...document.querySelectorAll('.epub-doc')].some((d) => /The second chapter/.test(d.textContent)))), 'a link in it goes to the other chapter');
await sleep(1200);

console.log('\na chapter that would act');
const second = (f, ...a) => page.run(`(...a) => (${f})([...document.querySelectorAll('.epub-doc')].find((d) => /The second chapter/.test(d.textContent)), ...a)`, ...a);
check((await page.run(() => window.__ran ?? '')) === '', 'nothing in it runs as it opens', await page.run(() => window.__ran ?? ''));
for (const words of ['Press this line', 'An address that runs', 'Go on']) {
  const which = (w) => [...document.querySelectorAll('.epub-doc p, .epub-doc a, .epub-doc button')].filter((e) => e.textContent.trim() === w).at(-1);
  await page.press(which, words);
  await page.run(`(w) => { const e = (${which})(w); if (e) e.click(); }`, words).catch(() => {}); // and without a mouse, which a scroll cannot lead past it
}
await sleep(400);
const still = await page.run(() => ({ there: typeof window.__externalOpen === 'function', ran: window.__ran ?? '' }));
check(still.there && still.ran === '', 'nor when it is pressed', still.there ? still.ran : 'its form took the app away');
if (!still.there) {
  await page.run(() => { location.href = '/'; });
  await page.until(() => typeof window.__externalOpen === 'function');
  await sleep(800);
  await show(book);
  await page.until(() => /The first chapter/.test(document.querySelector('.epub-doc')?.textContent ?? ''));
  await page.press(() => [...document.querySelectorAll('.epub-doc a')].find((a) => a.textContent === 'way to the second'));
  await sleep(1500);
}
const left = await second((c) => ({
  acts: c.querySelectorAll('form, button, input, iframe, object, script, style, svg').length,
  handlers: [...c.querySelectorAll('*')].filter((e) => [...e.attributes].some((a) => a.name.startsWith('on') || /^javascript:/i.test(a.value))).length,
  over: [...c.querySelectorAll('*')].filter((e) => getComputedStyle(e).position === 'fixed').length,
  words: ['It would act', 'Press this line', 'Hidden part', 'Laid over the app', 'Paragraph 30'].filter((w) => !c.textContent.includes(w)).join(', '),
}));
check(left.acts === 0 && left.handlers === 0, 'no form, frame, drawing or handler of its own is left', `${left.acts} parts, ${left.handlers} handlers`);
check(left.over === 0, 'it lays nothing over the app', left.over);
check(left.words === '', 'and none of its words are lost', left.words);
const res = '/api/epubres?id=' + encodeURIComponent(id) + '&href=' + encodeURIComponent('OEBPS/text/two.xhtml');
await alone(res, 'the chapter opened by its own address runs nothing');
check(/sandbox/.test((await headers(res)).get('content-security-policy') ?? ''), 'a file of the book is not the app');
const kind = {};
for (const f of ['own.dat', 'own.js', 'own.txt', 'images/dot.png']) kind[f] = await headers('/api/epubres?id=' + encodeURIComponent(id) + '&href=' + encodeURIComponent('OEBPS/' + f));
check(!/script/i.test(kind['own.dat'].get('content-type') + kind['own.js'].get('content-type')), 'nor is one ever handed out as a script, whatever the book calls it', kind['own.dat'].get('content-type') + ', ' + kind['own.js'].get('content-type'));
check(kind['own.txt'].get('x-added') === null, "what the book writes as a file's kind adds nothing to the answer", kind['own.txt'].get('content-type'));
check(kind['images/dot.png'].get('content-type') === 'image/png', 'and a picture is still a picture', kind['images/dot.png'].get('content-type'));

console.log('\nPDFs');
const app = readFileSync(join(ROOT, 'public', 'app.js'), 'utf8');
const calls = app.split('getDocument({').slice(1).map((c) => c.split('})')[0]);
const version = /"(\d+\.\d+\.\d+)"/.exec(readFileSync(join(ROOT, 'lib', 'pdf.min.js'), 'utf8'))?.[1];
check(calls.length > 0 && calls.every((c) => /isEvalSupported:\s*false/.test(c)), `each of the ${calls.length} places that open a PDF tells PDF.js to make no code`, `version ${version}; ${calls.filter((c) => /isEvalSupported:\s*false/.test(c)).length} of ${calls.length}`);
await show(join(docs, 'mine.pdf'));
const ink = await page.until(() => {
  let best = 0;
  for (const c of document.querySelectorAll('canvas')) {
    if (c.width < 200) continue;
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] < 300 && d[i + 3] > 200) n++;
    best = Math.max(best, n);
  }
  return best > 200 ? best : 0;
});
check(ink > 200, 'an ordinary PDF is still drawn', `${ink} dark points`);
check(!!(await page.until(() => /Read by its own app/.test(document.body.textContent))), 'and its words can be selected');

await walls(page, code);
check(page.errors.length === 0, 'the page met no error', page.errors.join(' | '));
await done();
