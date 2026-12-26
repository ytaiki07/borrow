# borrow

多数のエージェントが同じリポジトリを並列に変更するための、借用ベースの VCS。競合をマージのときに解くのではなく、Rust の借用のように編集の前に防ぐ。

サーバーは 1 つだけで、Cloudflare Workers にも普通の VM にも、同じコード・同じ設定（`wrangler.jsonc`）のまま置く。違うのは入れ方だけ。

- **Cloudflare Workers**：`bun run deploy`。リポジトリごとに 1 つの Durable Object（DO）が借用マネージャーになり、中身は R2 に置く
- **普通の VM**：`bun run build:server` で、[workerd](https://github.com/cloudflare/workerd)（Cloudflare の Workers のランタイムのオープンソース版）に同じコードを入れた 1 つの実行ファイル `dist/borrow-server` を作って置く。DO も R2 も workerd が手元のディスクで動かす

browser-runtime の `packages/borrow` を一般化したもの。作業領域（サンドボックス）からは切り離してあり、エージェントはどこで作業してもよい。サーバーが持つのは版・ポインター・借用・統合の待ちの列だけ。

## 構成

| 場所            | 中身                                                                                                                                          |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `blood/server/` | サーバーの本体（[Blood](https://github.com/anomalyco/blood)）。HTTP の口・認証・トークンと設定の読み取り（`http.blood`）、中身のストア（`objects.blood`、SHA-256 と gzip も Blood）、版・木・ポインター・タグ・凍結・条件・タスク・掃除（`state.blood`）、借用と待ち（`borrow.blood`）、統合と統合の待ち・ポインターの移動（`integrate.blood`）、凍結の終わりの時刻の読み取り（`instant.blood`）、メッセージの振り分け（`repo.blood`）。外から求めるのは `blood/host/` の `Host`（時計・SQL・バケット・終わったあとにすること）だけ |
| `blood/`        | ほかの Blood の部分。`core/` が領域の判定（`region.blood`）と行の差分・行番号の写し・`splice`（`lines.blood`）、`host/` がサーバーが実行環境に求めるもの（WebAssembly の import）、`wasm/` がサーバーを WebAssembly として外に出す口（`bw_*`。ほかにテスト用に core を直接呼ぶ `bc_*`）。Workers でも VM でも同じ `src/generated/core.wasm`。`cli/` が手元用のコマンドで、同じ `core` をネイティブで使う |
| `src/core/`     | JavaScript に残る薄い橋だけ（下の「JavaScript に残るもの」）。入口（`main.ts`）、リポジトリごとの DO のクラス（`durable.ts`）、WebAssembly に SQL・R2・時計を渡し、頼まれたことを行う橋（`host.ts`）。規則は持たない |
| `proofs/`       | Lean 4 の証明。領域の判定と行番号の写しの性質を証明し、証明済みのモデルの答えを `test/lean-vectors.json` に書き出す                             |
| `spec/`         | TLA+ の仕様。借用・統合・凍結・ポインターの移動・リース切れを状態遷移として書き、TLC で検査する                                                 |
| `test/`         | 境界値と、受け付けてはいけない入力・状態だけを確かめる。`test/vm/` は VM に置いたときだけのもの（設定の誤り、同じデータディレクトリの 2 つ目のサーバー、中身の大きさの上限）とコマンドのテスト |
| `e2e/`          | 正常系をすべて確かめる。同じテストを Workers（vitest の中の workerd）と VM（`dist/borrow-server` を `deploy/borrow-serve` で実際に起動して）の両方で流す。`e2e/timing/` は Workers の alarm を直接動かすもの、`e2e/vm/` は再起動・停止・トークンの入れ替え・データディレクトリの写し |
| `deploy/`       | VM に置くための起動スクリプト（`borrow-serve`）、systemd のユニット、環境変数の例                                                              |
| `wrangler.jsonc` | サーバーの設定。Workers へのデプロイにも、VM の実行ファイルにもこれを使う                                                                     |

- 中身（ファイルの内容）は、リポジトリごとの名前空間（`<リポジトリ>/<SHA-256>`）で置き、本体はハッシュしか持たない。同じリポジトリの中で同じ中身は 1 つだけ置く。版はファイルのパスからハッシュへの表（木）で、木もハッシュで指す
- 中身は gzip で縮むときだけ縮めて置き、読むときに戻してからハッシュを確かめる
- 1 つのリポジトリの操作は 1 つずつ順に行い、書き込みはトランザクションでまとめる。Workers では DO が ID ごとに世界で 1 つしか動かないこと、VM では `deploy/borrow-serve` がデータディレクトリのロック（`flock`）を 1 つのプロセスにしか持たせないことで、マネージャーが 2 つになることはない

### JavaScript に残るもの

サーバーの判断はすべて Blood（WebAssembly）で行う。JavaScript に残るのは、実行環境が JavaScript を求めるところと、WebAssembly から同期的には呼べないところだけ（`src/core/` の約 400 行）。

- **入口と DO のクラス**（`main.ts`・`durable.ts`）：Workers も workerd も、Worker の `fetch` と Durable Object のクラスを JavaScript のモジュールとして求める。ここでは受け取ったもの（メソッド・パス・ヘッダー・メッセージ）をそのまま WebAssembly に渡し、返ってきたこと（応答・転送・送信・切断・alarm・中身の削除）をそのとおりに行う。WebSocket を受け入れる（`WebSocketPair`・`acceptWebSocket`）のもここ
- **橋**（`host.ts`）：SQLite（`ctx.storage.sql`）と時計は WebAssembly の import として同期的に渡す。R2 とリクエストの本体は非同期で、WebAssembly からは待てないので、1 回の呼び出しを「試み」として扱う。試みがまだ取っていない中身・一覧・本体を求めたら、橋はその試みが書いたものを巻き戻し、求められたものをまとめて取ってきて、同じ試みを最初からやり直す。リポジトリでは 1 回の試みを丸ごと 1 つの SQLite のトランザクション（`transactionSync`）の中で同期的に走らせるので、1 つのメッセージは全部起きるか何も起きないかのどちらか。新しい中身（統合で差し込んだ結果）は、それを指す版がコミットされる前に R2 に置く
- 1 つのリポジトリへのメッセージを 1 つずつ順に流す鎖も橋に置く（取ってくるのを待つ間に、次のメッセージが割り込まないように）

## セットアップ

Blood は `~/.blood`、Lean は `~/.elan`、Java と TLA+ の道具は `~/.local/opt` に置く。どれも PATH になくてよい（スクリプトが見つける）。Blood で WebAssembly を作るには Clang 16 以上と `wasm-ld`（LLVM の lld）も要る。workerd は `bun install` で入る（`package.json` で版を固定している）。

```sh
curl -fsSLO https://github.com/anomalyco/blood/raw/HEAD/tools/install/install.sh && sh install.sh   # blood/workspace.blood が 0.0.23 を指定している
curl -fsSL -o jdk.tar.gz https://api.adoptium.net/v3/binary/latest/21/ga/linux/x64/jdk/hotspot/normal/eclipse
tar xzf jdk.tar.gz -C ~/.local/opt && ln -sfn "$(ls -d ~/.local/opt/jdk-21* | head -1 | xargs basename)" ~/.local/opt/jdk
mkdir -p ~/.local/opt/tlaplus && curl -fsSL -o ~/.local/opt/tlaplus/tla2tools.jar https://github.com/tlaplus/tlaplus/releases/latest/download/tla2tools.jar

bun install
bun run test
```

- `bun run test`：Blood の core を WebAssembly に、VM の実行ファイルを `dist/borrow-server` に、Blood 版のコマンドを `dist/client/borrow` に作り、Workers（unit・e2e・e2e-timing）と VM（unit-vm・e2e-vm）のテストを流す。片方だけなら `test:workers` か `test:vm`
- `bun run check:proofs`：Lean の証明をビルドし、表を作り直し（コミット済みの表と食い違えば失敗）、Blood の実装と突き合わせる
- `bun run test:blood`：Blood のテスト（core の境界の例と、コマンドの URL・除外の規則）
- `bun run test:cli`：コマンドのテスト（`test/vm/cli.test.ts`・`e2e/vm/cli.test.ts`）だけを流す。`BORROW_CLI` に実行ファイルを渡すと、ほかの版でも同じテストを流せる（`BORROW_SERVER` でサーバーの実行ファイルも替えられる）
- `bun run check:spec`：TLC で仕様の安全性（`Borrow.cfg`）と活性（`Liveness.cfg`）を検査する
- `bun run check`：型検査・テスト・証明・仕様をまとめて行う
- `bun run deploy`：Cloudflare にデプロイする（`wrangler login` と R2 のバケット `borrow-objects` が要る）
- `bun run build:server`：VM に置く 1 つの実行ファイル `dist/borrow-server` を作る（約 150 MB。Bun も Node も要らない、glibc の Linux で動く）
- `bun run serve`：VM と同じ形で手元に動かす（データは `./data`、トークンは環境変数 `TOKENS`）

役割は 3 つ。`agent` はタスクを開いて借用し統合する。`checker` は統合を待っている木を取ってきて検査の結果を返す。`admin` はそれに加えて、初期化・ポインター・タグ・凍結・条件・承認・掃除・削除を扱う。どのトークンもすべてのリポジトリに使える。

トークンは JSON で、キーがトークン、値が役割と名前。Workers でも VM でも同じ形で、名前も同じ `TOKENS`。

```json
{"<agent-token>":{"role":"agent","name":"agent-1"},"<ci-token>":{"role":"checker","name":"ci"},"<admin-token>":{"role":"admin","name":"admin"}}
```

トークンには長いランダムな文字列を使う（`openssl rand -base64 32 | tr '+/' '-_' | tr -d '='` など）。`TOKENS` がないか読めない形のとき、サーバーは何も受け付けず、`/healthz` を含むすべての要求に `500` の `misconfigured` と理由を返す。

設定は `wrangler.jsonc` の `vars` に書く。空なら既定。おかしな値のときも `misconfigured` を返す。

| 変数               | 既定        | 意味                                         |
| ------------------ | ----------- | -------------------------------------------- |
| `LEASE_MS`         | `30000`     | リースの長さ                                 |
| `MAX_BORROW_MS`    | `3600000`   | 借用を持っていられる長さ                     |
| `GC_GRACE_MS`      | `86400000`  | `gc` が置いたばかりの中身を消さない猶予      |
| `MAX_OBJECT_BYTES` | `104857600` | 1 つの中身の大きさの上限（超えると `413`）   |

### Workers に置く

```sh
bunx wrangler r2 bucket create borrow-objects
echo 'TOKENS=<上の JSON>' > .secrets && bun run build:core && bunx wrangler deploy --secrets-file .secrets && rm .secrets   # 初回
echo '<上の JSON>' | bunx wrangler secret put TOKENS                                                                     # 2 回目からトークンを替えるとき
bun run deploy                                                                                                          # 2 回目からコードや vars を替えるとき
```

`wrangler.jsonc` が `TOKENS` を必須の secret にしているので、`TOKENS` のない Worker は作られない（初回だけ `--secrets-file` で一緒に渡す）。

### VM に置く

VM に置くのは、ビルドした実行ファイル `dist/borrow-server` と、起動スクリプト `deploy/borrow-serve` の 2 つだけ。`borrow-serve` は 1 つのデータディレクトリをロックしてから、DO・R2 の置き場をすべてそこに向けて `borrow-server` を起動する。

```sh
bun run build:server
scp dist/borrow-server deploy/borrow-serve deploy/borrow.service deploy/borrow.env vm:
ssh vm
sudo install -m 755 borrow-server borrow-serve /usr/local/bin/
sudo useradd --system --home /var/lib/borrow --shell /usr/sbin/nologin borrow
sudo install -d -m 700 -o borrow -g borrow /var/lib/borrow
sudo install -D -m 600 borrow.env /etc/borrow/borrow.env   # TOKENS='<上の JSON>' をここに書く（一重引用符で囲む）
sudo install -m 644 borrow.service /etc/systemd/system/borrow.service
sudo systemctl daemon-reload && sudo systemctl enable --now borrow
curl -s http://127.0.0.1:8787/healthz
```

| 環境変数         | 既定               | 意味                                                         |
| ---------------- | ------------------ | ------------------------------------------------------------ |
| `TOKENS`         | なし               | トークン（Workers の secret と同じ形）                        |
| `BORROW_DATA`    | `/var/lib/borrow`  | データディレクトリ                                           |
| `BORROW_LISTEN`  | `127.0.0.1:8787`   | 待ち受けるアドレス。ポートが `0` なら空いているものを使う    |
| `BORROW_SERVER`  | `borrow-serve` と同じ場所の `borrow-server` | 起動する実行ファイル                    |

- トークンを替えるときは `/etc/borrow/borrow.env` を書き換えて `sudo systemctl restart borrow`。リポジトリの状態はディスクにあるので、再起動で失われない（つながっていたエージェントはつなぎ直す）
- `vars` の設定を替えるときは、`wrangler.jsonc` を書き換えて `bun run build:server` し直し、実行ファイルを置き換える（Workers でデプロイし直すのと同じ）
- サーバー自身は TLS を持たない。ネットワークに出すときは、WebSocket を通せるリバースプロキシで TLS を付ける（Caddy なら `reverse_proxy 127.0.0.1:8787` だけでよい）。トークンは平文の HTTP では盗み見られる
- SIGTERM を受けると、新しい接続を断り、開いている接続が終わってから止まる。エージェントがつながったままだと止まらないので、ユニットは 10 秒で強制的に止める。リポジトリが書き込みを終えた状態はそのままディスクに残る
- 同じデータディレクトリで 2 つ目のサーバーを起動しようとすると、`borrow-serve` が断る

Docker で動かすときは、先に作った実行ファイルをイメージに入れる。

```sh
bun run build:server && docker build -t borrow .
docker run -d --name borrow -p 127.0.0.1:8787:8787 -v borrow-data:/data -e TOKENS='<上の JSON>' borrow
```

データディレクトリの中身（workerd が作る）：

| 場所                         | 中身                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------- |
| `borrow-Repo/<ID>.sqlite`    | リポジトリごとの DO の状態（SQLite）。`metadata.sqlite` は alarm などの workerd の記録 |
| `r2/`                        | 中身（R2 のバケット）。オブジェクトごとの JSON（`objects/`）と中身のバイト（`blobs/`） |
| `lock`                       | `borrow-serve` が持つロック。プロセスが死ねば OS が外す                           |

バックアップは、止めてからデータディレクトリを丸ごと写す（`sudo systemctl stop borrow && sudo cp -a /var/lib/borrow /backup/borrow-$(date +%F) && sudo systemctl start borrow`）。戻すときは、写したディレクトリを `BORROW_DATA` にして起動するだけでよい。

## コマンドで使う（git のように）

API を直接話さなくても、`borrow` のコマンドで手元のディレクトリを作業コピーにして使える。コマンドは git と同じように、手元の 1 つの実行ファイル（`dist/client/borrow`）をダウンロードして使う。サーバー（Workers か VM）はホスティングだけを受け持つ。

- **`dist/client/borrow`**：[Blood](https://github.com/anomalyco/blood) で書いた手元用のコマンド（`blood/cli`、約 2 MB のネイティブの実行ファイル）。`bun run build:cli` で作る。https と wss には Blood の TLS 1.3 を使う。**Blood の TLS と暗号はまだ監査されていない（Blood 自身が本番では使わないよう書いている）ので、トークンを送る経路として扱うときはこの点を承知のうえで使う**。社内の CA などで署名した証明書のサーバーには、`SSL_CERT_FILE` にその PEM を渡す（システムの信頼するルートの代わりになる）

git と違って競合を後で直すのではなく、`push` のときに「自分が変えた行だけ」を借りてから統合するので、ほかの人と同じ行を変えていればその場で断られる。違う行なら、古い版から変えたものでもサーバーが今の版に差し込む。

```sh
echo "<agent-token>" | borrow login https://borrow.example.com   # トークンを ~/.config/borrow/credentials.json に置く（BORROW_TOKEN でもよい）
borrow clone https://borrow.example.com/repos/app                 # main の今の版を ./app に取ってくる（-p で別のポインター）
cd app
vim src/a.ts
borrow status                                                     # 変えたファイル（M・A・D）と、ポインターが先に進んでいるか
borrow diff                                                       # 変えた行
borrow push -m "a を直す"                                          # 変えた行を借りて、統合して、手元を新しい版にそろえる
borrow pull                                                       # ほかの人の統合を取り込む
borrow log                                                        # ポインターの版の履歴（メッセージ付き）
```

| コマンド | 中身 |
| --- | --- |
| `borrow login <サーバーの URL>` | 標準入力から読んだトークンを、そのサーバー用に保存する（600） |
| `borrow init <リポジトリの URL> [-p <ポインター>]` | 今のディレクトリの中身で新しいリポジトリを作り、作業コピーにする（admin のトークンが要る） |
| `borrow clone <リポジトリの URL> [<ディレクトリ>] [-p <ポインター>]` | ポインターの今の版を新しいディレクトリに取ってくる |
| `borrow status` | 手元の版からの変更と、ポインターが進んでいるか |
| `borrow diff [<パス>...]` | 変更した行（文脈の行は付けない） |
| `borrow pull` | ポインターの最新の版に手元をそろえる。手元でも変えたファイルがサーバーでも変わっていたら、何も書き換えずに断る |
| `borrow push [-m <メッセージ>] [--wait]` | 変えたテキストファイルは変えた行だけを、新しいファイル・消したファイル・バイナリはファイルごとに `&mut` で借り、統合して返す。ほかのタスクが持っていれば断る（`--wait` なら返されるのを待つ）。条件の検査や凍結で待つときは、ハートビートを送りながら結果を待つ |
| `borrow hold <領域>... [--wait]` | 編集の前に領域（`src/a.ts`、`src/a.ts#L10-20`、ディレクトリ）を借りて持ち続ける。前に出したまま動かし、同じ作業コピーの `push` が統合すると終わる。Ctrl-C で止めると、リース（`LEASE_MS`）が切れたときに返る |
| `borrow restore <パス>...` | 手元の変更を捨てて、手元の版の中身に戻す（新しく作ったファイルは触らない） |
| `borrow log [-n <数>]` | ポインターの版を新しい順に（`*` が手元の版） |
| `borrow pointers` | ポインターの一覧 |
| `borrow switch <ポインター>` | 変更のない作業コピーを別のポインターの版にする |
| `borrow remote [set-url <URL>]` | リポジトリの URL を見る・変える |

- 作業コピーの状態（URL・ポインター・手元の版・その木・タスク）は `.borrow/state.json` に、手元の版の中身の写しは `.borrow/objects/` に置く。`.git` と `.borrow` は追わない。`.borrowignore` には `.gitignore` の簡単な書き方（`*`・`**`・`?`、末尾の `/` でディレクトリだけ、`/` を含むものは根から）が使える。否定（`!`）はまだない
- 作業コピーはそれぞれ 1 つのタスクを持ち、`hold` と `push` はそのタスクで借りる。同じ作業コピーで `hold` したまま `push` すると、持っている借用はもう一度借りない
- 同じ行を変えていて `push` が断られたら、自分の変更を控えてから `borrow restore <パス>`、`borrow pull` して変え直す。マージの印を入れたファイルを作ることはしない

## 考え方

仕組みは 3 つだけで、運用はその組み合わせで作る。

1. **版**：木のハッシュと親の版を持つ。版の番号はリポジトリの中で増えていく
2. **ポインター**：名前から版への対応。`main` も `release/1` も、ただの名前で役割を持たない。動かすのは統合か、compare-and-swap（`expect` が今の版のときだけ）の移動だけ
3. **借用**：ポインターごとの領域（`src/a.ts`、`src/a.ts#L10-20`、ディレクトリ）への `&mut`（排他）と `&`（読んだことの記録）

ポインターには意味を持たないタグを付けられ、条件（「この検査が通った木にしか進めない」）はポインターかタグに結び付ける。凍結（code freeze）だけは組み込みの役割で、予約したタグ `sys:freeze` で表す。

## API

HTTP で受けるのはファイルの中身だけで、それ以外はすべて、リポジトリへの WebSocket の接続の上のメッセージで行う。認証は `Authorization: Bearer <token>` で、HTTP では毎回、WebSocket ではつなぐときに 1 回だけ確かめる。

| HTTP                        | 役割   | 中身                                                                                         |
| --------------------------- | ------ | -------------------------------------------------------------------------------------------- |
| `GET /healthz` | 不要 | `{ ok: true }` を返す。ロードバランサーや監視が使う |
| `PUT /repos/<名前>/objects/<sha256>` | 誰でも | 中身を置く。名前とハッシュが合わなければ断る。Worker が R2 に直接置き、DO は通らない |
| `GET /repos/<名前>/objects/<sha256>` | 誰でも | 中身を取る。読むたびにハッシュを確かめる。中身は変わらないので、長く持てるキャッシュの指定を付ける |
| `GET /repos/<名前>`         | 誰でも | WebSocket につなぐ（`Upgrade: websocket` が要り、ないと `426`）。名前は英数字と `._-` の 1〜128 文字で、`.` では始まらない |

リポジトリは最初の `init` で作られる。接続の上では JSON を送り、`{ type: 'reply', req, status, body }` が返る。`req` は送ったものと同じで、`status` は HTTP と同じ番号（`200` 成功、`202` 待ち、`400` 形の誤り、`403` 役割が足りない、`404` ない、`409` 断られた）。

| `type`          | 役割    | 中身                                                                                                                                       |
| --------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `init`          | admin   | `{ pointer, files: { path: hash } }` で最初の版とポインターを作る                                                                           |
| `pointers`      | 誰でも  | `{ tag? }`。ポインターの一覧（版・タグ・凍結）                                                                                             |
| `pointer`       | 誰でも  | `{ pointer }`                                                                                                                              |
| `createPointer` | admin   | `{ name, from }`。`from` はポインター名か版の番号                                                                                          |
| `move`          | admin   | `{ pointer, expect, to, approved? }`。条件が通った版にだけ動かせる。凍結中は `approved: true` が要る                                       |
| `tag`・`untag`  | admin   | `{ pointer, tag }`。`sys:` で始まるものは付けられない                                                                                      |
| `freeze`        | admin   | `{ pointer, paths?, borrow?: 'allow' \| 'reject', until? }`。`until` は ISO 8601 の時刻で、過ぎると alarm で自動で外れる                    |
| `unfreeze`      | admin   | `{ pointer }`。凍結を外し、待っている統合を順に流す                                                                                         |
| `condition`     | admin   | `{ pointer \| tag, check, remove? }`                                                                                                       |
| `version`       | 誰でも  | `{ version }`。版とその木。統合のときに `message` を付けていれば、それも返す                                                               |
| `tree`          | 誰でも  | `{ hash }`                                                                                                                                 |
| `log`           | 誰でも  | `{ after? }`。状態を変えた出来事の記録（TLA+ の仕様とのトレースの突き合わせに使う）                                                         |
| `open`          | agent   | `{ task }` でタスクを開く（リースを取る）                                                                                                  |
| `task`          | agent   | `{ task }`。持っている借用・待っている借用・待っている統合                                                                                 |
| `heartbeat`     | agent   | `{ task }`。リースを延ばす。借用・統合・返却でも延びる                                                                                     |
| `borrow`        | agent   | `{ task, targets: [{ pointer \| tag, region, base? }], kind?: 'mut' \| 'shared', wait? }`。全部取るか何も取らない。`wait: true` なら空くまで待つ（`202`） |
| `cancel`        | agent   | `{ task, wait }`。待っている借用を取り下げる                                                                                               |
| `release`       | agent   | `{ task, pointer? }` の借用を返す                                                                                                          |
| `integrate`     | agent   | `{ task, op, pointer, base, changes: { path: hash \| null }, message? }` か `{ task, op, parts: [...], message? }`（複数のポインターに 1 度に入れる）。`message` は 4096 文字までの説明で、新しい版に残る |
| `pending`       | checker | 待っている統合と、それぞれに足りない検査                                                                                                   |
| `check`         | checker | `{ tree, name, passed }`。待っている統合を流し直す                                                                                         |
| `approve`       | admin   | `{ pending }`。凍結中の統合を承認して通す                                                                                                  |
| `gc`            | admin   | `{ graceMs? }`。どこからも辿れない中身と木を消す（下の「掃除」）                                                                             |
| `destroy`       | admin   | `{ confirm: 'destroy' }`。リポジトリの状態（版・ポインター・借用・記録）と R2 の中身をすべて消し、つないでいる全員に `destroyed` を送り、送ってきた接続のほかはすべて切る |

### 借用

- `&mut` はポインターごとに排他で、パスの親子も重なりとみなす。行の範囲（`#L10-20`、1 から数えて両端を含む。`#L5-4` は 5 行目の前に挿す位置）は、同じ行を含むときだけ重なる。重なりの判定は Lean で証明したモデルと、全組み合わせで突き合わせてある
- 行の範囲は、借りたときの版（`base`）の行番号と、ポインターの今の版の行番号の 2 つを持つ。ポインターが進むたびに今の版の行番号を差分で動かし、範囲の内側が書き換えられたら取り消して `revoked`（`overwritten`）を送る。古い `base` から借りるときは、その範囲が今の版までに書き換えられていなければ写して借りる（書き換えられていれば `stale-base`）
- `&` は読んだ版のファイルのハッシュを記録し、ほかのタスクがそこを変えると `changed` を送る。そのまま統合しようとすると `dependency-changed` で断る
- バイナリ（先頭 8000 バイトに NUL を含む）、1 MiB を超えるもの、UTF-8 でないものは行で借りられず、ファイルごとに借りる
- タグで借りる（`{ tag: 'supported', region }`）と、そのタグが付いたすべてのポインターの同じ領域を、全部取るか何も取らないかで取る

### 接続

エージェントはタスクを開いたらそのまま接続を保ち、この上でハートビートを送り、借用を出し、統合し、通知を受ける。中身だけは `/objects` で並列に置いてから、ハッシュを `integrate` に渡す。接続はタスクごとでなくエージェントごとに 1 本でよく、通知はそのエージェントのすべての接続に届く。

届く通知（`type` の代わりに `event` を持つ）：

- `granted`：待っていた借用が取れた（`borrows` に今持っている借用）
- `refused`：待っている間に、借りようとした行が書き換えられた（`stale-base`）などで、取れなくなった
- `changed`：`&` で読んだものが変わった
- `revoked`：借用が取り消された（`why` は `expired`・`stalled`・`overwritten`）
- `settled`：待っていた統合の結果
- `frozen`・`unfrozen`：借用を持っているポインターが凍結された、または凍結が外れた

待ちの決まり：

- 待っている間は何も持たず、全部が空いた時点で全部を取る。持ったまま待つことはない
- 先着順。待っている借用と重なる領域は、あとから来た借用（待つものも待たないものも）に渡さない。持ち主が返すかリースが切れれば、待っているものはいつか取れる
- 待つと、待ちの輪（タスクが互いに相手の持つものか、先に並んでいるものを待つ）ができるときは、`deadlock` で断る。借用はそのまま残る
- 1 つのタスクが待てるのは 1 つまでで、待っている間はほかの借用を出せない（`waiting`）
- 行の範囲は、待ち始めたときの版の行番号で受け取り、取れたときの版に写して渡す。その間に範囲の内側が書き換えられたら `refused` になる
- `req` が同じ再送は、待っている間は `waiting` を、取れたあとは取れた結果を返す。つなぎ直しても同じ `req` で確かめられる。ほかのタスクが待つのに使っている `req` は `req-in-use` で断る

### 統合

- 1 回の統合の中で、すべての変更が `&mut` の範囲にあるか（行の範囲なら、`base` からの差分の hunk がすべて範囲の内側か）、`&` で読んだものが変わっていないか、条件の検査が通っているかを確かめ、ポインターを進めて、そのポインターでの借用を返す
- 行の範囲で借りた変更は、ポインターの最新の版に、借りた行だけを差し込む（`splice`）。ファイルごとに借りた変更は、`base` のあとにポインターでそのファイルが変わっていたら `stale-path` で断る
- `parts` に複数のポインターを並べると、すべてに入るかどれにも入らない（hotfix を main と release に同時に入れる）
- 条件の検査がまだなら `202` で待ちの列に入り、`checker` が結果を返すと流れる。落ちたら `check-failed` で断る
- 1 つのタスクが待たせておける統合は 1 つまでで、待っている間に別の `op` で統合すると `already-pending` で断る
- `op` が同じ再送は、最初の答えを返す。`op` はタスクごとに覚えるので、ほかのタスクが使った `op` は `op-in-use` で断る

### 凍結

- `sys:freeze` が付いている間は、凍結した範囲に触れる統合を断らず、順番を保って待たせる。外すと順に流す。凍結中でも、承認（`approve`）した統合と、範囲の外の統合は通る
- `borrow: 'reject'` にすると、凍結した範囲の新しい `&mut` も断る
- 凍結の間は、借用を持っていられる長さ（`MAX_BORROW_MS`）を数えない。ハートビートが途絶えたことによる回収は続ける

### 掃除

`gc` は、どの版からも、待っている統合からも辿れない木を消し、そのあと残った木と待っている統合の変更のどれからも指されていない中身を R2 から消す。置かれてから `graceMs`（既定は `GC_GRACE_MS`、なければ 24 時間）たっていない中身は消さない。置いたばかりでまだ統合していない中身を守るため。

検査に落ちた統合の木と中身は、待ちの列から外れたあとの `gc` で消える。猶予より長く統合せずに置いておいた中身が消えたときは、統合が `missing-object` で断られるので、置き直してから送り直す。

### 回収

- ハートビートが `LEASE_MS` 途絶えたタスクは（接続が切れただけでは取り消さない）、借用をすべて取り消し、待っている統合を `expired` で断る
- 借用は `MAX_BORROW_MS` を過ぎると `stalled` で取り消す
- どちらも、次に誰かがリポジトリに触れたときか、DO の alarm で行う

## 検証

- **Lean**（`proofs/Proofs/Region.lean`）：`covers` が反射的で推移的、`overlaps` が対称、同じパス・同じ 1 行を含む 2 つの領域は必ず重なる（重ならない `&mut` どうしは同じ行を決して持たない）、重なる領域の祖先も重なる、行番号の写しが書き換えられた行の内側を写さない。`test/lean-conformance.test.ts` が、40 通りのパスと 33 通りの行の範囲付きの領域のすべての組み合わせ、2952 通りの行番号の写しで、Blood の実装（WebAssembly）が同じ答えを返すことを確かめる
- **TLA+**（`spec/Borrow.tla`）：開く・借りる・待つ・取れる・取り下げる・返す（ポインターごと・すべて）・持ちすぎによる取り消し（借用ごと）・リース切れ・統合・統合の待ち（タスクごとに 1 つ）・承認・凍結・凍結の解除・ポインターの移動・承認つきの移動（凍結中のポインター）を状態遷移として書く
  - `Borrow.cfg`（タスク 2 つ・ポインター 2 つ・セル 1 つ）の不変条件：違うタスクが同じポインターの同じセルを同時に `&mut` で持たない／リースの切れたタスクは何も持たず何も待たない／待っている統合のタスクは生きている／タスクごとに待っている統合は 1 つまで／借用の待ちに輪がない。性質：ポインターの中身を変えるのはそのセルを持っていたタスクの統合かポインターの移動だけ／凍結中のポインターが変わるのは承認された統合か承認つきの移動だけ／凍結と解除は借用を変えない。セルを 2 つにすると状態が数百万を超え、手元で回しきれない
  - `Liveness.cfg`（タスク 2 つ・ポインター 1 つ・セル 2 つ）：凍結がいつかは外れ、持ちすぎた借用がいつかは取り消されるなら、待っている借用はいつか終わる（取れるか、取り下げるか、リースが切れる）。終わるときは、取れるなら頼んだとおりの領域が取れる

## 現時点の制限

- 統合の前にテストを流すのは外の `checker` の役目で、サーバーは結果を記録するだけ。browser-runtime の統合器のような、まとめてテストして落ちたら半分に分ける処理や、先行してテストを始める処理はまだない
- 追記するファイル（CHANGELOG）や再生成するファイルの特別な扱い、`lend`（借用の一部を貸す）、断片で取る `&` はまだない
- TLA+ の仕様は行番号の写しを持たず、行を「セル」として扱う。実装の記録（`/log`）を仕様と突き合わせるトレースの検証はまだない
- 行の差分は `blood/core/lines.blood` の Myers 差分（共通の先頭と末尾を除いてから取る）で、git の差分とは hunk の切り方が違うことがある。サーバーとコマンドが同じ実装を使うので、両者の間ではずれない
- Blood はまだ pre-alpha で、1.0 までは書き方が変わる。`blood/workspace.blood` で版を 0.0.23 に固定している
- 中身は版ごとにファイル全体を置く（gzip で縮めるだけ）。Git の packfile のように、似た中身を差分で詰めることはまだしない
- `gc` は手で呼ぶ。決まった間隔で自動で動かすことはまだしない
- VM に置いたサーバーは 1 台で動く。workerd にはバケットを共有して複数台で動くクラスターの仕組みがあるが、まだ試していない
- VM で使う workerd の機能のうち、R2 のバケットと DO のディスクへの保存は workerd が実験的（`--experimental`）としているもの。そのため `package.json` で workerd の版を固定している
- VM のバックアップは止めてから写す。動かしたまま写す仕組みはない
- Docker のイメージと systemd のユニットは、このリポジトリの検証（`bun run check`）では動かしていない
- Blood 版のコマンドは Ctrl-C を受け取らないので、`hold` や `push --wait` を止めたときの借用と待ちは、リースが切れるまで残る
- コマンドの `push` は、同じ行を変えた相手とのマージを手伝わない（断って、どの行かを示すだけ）。シンボリックリンクと、サーバーが受け付けないパス（`#` を含むものなど）は追わない
