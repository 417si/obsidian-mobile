// Runs the plugin's sync against an in-memory fake GitHub and fake vaults.
const Module = require('module');
const crypto = require('crypto');
const assert = require('assert');
const origLoad = Module._load;
Module._load = function (req, ...rest) { if (req === 'obsidian') return { Plugin: class {}, PluginSettingTab: class {} }; return origLoad.call(this, req, ...rest); };
globalThis.crypto = globalThis.crypto || crypto.webcrypto;
const { syncWithRetry } = require('../plugin/main.js')._test;

const enc = s => new TextEncoder().encode(s).buffer;
const dec = b => new TextDecoder().decode(b);
const gsha = buf => { const b = Buffer.from(buf); return crypto.createHash('sha1').update(Buffer.concat([Buffer.from('blob ' + b.length + '\0'), b])).digest('hex'); };

function fakeGitHub() {
  const blobs = {}, trees = {}, commits = {};
  let ref = null, n = 0;
  const id = p => p + (++n).toString(16).padStart(40 - p.length, '0');
  const putBlob = buf => { const s = gsha(buf); blobs[s] = Buffer.from(buf).toString('base64'); return s; };
  const gh = {
    blobs, files() { if (!ref) return {}; return trees[commits[ref].tree]; },
    read(p) { return dec(Buffer.from(blobs[gh.files()[p]], 'base64')); },
    // the phone writes directly to the repo
    phoneWrite(p, text) { const f = { ...gh.files() }; if (text == null) delete f[p]; else f[p] = putBlob(enc(text)); const t = id('t'); trees[t] = f; const c = id('c'); commits[c] = { tree: t, parent: ref }; ref = c; },
    calls: 0,
    async http(req) {
      gh.calls++;
      const path = req.url.replace(/^https:\/\/api.github.com\/repos\/o\/r/, '');
      const body = req.body ? JSON.parse(req.body) : null;
      const ok = j => ({ status: 200, json: j });
      if (req.method === 'GET' && path === '') return ok({});
      if (req.method === 'GET' && path.startsWith('/git/ref/heads/')) return ref ? ok({ object: { sha: ref } }) : { status: 409, json: { message: 'Git Repository is empty.' } };
      if (req.method === 'PUT' && path.startsWith('/contents/')) { gh.phoneWrite(decodeURIComponent(path.slice(10)), Buffer.from(body.content, 'base64').toString()); return { status: 201, json: {} }; }
      if (req.method === 'GET' && path.startsWith('/git/commits/')) return ok({ tree: { sha: commits[path.slice(13)].tree } });
      if (req.method === 'GET' && path.startsWith('/git/trees/')) { const t = trees[path.slice(11).split('?')[0]]; return ok({ truncated: false, tree: Object.entries(t).map(([p, s]) => ({ path: p, sha: s, type: 'blob' })) }); }
      if (req.method === 'GET' && path.startsWith('/git/blobs/')) return blobs[path.slice(11)] ? ok({ content: blobs[path.slice(11)] }) : { status: 404, json: { message: 'Not Found' } };
      if (req.method === 'POST' && path === '/git/blobs') return { status: 201, json: { sha: putBlob(Buffer.from(body.content, 'base64')) } };
      if (req.method === 'POST' && path === '/git/trees') { const f = { ...trees[body.base_tree] }; for (const e of body.tree) { if (e.sha === null) delete f[e.path]; else f[e.path] = e.sha; } const t = id('t'); trees[t] = f; return { status: 201, json: { sha: t } }; }
      if (req.method === 'POST' && path === '/git/commits') { const c = id('c'); commits[c] = { tree: body.tree, parent: body.parents[0] }; return { status: 201, json: { sha: c } }; }
      if (req.method === 'PATCH' && path.startsWith('/git/refs/heads/')) { if (gh.raceOnce) { gh.raceOnce(); gh.raceOnce = null; } const c = commits[body.sha]; if (c.parent !== ref) return { status: 422, json: { message: 'Update is not a fast forward' } }; ref = body.sha; return ok({}); }
      throw new Error('unhandled ' + req.method + ' ' + path);
    }
  };
  return gh;
}

function fakeVault(init) {
  const files = {}; let t = 1;
  for (const [p, s] of Object.entries(init || {})) files[p] = { buf: enc(s), mtime: t++ };
  return {
    files,
    text: p => files[p] && dec(files[p].buf),
    set(p, s) { if (s == null) delete files[p]; else files[p] = { buf: enc(s), mtime: Date.now() + (t++) }; },
    fs: {
      list: async () => Object.entries(files).map(([path, f]) => ({ path, mtime: f.mtime, size: f.buf.byteLength })),
      read: async p => files[p].buf
      // no write or remove: the plugin must never touch the vault
    }
  };
}

const o = { repo: 'o/r', branch: 'main', token: 'x', exclude: '.obsidian/\n.DS_Store', maxMB: 25 };

(async () => {
  const gh = fakeGitHub();
  const v = fakeVault({ 'a.md': 'A', '課題/b.md': 'B', '.obsidian/app.json': '{}', 'x/.DS_Store': 'junk' });
  const st = {};
  const snapshot = () => JSON.stringify(Object.entries(v.files).map(([p, f]) => [p, dec(f.buf), f.mtime]));
  // 1. first run uploads everything except excluded files
  let r = await syncWithRetry(o, v.fs, gh.http, st);
  assert.deepStrictEqual(Object.keys(gh.files()).sort(), ['.vault-sync', 'a.md', '課題/b.md']);
  assert.strictEqual(r.pushed, 2);
  // 2. nothing changed: no commit
  r = await syncWithRetry(o, v.fs, gh.http, st);
  assert.strictEqual(r.pushed + r.deletedRemote, 0);
  // 3. Mac edits and new notes go up
  v.set('a.md', 'A2'); v.set('new.md', 'N');
  await syncWithRetry(o, v.fs, gh.http, st);
  assert.strictEqual(gh.read('a.md'), 'A2'); assert.strictEqual(gh.read('new.md'), 'N');
  // 4. a Mac deletion is mirrored
  v.set('new.md', null);
  r = await syncWithRetry(o, v.fs, gh.http, st);
  assert.ok(!('new.md' in gh.files())); assert.strictEqual(r.deletedRemote, 1);
  // 5. THE REPORTED BUG: anything else changing GitHub never reaches the vault; the Mac's text wins
  const before = snapshot();
  gh.phoneWrite('a.md', 'OLD TEXT FROM ELSEWHERE'); gh.phoneWrite('stray.md', 'X'); gh.phoneWrite('課題/b.md', null);
  await syncWithRetry(o, v.fs, gh.http, st);
  assert.strictEqual(snapshot(), before, 'vault untouched');
  assert.strictEqual(gh.read('a.md'), 'A2'); assert.strictEqual(gh.read('課題/b.md'), 'B'); assert.ok(!('stray.md' in gh.files()));
  // 6. typing during a sync: the newest text on disk is what ends up on GitHub
  v.set('a.md', 'typing 1');
  const realRead = v.fs.read; let reads = 0;
  v.fs.read = async p => { if (p === 'a.md' && ++reads === 1) v.set(p, 'typing 1 and more'); return realRead(p); };
  await syncWithRetry(o, v.fs, gh.http, st);
  v.fs.read = realRead;
  await syncWithRetry(o, v.fs, gh.http, st);
  assert.strictEqual(gh.read('a.md'), 'typing 1 and more');
  // 7. GitHub moves while the Mac commits -> retry, Mac still wins
  v.set('c.md', 'C'); gh.raceOnce = () => gh.phoneWrite('a.md', 'race');
  await syncWithRetry(o, v.fs, gh.http, st);
  assert.strictEqual(gh.read('c.md'), 'C'); assert.strictEqual(gh.read('a.md'), 'typing 1 and more');
  // 8. safety: an empty (not yet loaded) vault does not wipe the backup
  const empty = fakeVault({});
  r = await syncWithRetry(o, empty.fs, gh.http, {});
  assert.ok('a.md' in gh.files() && 'c.md' in gh.files()); assert.ok(r.skippedDeletes > 0);
  // 9. binary files go up unchanged
  const bin = new Uint8Array([0, 255, 1, 2, 128]).buffer; v.files['img.png'] = { buf: bin, mtime: 99999999999 };
  await syncWithRetry(o, v.fs, gh.http, st);
  assert.deepStrictEqual(Buffer.from(gh.blobs[gh.files()['img.png']], 'base64'), Buffer.from(bin));
  console.log('all sync tests passed');
})().catch(e => { console.error(e); process.exit(1); });
