// TEST ONLY: drives an installed Edge or Chrome over its DevTools protocol, with Node's own WebSocket and no package.
// Each browser has its own temporary profile; it never opens the user's.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

const PLACES = process.platform === 'win32'
  ? [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].flatMap(root => [
    `${root}\\Microsoft\\Edge\\Application\\msedge.exe`, `${root}\\Google\\Chrome\\Application\\chrome.exe`])
  : ['/usr/bin/google-chrome', '/usr/bin/microsoft-edge', '/usr/bin/chromium', '/usr/bin/chromium-browser'];

export const sleep = ms => new Promise(done => { setTimeout(done, ms); });

export async function until(test, what, ms = 60_000) {
  for (const end = Date.now() + ms; ;) {
    const value = await test();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(50);
  }
}

class Page {
  /** Errors and messages of the page, and every address it asked for. */
  problems = [];
  requests = [];
  #socket;
  #waiting = new Map();
  #id = 0;

  async connect(address) {
    this.#socket = new WebSocket(address);
    await new Promise((done, fail) => { this.#socket.onopen = done; this.#socket.onerror = fail; });
    this.#socket.onclose = () => {
      for (const { fail } of this.#waiting.values()) fail(new Error('the tab is closed'));
      this.#waiting.clear();
    };
    this.#socket.onmessage = ({ data }) => {
      const { id, method, params, result, error } = JSON.parse(data);
      if (id) {
        const waiting = this.#waiting.get(id);
        this.#waiting.delete(id);
        if (error) waiting.fail(new Error(error.message));
        else waiting.done(result);
      } else if (method === 'Runtime.exceptionThrown') this.problems.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
      else if (method === 'Runtime.consoleAPICalled') this.problems.push(JSON.stringify(params.args));
      else if (method === 'Log.entryAdded') this.problems.push(`${params.entry.text} ${params.entry.url ?? ''}`);
      else if (method === 'Page.javascriptDialogOpening') this.problems.push('a dialog opened');
      else if (method === 'Network.requestWillBeSent') this.requests.push(params.request.url);
    };
    for (const domain of ['Page', 'Runtime', 'Log', 'Network']) await this.send(`${domain}.enable`);
    // West of UTC, with daylight saving.
    await this.send('Emulation.setTimezoneOverride', { timezoneId: 'America/Chicago' });
    await this.send('Emulation.setLocaleOverride', { locale: 'en-US' });
    await this.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await this.size(1280, 800);
    return this;
  }

  send(method, params = {}) {
    if (this.#socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('the tab is closed'));
    return new Promise((done, fail) => {
      this.#waiting.set(++this.#id, { done, fail });
      this.#socket.send(JSON.stringify({ id: this.#id, method, params }));
    });
  }

  /** The value of `code` (an expression, or a function with its arguments). */
  async js(code, ...args) {
    const expression = typeof code === 'function' ? `(${code})(${args.map(arg => JSON.stringify(arg) ?? 'undefined').join(',')})` : code;
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  until(code, what, ms) { return until(() => this.js(code), what, ms); }
  size(width, height) { return this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 }); }
  type(text) { return this.send('Input.insertText', { text }); }
  async key(key, code, modifiers = 0) {
    const event = { key, code: key, windowsVirtualKeyCode: code, modifiers };
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...event, ...(key === 'Enter' ? { text: '\r' } : {}) });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  }
  enter() { return this.key('Enter', 13); }
  tab() { return this.key('Tab', 9); }
  escape() { return this.key('Escape', 27); }
  wheel(x, y, deltaY) { return this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY }); }
  click(selector) { return this.js(selector => { const node = document.querySelector(selector); node.focus(); node.click(); }, selector); }
  text(selector) { return this.js(selector => document.querySelector(selector)?.innerText ?? '', selector); }
  shows(selector) { return this.js(selector => document.querySelector(selector)?.checkVisibility() === true, selector); }

  async open(url) {
    await this.send('Page.navigate', { url });
    await this.until("document.readyState === 'complete' && location.protocol !== 'about:'", 'the page');
    await sleep(100);
  }
  async picture(path) {
    await sleep(250);
    writeFileSync(path, Buffer.from((await this.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  }
  disconnect() { this.#socket.close(); }

  // ----- Answers that come late -----

  /** Holds the next answer for `path` until `release(name)`. `answer` (and `status`) replaces what the server said. */
  hold(path, name, answer, status = 200) {
    return this.js((path, name, answer, status) => {
      window.held ??= {};
      window.sent ??= [];
      if (!window.realFetch) {
        window.realFetch = window.fetch;
        window.fetch = async (url, options) => {
          window.sent.push([url, options?.body]);
          const key = Object.keys(window.held).find(key => window.held[key].path === url && !window.held[key].taken);
          if (!key) return window.realFetch(url, options);
          const entry = window.held[key];
          entry.taken = true;
          const response = await window.realFetch(url, options);
          const body = entry.answer ?? await response.json();
          entry.here = true;
          await entry.wait;
          return new Response(JSON.stringify(body), { status: entry.answer ? status : response.status });
        };
      }
      const entry = { path, answer };
      entry.wait = new Promise(done => { entry.release = done; });
      window.held[name] = entry;
    }, path, name, answer, status);
  }
  waits(name) { return this.until(`window.held.${name}.here === true`, `the held answer ${name}`); }
  async release(name) {
    await this.js(`window.held.${name}.release()`);
    await sleep(200);
  }
  /** How often the page asked for `path` since the first `hold`, and what it sent last. */
  asked(path) { return this.js(path => window.sent.filter(([url]) => url === path).length, path); }
  async lastSent(path) { return JSON.parse(await this.js(path => window.sent.filter(([url]) => url === path).at(-1)[1], path)); }

  // ----- The app page -----

  async unlock(passphrase) {
    await this.js("document.getElementById('passphrase').focus()");
    await this.type(passphrase);
    await this.enter();
    await this.until("!document.getElementById('shell').hidden", 'unlocked');
  }
  searched() { return this.until("!document.querySelector('#search-results .busy')", 'the search'); }
  async search(words) {
    await this.js("document.getElementById('query').focus(); document.getElementById('query').select()");
    await this.type(words);
    await this.enter();
    await sleep(30);
    await this.searched();
  }
  titles() { return this.js("[...document.querySelectorAll('.list:not([hidden]) .entry-title')].map(node => node.textContent)"); }
  /** Open the first entry whose text has `words`, with the keyboard. */
  async openItem(words) {
    await this.js(words => [...document.querySelectorAll('.list:not([hidden]) .entry')].find(entry => entry.textContent.includes(words))
      .focus({ preventScroll: true }), words);
    await this.enter();
    await this.until("!!document.querySelector('#reader .reader-text, #reader .message')", 'the reader');
  }
  async go(view) {
    await this.click(`[data-go=${view}]`);
    if (view === 'timeline') await this.until("!document.querySelector('#timeline-days .busy')", 'the timeline');
  }
  /** Choose where the file comes from, as the person does it, on the Import screen or in step 6 of the setup. */
  source(id) {
    return this.js(id => {
      const select = document.getElementById('import-source');
      select.value = id;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return select.value;
    }, id);
  }
  async only(source) {
    await this.js(source => [...document.querySelectorAll('#sources button')].find(button => button.textContent === source).click(), source);
    await sleep(30);
    await this.until("!document.querySelector('.list .busy')", 'the filter');
  }
  async days(first, last) {
    await this.js((first, last) => {
      const change = node => node.dispatchEvent(new Event('change'));
      const preset = document.querySelector('.tools select');
      document.getElementById('first-day').value = first;
      document.getElementById('last-day').value = last;
      preset.value = first || last ? 'own' : '';
      change(preset);
    }, first, last);
    await sleep(30);
    await this.searched();
  }
  /** The visible texts whose contrast with what is behind them is under WCAG AA. Off controls do not count (WCAG 1.4.3). */
  lowContrast() {
    return this.js(() => {
      const colors = text => [...text.matchAll(/rgba?\(([^)]+)\)/gu)].map(([, parts]) => { const [r, g, b, a = 1] = parts.split(/[\s,/]+/u).map(Number); return [r, g, b, a]; });
      const over = ([r, g, b, a], below) => [r, g, b].map((part, i) => part * a + below[i] * (1 - a));
      const light = rgb => rgb.map(part => part / 255).map(part => (part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4))
        .reduce((sum, part, i) => sum + part * [0.2126, 0.7152, 0.0722][i], 0);
      const behind = node => { // every color that can be behind it: a gradient has several
        let below = node.parentElement ? behind(node.parentElement) : [[255, 255, 255]];
        const { backgroundColor, backgroundImage } = getComputedStyle(node);
        below = below.map(rgb => over(colors(backgroundColor)[0], rgb));
        const stops = colors(backgroundImage);
        return stops.length ? stops.flatMap(stop => below.map(rgb => over(stop, rgb))) : below;
      };
      const low = [];
      let seen = 0;
      for (const node of document.body.querySelectorAll('*')) {
        if (![...node.childNodes].some(child => child.nodeType === 3 && child.data.trim()) || !node.checkVisibility()
          || node.closest(':disabled, .disabled-option, .sr-only, svg')) continue;
        seen++;
        const style = getComputedStyle(node);
        const needed = parseFloat(style.fontSize) >= 24 ? 3 : 4.5;
        for (const back of behind(node)) {
          const [a, b] = [light(over(colors(style.color)[0], back)), light(back)].sort((x, y) => y - x);
          if ((a + 0.05) / (b + 0.05) < needed) low.push(`${node.tagName}.${node.className} ${((a + 0.05) / (b + 0.05)).toFixed(2)}`);
        }
      }
      return seen ? [...new Set(low)] : ['no text found'];
    });
  }
  sideways() { return this.js('document.documentElement.scrollWidth - document.documentElement.clientWidth'); }
}

export async function openBrowser() {
  const program = process.env.TEST_BROWSER ?? PLACES.find(path => existsSync(path));
  if (!program) throw new Error('No Edge or Chrome found. Name one in TEST_BROWSER.');
  const profile = mkdtempSync(join(tmpdir(), 'backthought-browser-'));
  const child = spawn(program, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--disable-extensions', '--force-prefers-reduced-motion', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  const ended = new Promise(done => { child.on('exit', done); child.on('error', done); });
  const portFile = join(profile, 'DevToolsActivePort');
  const pages = [];
  try {
    const port = await until(() => existsSync(portFile) && readFileSync(portFile, 'utf8').split('\n')[0], 'the browser', 30_000);
    return {
      async page() {
        const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
        const page = await new Page().connect(target.webSocketDebuggerUrl);
        page.close = async () => { await page.send('Page.close').catch(() => {}); page.disconnect(); };
        pages.push(page);
        return page;
      },
      async close() {
        await pages[0]?.send('Browser.close').catch(() => {});
        await Promise.race([ended, sleep(5000)]);
        if (child.exitCode === null) child.kill();
        for (const page of pages) page.disconnect();
        await sleep(300);
        rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
      },
    };
  } catch (error) {
    child.kill();
    throw error;
  }
}
