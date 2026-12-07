# obsidian-mobile

<img src="web/icon-192.png" width="96" alt="Sync のアイコン">

Mac の Obsidian の保管庫を、GitHub の非公開リポジトリ経由で iPhone から読んだり書いたりするための 2 つの部品です。サーバーはいりません。

| 部品 | 場所 | 役割 |
|---|---|---|
| **GitHub Vault Sync**（Obsidian プラグイン） | `plugin/` | Mac の保管庫と非公開リポジトリ（例：`obsidian-vault`）を同期する |
| **Sync**（Web アプリ） | `web/` → GitHub Pages | iPhone のホーム画面に置いて、ノートを読む・編集する・チェックを付ける |

ノートの中身はこのリポジトリには入りません。入るのは非公開リポジトリだけで、Web アプリは iPhone から GitHub API で直接読みに行きます。

## しくみ

- **Mac**：プラグインが起動時、編集の 20 秒後、2 分ごとに同期します。git はいらず、GitHub の REST API だけで 1 回の commit にまとめて push します。
- **iPhone**：保存するたびにその 1 ファイルを commit します。開くたびと、アプリに戻ったときに最新を読みます。一度開いたノートはオフラインでも読めます。
- **両方で同じノートを変えたとき**：どちらも消さずに、片方を「(iPhone 日時)」「(Mac 日時 衝突)」付きの別名で残します。
- **削除**：片方で消したものは、もう片方でも消えます（Mac 側は保管庫の `.trash` に移るので戻せます）。
- **同期しないもの**：`.obsidian/`、`.trash/`、`.DS_Store`（プラグインの設定で変更できます）

## 必要なもの：fine-grained token

GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token

- Repository access：**Only select repositories** → `obsidian-vault` だけ
- Permissions → Repository permissions → **Contents：Read and write**
- 有効期限は好みで（切れたら作り直して、Mac と iPhone に入れ直す）

同じトークンを Mac のプラグインと iPhone のアプリに入れます。トークンはそれぞれの端末の中にだけ保存されます。

## Mac：プラグインを入れる

1. `plugin/main.js` と `plugin/manifest.json` を、保管庫の `.obsidian/plugins/github-vault-sync/` に置く
2. Obsidian → 設定 → コミュニティプラグイン → 制限モードをオフ → 「GitHub Vault Sync」をオン
3. プラグインの設定で、リポジトリ（`417si/obsidian-vault`）とトークンを入れる → 「同期」

## iPhone：Web アプリを入れる

1. Safari で https://417si.github.io/obsidian-mobile/ を開く
2. リポジトリとトークンを入れて「保存して開く」
3. 共有ボタン →「ホーム画面に追加」

## 開発

- `node test/sync.test.js`：同期のテスト（偽の GitHub に対して、追加・編集・削除・衝突・同時 push・状態の消失・バイナリを確かめる）
- `web/` はビルド不要。`main` に push すると GitHub Actions が Pages に出します
- 同梱ライブラリ：[marked](https://github.com/markedjs/marked)（MIT）、[DOMPurify](https://github.com/cure53/DOMPurify)（Apache-2.0 / MPL-2.0）
