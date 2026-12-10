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
      read: async p => files[p].buf,
      write: async (p, buf) => { files[p] = { buf, mtime: Date.now() + (t++) }; },
      remove: async p => { delete files[p]; }
    }
  };
}

const o = { repo: 'o/r', branch: 'main', token: 'x', exclude: '.obsidian/\n.DS_Store', maxMB: 25 };

(async () => {
  const gh = fakeGitHub();
  const v = fakeVault({ 'a.md': 'A', '課題/b.md': 'B', '.obsidian/app.json': '{}', 'x/.DS_Store': 'junk' });
  const st = {};
  // 1. first sync uploads everything (except excluded)
  let r = await syncWithRetry(o, v.fs, gh.http, st);
  assert.deepStrictEqual(Object.keys(gh.files()).sort(), ['.vault-sync', 'a.md', '課題/b.md']);
  assert.strictEqual(r.pushed, 2);
  // 2. nothing changed: no commit
  r = await syncWithRetry(o, v.fs, gh.http, st);
  assert.strictEqual(r.pushed + r.pulled, 0);
  // 3. phone edits b, mac edits a
  gh.phoneWrite('課題/b.md', 'B2'); v.set('a.md', 'A2');
  r = await syncWithRetry(o, v.fs, gh.http, st);
  assert.strictEqual(v.text('課題/b.md'), 'B2'); assert.strictEqual(gh.read('a.md'), 'A2');
  // 4. phone creates a note, mac deletes one
  gh.phoneWrite('new.md', 'N'); v.set('a.md', null);
  r = await syncWithRetry(o, v.fs, gh.http, st);
  assert.strictEqual(v.text('new.md'), 'N'); assert.ok(!('a.md' in gh.files()));
  // 5. phone deletes a note -> mac deletes it too
  gh.phoneWrite('new.md', null);
  r = await syncWithRetry(o, v.fs, gh.http, st);
  assert.ok(!('new.md' in v.files)); assert.strictEqual(r.deletedLocal, 1);
  // 6. both edit the same note on different lines -> one merged note, no copy
  v.set('課題/b.md', 'line1\nline2\nline3'); await syncWithRetry(o, v.fs, gh.http, st);
  gh.phoneWrite('課題/b.md', 'line1 phone\nline2\nline3'); v.set('課題/b.md', 'line1\nline2\nline3 mac');
  r = await syncWithRetry(o, v.fs, gh.http, st);
  assert.strictEqual(r.merged, 1); assert.strictEqual(r.overlaps, 0);
  assert.strictEqual(v.text('課題/b.md'), 'line1 phone\nline2\nline3 mac');
  assert.strictEqual(gh.read('課題/b.md'), 'line1 phone\nline2\nline3 mac');
  assert.ok(!Object.keys(v.files).some(p => /iPhone|衝突/.test(p)), 'no copy files');
  // 6b. same line on both sides -> Mac wins, still no copy
  gh.phoneWrite('課題/b.md', 'PHONE\nline2\nline3 mac'); v.set('課題/b.md', 'MAC\nline2\nline3 mac');
  r = await syncWithRetry(o, v.fs, gh.http, st);
  assert.strictEqual(r.overlaps, 1); assert.strictEqual(gh.read('課題/b.md'), 'MAC\nline2\nline3 mac');
  assert.ok(!Object.keys(v.files).some(p => /iPhone|衝突/.test(p)), 'no copy files');
  // 6c. THE BUG: the note changes between being fingerprinted and being uploaded (typing during sync)
  v.set('課題/b.md', 'typing 1');
  const realRead = v.fs.read; let reads = 0;
  v.fs.read = async p => { if (p === '課題/b.md' && ++reads === 2) v.set(p, 'typing 1 and more'); return realRead(p); };
  await syncWithRetry(o, v.fs, gh.http, st);
  v.fs.read = realRead;
  v.set('課題/b.md', 'typing 1 and more, still typing');
  r = await syncWithRetry(o, v.fs, gh.http, st);
  assert.strictEqual(r.merged, 0, 'a Mac-only edit must not be treated as a two-sided edit');
  assert.strictEqual(gh.read('課題/b.md'), 'typing 1 and more, still typing');
  assert.ok(!Object.keys(v.files).some(p => /iPhone|衝突/.test(p)), 'no copy files');
  // 6d. state from plugin 1.0 points at a base that was never uploaded: no crash, Mac wins, no copy
  st.base['課題/b.md'] = 'f'.repeat(40);
  gh.phoneWrite('課題/b.md', 'phone side'); v.set('課題/b.md', 'mac side');
  r = await syncWithRetry(o, v.fs, gh.http, st);
  assert.strictEqual(gh.read('課題/b.md'), 'mac side'); assert.strictEqual(v.text('課題/b.md'), 'mac side');
  assert.ok(!Object.keys(v.files).some(p => /iPhone|衝突/.test(p)), 'no copy files');
  // 7. phone pushes while the mac is committing -> retry, nothing lost
  v.set('c.md', 'C'); gh.raceOnce = () => gh.phoneWrite('d.md', 'D');
  r = await syncWithRetry(o, v.fs, gh.http, st);
  assert.strictEqual(gh.read('c.md'), 'C'); assert.strictEqual(v.text('d.md'), 'D');
  // 8. lost state (plugin reinstalled): nothing deleted on either side
  const st2 = {}; v.set('only-mac.md', 'M');
  gh.phoneWrite('only-phone.md', 'P');
  r = await syncWithRetry(o, v.fs, gh.http, st2);
  assert.strictEqual(r.deletedLocal + r.deletedRemote, 0);
  assert.strictEqual(v.text('only-phone.md'), 'P'); assert.strictEqual(gh.read('only-mac.md'), 'M');
  // 9. binary file round trip
  const bin = new Uint8Array([0, 255, 1, 2, 128]).buffer; v.files['img.png'] = { buf: bin, mtime: 99999999999 };
  await syncWithRetry(o, v.fs, gh.http, st2);
  assert.deepStrictEqual(Buffer.from(gh.blobs[gh.files()['img.png']], 'base64'), Buffer.from(bin));
  // 10. a second vault (fresh) gets everything
  const v2 = fakeVault({});
  await syncWithRetry(o, v2.fs, gh.http, {});
  assert.deepStrictEqual(Object.keys(v2.files).sort(), Object.keys(gh.files()).filter(p => p !== '.vault-sync').sort());
  console.log('all sync tests passed');
})().catch(e => { console.error(e); process.exit(1); });
