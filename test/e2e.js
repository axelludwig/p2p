// Test de bout en bout : un expéditeur, deux destinataires en parallèle, une coupure simulée.
// Lancer avec : npm test   (nécessite Chrome ou Edge installé)
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const puppeteer = require('puppeteer-core');

const PORT = 3987;
const URL_ = `http://localhost:${PORT}`;
const BROWSERS = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter((p) => p && fs.existsSync(p));

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const ok = (cond, label) => { console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}`); if (!cond) process.exitCode = 1; };
const visible = (page, sel, timeout = 120000) => page.waitForSelector(sel, { visible: true, timeout });

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-p2p-'));
  const src = path.join(tmp, 'src'), dl = path.join(tmp, 'dl');
  fs.mkdirSync(src); fs.mkdirSync(dl);
  // 70 Mo : traverse plusieurs tranches de 32 Mo ; un petit fichier ; un fichier vide
  const files = { 'gros.bin': crypto.randomBytes(70 * 1024 * 1024 + 4321), 'petit fichier é.bin': crypto.randomBytes(1024 * 1024 + 123), 'vide.txt': Buffer.alloc(0) };
  const want = {};
  for (const [name, buf] of Object.entries(files)) { fs.writeFileSync(path.join(src, name), buf); want[name] = sha(buf); }

  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT }, stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 800));
  const browser = await puppeteer.launch({ executablePath: BROWSERS[0], headless: true });
  const errors = [];
  try {
    // ----- Expéditeur -----
    const hostPage = await browser.newPage();
    hostPage.on('pageerror', (e) => errors.push('host: ' + e.message));
    hostPage.on('console', (m) => { if (m.type() === 'error') errors.push('host console: ' + m.text()); });
    await hostPage.goto(URL_);
    await (await hostPage.$('#file')).uploadFile(...Object.keys(files).map((n) => path.join(src, n)));
    await hostPage.waitForFunction(() => window.lp.host.code);
    const code = await hostPage.evaluate(() => window.lp.host.code);
    ok(/^[a-z]+-[a-z]+-[a-z]+$/.test(code), `code en trois mots : ${code}`);

    // ----- Destinataire A : accès direct au disque (dossier simulé par le stockage privé du navigateur) -----
    const ctxA = await browser.createBrowserContext();
    const a = await ctxA.newPage();
    a.on('pageerror', (e) => errors.push('A: ' + e.message));
    a.on('console', (m) => { if (m.type() === 'error') errors.push('A console: ' + m.text()); });
    await a.evaluateOnNewDocument(() => { window.showDirectoryPicker = () => navigator.storage.getDirectory(); });
    await a.goto(`${URL_}/#${code}`);

    // ----- Destinataire B : pas d'accès disque -> téléchargement via le service worker -----
    const ctxB = await browser.createBrowserContext();
    const b = await ctxB.newPage();
    b.on('pageerror', (e) => errors.push('B: ' + e.message));
    b.on('console', (m) => { if (m.type() === 'error') errors.push('B console: ' + m.text()); });
    await b.evaluateOnNewDocument(() => {
      Object.defineProperty(window, 'showDirectoryPicker', { value: undefined });
      Object.defineProperty(window, 'showSaveFilePicker', { value: undefined });
    });
    const cdp = await browser.target().createCDPSession();
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dl, browserContextId: ctxB.id });
    await b.goto(`${URL_}/#${code.replace(/-/g, ' ').toUpperCase()}`); // code tapé autrement : doit marcher

    await Promise.all([visible(a, '#accept'), visible(b, '#accept')]);
    ok((await a.$$eval('#r-files .line', (l) => l.length)) === 3, 'A voit les 3 fichiers');
    await Promise.all([a.click('#accept'), b.click('#accept')]);

    // Coupure simulée chez A en plein transfert
    await a.waitForFunction(() => window.lp.guest.received > 20 * 1024 * 1024, { timeout: 120000 });
    const before = await a.evaluate(() => { window.lp.guest.pc.close(); return window.lp.guest.received; });
    console.log(`     coupure chez A à ${(before / 1048576).toFixed(1)} Mo`);

    await Promise.all([visible(a, '#done', 60000), visible(b, '#done', 60000)]);
    ok(await a.evaluate(() => window.lp.guest.everOpen && window.lp.guest.received === window.lp.guest.total), 'A a tout reçu après la reprise');

    // A : empreintes des fichiers écrits
    const gotA = await a.evaluate(async () => {
      const dir = await navigator.storage.getDirectory();
      const out = {};
      for await (const [name, h] of dir.entries()) {
        const buf = await (await h.getFile()).arrayBuffer();
        out[name] = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)), (x) => x.toString(16).padStart(2, '0')).join('');
      }
      return out;
    });
    for (const name of Object.keys(files)) ok(gotA[name] === want[name], `A (disque, avec reprise) : ${name}`);

    // B : fichiers téléchargés
    for (let k = 0; k < 100 && (fs.readdirSync(dl).length < 3 || fs.readdirSync(dl).some((f) => f.endsWith('.crdownload'))); k++) await new Promise((r) => setTimeout(r, 200));
    for (const name of Object.keys(files)) {
      const p = path.join(dl, name);
      ok(fs.existsSync(p) && sha(fs.readFileSync(p)) === want[name], `B (service worker) : ${name}`);
    }

    // Expéditeur : deux lignes "Reçu"
    await hostPage.waitForFunction(() => [...document.querySelectorAll('#peers .peer')].filter((r) => /Reçu|Received/.test(r.textContent)).length === 2, { timeout: 10000 }).then(() => ok(true, "l'expéditeur voit 2 destinataires servis"), () => ok(false, "l'expéditeur voit 2 destinataires servis"));

    // Le lien reste valable pour un troisième destinataire, puis meurt à l'arrêt
    const c = await (await browser.createBrowserContext()).newPage();
    await c.goto(`${URL_}/#${code}`);
    await visible(c, '#accept', 20000).then(() => ok(true, 'le lien resservi marche encore'), () => ok(false, 'le lien resservi marche encore'));
    await hostPage.click('#stop');
    await visible(c, '#closed', 10000).then(() => ok(true, "à l'arrêt, le destinataire en attente voit « Fermé »"), () => ok(false, "à l'arrêt, le destinataire en attente voit « Fermé »"));
    const d = await (await browser.createBrowserContext()).newPage();
    await d.goto(`${URL_}/#${code}`);
    await visible(d, '#closed', 10000).then(() => ok(true, 'après arrêt, le lien est mort'), () => ok(false, 'après arrêt, le lien est mort'));

    ok(errors.length === 0, `aucune erreur dans les pages${errors.length ? ' : ' + errors.join(' | ') : ''}`);
  } catch (e) {
    ok(false, 'exception : ' + e.message);
    for (const page of await browser.pages()) {
      const st = await page.evaluate(() => { const g = window.lp && window.lp.guest; return g && g.code ? { i: g.i, off: g.off, winEnd: g.winEnd, received: g.received, total: g.total, retrying: g.retrying, tries: g.tries, dc: g.dc && g.dc.readyState, reqSame: g.reqDc === g.dc, pc: g.pc && g.pc.connectionState, ws: g.ws && g.ws.readyState, status: document.querySelector('#status').textContent, shown: [...document.querySelectorAll('section')].filter((x) => !x.hidden).map((x) => x.id).join() } : null; }).catch(() => null);
      if (st) console.log('     état', JSON.stringify(st));
    }
    console.log('     erreurs', errors);
  } finally {
    await browser.close();
    server.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})();
