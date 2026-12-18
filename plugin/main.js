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

// ---------- one-way backup: the Mac is the only source, GitHub mirrors it ----------
// fs: { list(): Promise<[{path, mtime, size}]>, read(path): ArrayBuffer }
// Nothing here ever writes, moves or deletes a file in the vault.
// state: { cache: {path: {mtime, size, sha}} } — mutated in place
async function syncOnce(o, fs, http, state, log) {
  log = log || (() => {});
  const gh = new GitHub(o, http);
  const ex = (o.exclude || '').split('\n').map(s => s.trim()).filter(Boolean);
  const skip = p => ex.some(e => e.endsWith('/') ? (p.startsWith(e) || p.includes('/' + e)) : (p === e || p.endsWith('/' + e)));
  const maxBytes = (o.maxMB || 25) * 1024 * 1024;
  state.cache = state.cache || {};
  delete state.base;

  let head = await gh.head();
  if (!head) { await gh.init(); head = await gh.head(); }
  const remote = await gh.remoteTree(head);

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

  const result = { pushed: 0, deletedRemote: 0, skippedDeletes: 0 };
  const changes = [];
  for (const p of Object.keys(local)) {
    if (local[p] === remote.files[p]) continue;
    const buf = await fs.read(p);                 // upload what is on disk right now
    changes.push({ path: p, buf, sha: await gitBlobSha(buf) });
  }
  const gone = Object.keys(remote.files).filter(p => !skip(p) && p !== '.vault-sync' && !(p in local));
  // safety: an empty or half-loaded vault must not wipe the backup
  const remoteCount = Object.keys(remote.files).filter(p => !skip(p) && p !== '.vault-sync').length;
  const tooMany = Object.keys(local).length === 0 || (remoteCount >= 10 && gone.length > remoteCount / 2);
  if (tooMany) result.skippedDeletes = gone.length;
  else for (const p of gone) changes.push({ path: p, buf: null, sha: null });

  if (changes.length) {
    await gh.commit(head, remote.treeSha, changes, 'Mac から同期: ' + changes.length + ' 件');
    for (const c of changes) { if (c.buf) result.pushed++; else result.deletedRemote++; }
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
    this.state = saved.state || { cache: {} };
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
      this.setStatus('GitHub 送信済み ' + t);
      const changed = r.pulled + r.pushed + r.deletedLocal + r.deletedRemote;
      if (r.skippedDeletes) new Notice('同期: 保管庫のファイルが急に大きく減っていたので、GitHub 側の削除（' + r.skippedDeletes + ' 件）は見送りました');
      else if (manual) new Notice(r.pushed + r.deletedRemote ? 'GitHub に送りました（更新 ' + r.pushed + ' / 削除 ' + r.deletedRemote + '）' : '最新です');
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
    containerEl.createEl('p', { text: 'この Mac の保管庫を、GitHub の非公開リポジトリに一方向で送り続けます。GitHub から保管庫に書き戻すことはありません。iPhone は同じリポジトリを読み取り専用の Web アプリで開きます。' });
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
module.exports._test = { syncOnce, syncWithRetry, gitBlobSha };
