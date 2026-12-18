# obsidian-mobile

<img src="web/icon-192.png" width="96" alt="Sync のアイコン">

Mac の Obsidian の保管庫を、GitHub の非公開リポジトリ経由で iPhone から読んだり書いたりするための 2 つの部品です。サーバーはいりません。

| 部品 | 場所 | 役割 |
|---|---|---|
| **GitHub Vault Sync**（Obsidian プラグイン） | `plugin/` | Mac の保管庫を非公開リポジトリ（例：`obsidian-vault`）へ一方向で送り続ける |
| **Sync**（Web アプリ） | `web/` → GitHub Pages | iPhone のホーム画面に置いて、ノートを読む（読み取り専用） |

ノートの中身はこのリポジトリには入りません。入るのは非公開リポジトリだけで、Web アプリは iPhone から GitHub API で直接読みに行きます。

## しくみ（一方向）

- **Mac が唯一の元**：プラグインが起動時、編集の 20 秒後、2 分ごとに、保管庫の今の状態を GitHub に送ります。git はいらず、GitHub の REST API だけで 1 回の commit にまとめます。
- **保管庫には書き込まない**：プラグインは GitHub から保管庫へ何も書き戻しません。GitHub 側が別の内容になっていても、次の送信で Mac の内容に戻します。
- **削除も反映**：Mac で消したファイルは GitHub からも消えます（古い版は GitHub の履歴に残ります）。ただし保管庫のファイルが急に半分以上なくなったときは、読み込みの途中かもしれないので削除を見送ります。
- **iPhone は読むだけ**：Web アプリはノートを表示するだけで、編集・新規作成・削除・チェックはできません。開くたびと、アプリに戻ったときに最新を読みます。一度開いたノートはオフラインでも読めます。
- **送らないもの**：`.obsidian/`、`.trash/`、`.DS_Store`（プラグインの設定で変更できます）

## 必要なもの：fine-grained token

GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token

- Repository access：**Only select repositories** → `obsidian-vault` だけ
- Permissions → Repository permissions → **Contents**：Mac のプラグインは **Read and write**、iPhone のアプリは **Read-only** で足ります（別々のトークンにできます）
- 有効期限は好みで（切れたら作り直して、Mac と iPhone に入れ直す）

トークンを Mac のプラグインと iPhone のアプリに入れます。トークンはそれぞれの端末の中にだけ保存されます。

## Mac：プラグインを入れる

1. `plugin/main.js` と `plugin/manifest.json` を、保管庫の `.obsidian/plugins/github-vault-sync/` に置く
2. Obsidian → 設定 → コミュニティプラグイン → 制限モードをオフ → 「GitHub Vault Sync」をオン
3. プラグインの設定で、リポジトリ（`417si/obsidian-vault`）とトークンを入れる → 「同期」

## iPhone：Web アプリを入れる

1. Safari で https://417si.github.io/obsidian-mobile/ を開く
2. リポジトリとトークンを入れて「保存して開く」
3. 共有ボタン →「ホーム画面に追加」

## 開発

- `node test/sync.test.js`：送信のテスト（偽の GitHub と書き込みできない偽の保管庫で、追加・編集・削除・GitHub 側の上書き・入力中の送信・同時 push・空の保管庫・バイナリを確かめる）
- `web/` はビルド不要。`main` に push すると GitHub Actions が Pages に出します
- 同梱ライブラリ：[marked](https://github.com/markedjs/marked)（MIT）、[DOMPurify](https://github.com/cure53/DOMPurify)（Apache-2.0 / MPL-2.0）
