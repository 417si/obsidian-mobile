'use strict';
// GitHub Vault Sync: keeps an Obsidian vault and a GitHub repository in step through the GitHub REST API.
// No git binary is needed. The repository is the meeting point with the iPhone web app.
const { Plugin, PluginSettingTab, Setting, Notice, requestUrl } = require('obsidian');

const DEFAULTS = {
  repo: '',
  branch: 'main',
  token: '',
  intervalMin: 2,
  exclude: '.obsidian/\n.trash/\n.git/\n_to_delete/\n.DS_Store',
  maxMB: 25
};

// ---------- small helpers ----------
function bufToB64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) s += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  return btoa(s);
}
function b64ToBuf(b64) {
  const s = atob(b64.replace(/\s/g, ''));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out.buffer;
}
// git blob id = sha1("blob <size>\0" + bytes)
async function gitBlobSha(buf) {
  const body = new Uint8Array(buf);
  const head = new TextEncoder().encode('blob ' + body.length + '\0');
  const all = new Uint8Array(head.length + body.length);
  all.set(head, 0);
  all.set(body, head.length);
  const d = await crypto.subtle.digest('SHA-1', all);
  return Array.from(new Uint8Array(d)).map(b => b.toString(16).padStart(2, '0')).join('');
}
function encPath(p) { return p.split('/').map(encodeURIComponent).join('/'); }
function stamp() {
  const d = new Date();
  const z = n => String(n).padStart(2, '0');
  return d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + '-' + z(d.getHours()) + z(d.getMinutes());
}

// ---------- GitHub ----------
class GitHub {
  constructor(o, http) { this.o = o; this.http = http; }
  async call(method, path, body) {
    const r = await this.http({
      url: 'https://api.github.com/repos/' + this.o.repo + path,
      method,
      headers: {
        Authorization: 'Bearer ' + this.o.token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    });
    return r;
  }
  async must(method, path, body) {
    const r = await this.call(method, path, body);
    if (r.status >= 300) {
      let msg = '';
      try { msg = r.json && r.json.message; } catch (e) {}
      const err = new Error('GitHub ' + r.status + ' ' + method + ' ' + path + (msg ? ': ' + msg : ''));
      err.status = r.status;
      throw err;
    }
    return r.json;
  }
  // returns null when the repository has no commits yet
  async head() {
    const r = await this.call('GET', '/git/ref/heads/' + encodeURIComponent(this.o.branch));
    if (r.status === 404 || r.status === 409) {
      const repo = await this.call('GET', '');
      if (repo.status === 404) throw new Error('リポジトリ ' + this.o.repo + ' が見つからないか、トークンに権限がありません');
      if (repo.status === 401) throw new Error('トークンが無効です');
      return null;
    }
    if (r.status === 401) throw new Error('トークンが無効です');
    if (r.status >= 300) throw new Error('GitHub ' + r.status + ' (ref)');
    return r.json.object.sha;
  }
  async init() {
    // the Git Data API refuses an empty repository; the Contents API can make the first commit
    await this.must('PUT', '/contents/' + encPath('.vault-sync'), {
      message: 'Start vault sync',
      content: bufToB64(new TextEncoder().encode('This repository is synced by GitHub Vault Sync.\n').buffer),
      branch: this.o.branch
    });
  }
  async remoteTree(headSha) {
    const c = await this.must('GET', '/git/commits/' + headSha);
    const t = await this.must('GET', '/git/trees/' + c.tree.sha + '?recursive=1');
    if (t.truncated) throw new Error('リポジトリが大きすぎて一度に読めません');
    const files = {};
    for (const e of t.tree) if (e.type === 'blob') files[e.path] = e.sha;
    return { treeSha: c.tree.sha, files };
  }
  async blob(sha) {
    const b = await this.must('GET', '/git/blobs/' + sha);
    return b64ToBuf(b.content);
  }
  async commit(headSha, baseTree, changes, message) {
    const tree = [];
    for (const c of changes) {
      if (c.buf == null) { tree.push({ path: c.path, mode: '100644', type: 'blob', sha: null }); continue; }
      const b = await this.must('POST', '/git/blobs', { content: bufToB64(c.buf), encoding: 'base64' });
      tree.push({ path: c.path, mode: '100644', type: 'blob', sha: b.sha });
    }
    const t = await this.must('POST', '/git/trees', { base_tree: baseTree, tree });
    const cm = await this.must('POST', '/git/commits', { message, tree: t.sha, parents: [headSha] });
    const r = await this.call('PATCH', '/git/refs/heads/' + encodeURIComponent(this.o.branch), { sha: cm.sha, force: false });
    if (r.status === 422 || r.status === 409) { const e = new Error('moved'); e.moved = true; throw e; }
    if (r.status >= 300) throw new Error('GitHub ' + r.status + ' (update ref)');
    return cm.sha;
  }
}

// <merge3>
// Line-based three-way merge. base, mine, theirs are strings.
// Changes from both sides are combined; where both changed the same lines
// differently, `mine` wins for that stretch. Returns { text, conflicts }.
function merge3(base, mine, theirs) {
  if (mine === theirs) return { text: mine, conflicts: 0 };
  if (base === mine) return { text: theirs, conflicts: 0 };
  if (base === theirs) return { text: mine, conflicts: 0 };
  const B = base.split('\n'), M = mine.split('\n'), T = theirs.split('\n');
  if (B.length * Math.max(M.length, T.length) > 4e6) return { text: mine, conflicts: 1 };
  // hunks: base[bs, be) is replaced by lines
  const hunks = (a, b) => {
    const n = a.length, m = b.length, L = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    const out = []; let i = 0, j = 0, h = null;
    const flush = () => { if (h) { out.push(h); h = null; } };
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) { flush(); i++; j++; }
      else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) { h = h || { bs: i, be: i, lines: [] }; h.lines.push(b[j]); j++; }
      else { h = h || { bs: i, be: i, lines: [] }; i++; h.be = i; }
    }
    flush();
    return out;
  };
  const hm = hunks(B, M).map(h => ({ ...h, side: 'm' })), ht = hunks(B, T).map(h => ({ ...h, side: 't' }));
  const all = hm.concat(ht).sort((x, y) => x.bs - y.bs || x.be - y.be);
  const out = []; let pos = 0, conflicts = 0, k = 0;
  // apply one side's hunks inside base[cs, ce)
  const render = (list, cs, ce) => { const r = []; let p = cs; for (const h of list) { r.push(...B.slice(p, h.bs), ...h.lines); p = h.be; } r.push(...B.slice(p, ce)); return r; };
  while (k < all.length) {
    const cl = [all[k]]; let cs = all[k].bs, ce = all[k].be; k++;
    while (k < all.length) {
      const h = all[k];
      const ins = h.bs === h.be || cl.some(c => c.bs === c.be && c.bs === h.bs);
      if (h.bs < ce || (h.bs === ce && ins && cl.some(c => c.side !== h.side))) { cl.push(h); ce = Math.max(ce, h.be); k++; } else break;
    }
    out.push(...B.slice(pos, cs));
    const sm = cl.filter(c => c.side === 'm'), st = cl.filter(c => c.side === 't');
    if (!st.length) out.push(...render(sm, cs, ce));
    else if (!sm.length) out.push(...render(st, cs, ce));
    else {
      const a = render(sm, cs, ce), b = render(st, cs, ce);
      if (a.join('\n') !== b.join('\n')) conflicts++;
      out.push(...a);
    }
    pos = ce;
  }
  out.push(...B.slice(pos));
  return { text: out.join('\n'), conflicts };
}
// </merge3>

const TEXT = /\.(md|txt|base|canvas|json|csv|css|js|html|ya?ml)$/i;
const dec = new TextDecoder(), enc = new TextEncoder();

// ---------- the sync itself, independent of Obsidian so it can be tested ----------
// fs: { list(): Promise<[{path, mtime, size}]>, read(path): ArrayBuffer, write(path, buf), remove(path) }
// state: { base: {path: sha}, cache: {path: {mtime, size, sha}} } — mutated in place
async function syncOnce(o, fs, http, state, log) {
  log = log || (() => {});
  const gh = new GitHub(o, http);
  const ex = (o.exclude || '').split('\n').map(s => s.trim()).filter(Boolean);
  const skip = p => ex.some(e => e.endsWith('/') ? (p.startsWith(e) || p.includes('/' + e)) : (p === e || p.endsWith('/' + e)));
  const maxBytes = (o.maxMB || 25) * 1024 * 1024;
  state.base = state.base || {};
  state.cache = state.cache || {};

  let head = await gh.head();
  if (!head) { await gh.init(); head = await gh.head(); }
  const remote = await gh.remoteTree(head);

  // local files and their blob ids (cached by mtime + size)
  const local = {};
  for (const f of await fs.list()) {
    if (skip(f.path) || f.size > maxBytes) continue;
    const c = state.cache[f.path];
    if (c && c.mtime === f.mtime && c.size === f.size) { local[f.path] = c.sha; continue; }
    const sha = await gitBlobSha(await fs.read(f.path));
    state.cache[f.path] = { mtime: f.mtime, size: f.size, sha };
    local[f.path] = sha;
  }
  for (const p of Object.keys(state.cache)) if (!(p in local)) delete state.cache[p];

  const paths = new Set([...Object.keys(local), ...Object.keys(remote.files).filter(p => !skip(p) && p !== '.vault-sync'), ...Object.keys(state.base)]);
  const pushes = [];   // {path, buf|null}
  const result = { pulled: 0, pushed: 0, deletedLocal: 0, deletedRemote: 0, merged: 0, overlaps: 0 };

  for (const p of paths) {
    const L = local[p] || null, R = remote.files[p] || null, B = state.base[p] || null;
    if (L === R) { if (L) state.base[p] = L; else delete state.base[p]; continue; }
    const localChanged = L !== B, remoteChanged = R !== B;
    if (!localChanged && remoteChanged) {
      if (R) { await fs.write(p, await gh.blob(R)); state.base[p] = R; result.pulled++; }
      else { await fs.remove(p); delete state.base[p]; result.deletedLocal++; }
      continue;
    }
    if (localChanged && !remoteChanged) {
      pushes.push({ path: p, buf: L ? await fs.read(p) : null });
      continue;
    }
    // both sides changed: merge into the same note, never a copy
    if (L && R) {
      const lbuf = await fs.read(p);
      if (TEXT.test(p)) {
        const theirs = dec.decode(await gh.blob(R));
        // a base recorded by plugin 1.0 may never have been uploaded: then the Mac's text wins
        let base = theirs;
        if (B) { try { base = dec.decode(await gh.blob(B)); } catch (e) { if (e.status !== 404 && e.status !== 422) throw e; } }
        const r = merge3(base, dec.decode(lbuf), theirs);
        const out = enc.encode(r.text).buffer;
        await fs.write(p, out);
        pushes.push({ path: p, buf: out });
        result.merged++; result.overlaps += r.conflicts;
      } else {
        pushes.push({ path: p, buf: lbuf });   // pictures and other files: the Mac's copy wins
      }
    } else if (L && !R) {
      pushes.push({ path: p, buf: await fs.read(p) });   // deleted on the phone, edited here: keep the edit
    } else if (!L && R) {
      await fs.write(p, await gh.blob(R)); state.base[p] = R; result.pulled++;   // deleted here, edited on the phone: bring it back
    }
  }

  if (pushes.length) {
    // the base is the fingerprint of the bytes actually uploaded, not of an earlier read
    for (const c of pushes) c.sha = c.buf ? await gitBlobSha(c.buf) : null;
    await gh.commit(head, remote.treeSha, pushes, 'Mac から同期: ' + pushes.length + ' 件');
    for (const c of pushes) {
      if (c.sha) { state.base[c.path] = c.sha; result.pushed++; }
      else { delete state.base[c.path]; result.deletedRemote++; }
    }
  }
  log(result);
  return result;
}

async function syncWithRetry(o, fs, http, state, log) {
  try { return await syncOnce(o, fs, http, state, log); }
  catch (e) {
    if (e.moved) return await syncOnce(o, fs, http, state, log); // the phone pushed in between: read again
    throw e;
  }
}

// ---------- Obsidian ----------
class VaultSyncPlugin extends Plugin {
  async onload() {
    const saved = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULTS, saved.settings || {});
    this.state = saved.state || { base: {}, cache: {} };
    this.busy = false;

    this.status = this.addStatusBarItem();
    this.setStatus('GitHub 同期 待機中');
    this.addRibbonIcon('refresh-cw', 'GitHub と今すぐ同期', () => this.sync(true));
    this.addCommand({ id: 'sync-now', name: '今すぐ同期', callback: () => this.sync(true) });
    this.addSettingTab(new VaultSyncSettings(this.app, this));

    const soon = () => { clearTimeout(this.soonTimer); this.soonTimer = setTimeout(() => this.sync(false), 20000); };
    this.registerEvent(this.app.vault.on('modify', soon));
    this.registerEvent(this.app.vault.on('create', soon));
    this.registerEvent(this.app.vault.on('delete', soon));
    this.registerEvent(this.app.vault.on('rename', soon));
    this.app.workspace.onLayoutReady(() => setTimeout(() => this.sync(false), 3000));
    this.resetInterval();
  }
  onunload() { clearTimeout(this.soonTimer); }

  resetInterval() {
    if (this.timer) window.clearInterval(this.timer);
    const m = Number(this.settings.intervalMin) || 0;
    if (m > 0) { this.timer = window.setInterval(() => this.sync(false), m * 60000); this.registerInterval(this.timer); }
  }
  setStatus(t) { this.status.setText(t); }
  async save() { await this.saveData({ settings: this.settings, state: this.state }); }

  fsAdapter() {
    const a = this.app.vault.adapter;
    const ensureDir = async (p) => {
      const parts = p.split('/'); parts.pop();
      let cur = '';
      for (const part of parts) { cur = cur ? cur + '/' + part : part; if (!(await a.exists(cur))) await a.mkdir(cur); }
    };
    const walk = async (dir, out) => {
      const l = await a.list(dir);
      for (const f of l.files) {
        const st = await a.stat(f);
        if (st && st.type === 'file') out.push({ path: f, mtime: st.mtime, size: st.size });
      }
      for (const d of l.folders) {
        const name = d.split('/').pop();
        if (name === '.obsidian' || name === '.trash' || name === '.git') continue;
        await walk(d, out);
      }
    };
    return {
      list: async () => { const out = []; await walk('', out); return out; },
      read: p => a.readBinary(p),
      write: async (p, buf) => { await ensureDir(p); await a.writeBinary(p, buf); },
      remove: async p => { if (await a.exists(p)) await a.trashLocal(p); }
    };
  }

  async sync(manual) {
    const s = this.settings;
    if (!s.repo || !s.token) { if (manual) new Notice('設定でリポジトリとトークンを入れてください'); return; }
    if (this.busy) return;
    this.busy = true;
    this.setStatus('GitHub 同期中…');
    const http = req => requestUrl(Object.assign({ throw: false }, req));
    try {
      const r = await syncWithRetry(s, this.fsAdapter(), http, this.state);
      await this.save();
      const t = new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
      this.setStatus('GitHub 同期済み ' + t);
      const changed = r.pulled + r.pushed + r.deletedLocal + r.deletedRemote;
      if (r.overlaps) new Notice('同期: iPhone と Mac で同じ行が編集されていたので、Mac の内容を残しました（前の版は GitHub の履歴にあります）');
      else if (manual) new Notice(changed ? '同期しました（受信 ' + (r.pulled + r.deletedLocal) + ' / 送信 ' + (r.pushed + r.deletedRemote) + '）' : '同期済みです');
    } catch (e) {
      console.error('[vault-sync]', e);
      this.setStatus('GitHub 同期エラー');
      if (manual) new Notice('同期できませんでした: ' + e.message);
      await this.save();
    } finally { this.busy = false; }
  }
}

class VaultSyncSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this;
    const p = this.plugin;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'GitHub Vault Sync' });
    containerEl.createEl('p', { text: '保管庫を GitHub の非公開リポジトリと同期します。iPhone は同じリポジトリを Web アプリで開きます。' });
    new Setting(containerEl).setName('リポジトリ').setDesc('owner/名前（例: 417si/obsidian-vault）')
      .addText(t => t.setValue(p.settings.repo).onChange(async v => { p.settings.repo = v.trim(); await p.save(); }));
    new Setting(containerEl).setName('ブランチ')
      .addText(t => t.setValue(p.settings.branch).onChange(async v => { p.settings.branch = v.trim() || 'main'; await p.save(); }));
    new Setting(containerEl).setName('トークン').setDesc('このリポジトリだけ Contents を Read and write にした fine-grained token')
      .addText(t => { t.inputEl.type = 'password'; t.setValue(p.settings.token).onChange(async v => { p.settings.token = v.trim(); await p.save(); }); });
    new Setting(containerEl).setName('自動同期の間隔（分）').setDesc('0 で自動同期しない。編集のあとは 20 秒で同期します')
      .addText(t => t.setValue(String(p.settings.intervalMin)).onChange(async v => { p.settings.intervalMin = Math.max(0, Number(v) || 0); await p.save(); p.resetInterval(); }));
    new Setting(containerEl).setName('同期しないもの').setDesc('1 行に 1 つ。/ で終わるものはフォルダ')
      .addTextArea(t => { t.inputEl.rows = 5; t.setValue(p.settings.exclude).onChange(async v => { p.settings.exclude = v; await p.save(); }); });
    new Setting(containerEl).setName('今すぐ同期')
      .addButton(b => b.setButtonText('同期').setCta().onClick(() => p.sync(true)));
  }
}

module.exports = VaultSyncPlugin;
module.exports.default = VaultSyncPlugin;
module.exports._test = { syncOnce, syncWithRetry, gitBlobSha, merge3 };
