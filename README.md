# borrow

多数のエージェントが同じリポジトリを並列に変更するための、借用ベースの VCS。競合をマージのときに解くのではなく、Rust の借用のように編集の前に防ぐ。

サーバーは `dist/borrow.wasm`（WebAssembly のモジュール 1 つ）で、全部 [Blood](https://github.com/anomalyco/blood) で書いてある。デプロイの設定は持たないので、使う人が自分の環境に置く。

## 考え方

仕組みは 3 つだけで、運用はその組み合わせで作る。

1. **版**：木（パスから中身のハッシュへの表）のハッシュと、親の版を持つ。番号はリポジトリの中で増えていく
2. **ポインター**：名前から版への対応。`main` も `release/1` もただの名前。動かすのは統合か、compare-and-swap の移動だけ
3. **借用**：ポインターごとの領域（`src/a.ts`、`src/a.ts#L10-20`、ディレクトリ）への `&mut`（排他）と `&`（読んだことの記録）

ポインターにはタグを付けられ、条件（「この検査が通った木にしか進めない」）はポインターかタグに結び付ける。凍結（code freeze）だけは組み込みで、予約したタグ `sys:freeze` で表す。

中身はリポジトリごとに `<リポジトリ>/<SHA-256>` で置き、gzip で縮むときだけ縮める。

## サーバーを置く

`bun run build:wasm` で `dist/borrow.wasm` ができる。モジュールは実行環境に次のものを求める（import はすべて `env` の `bh_*`、詳しくは `blood/host/host.blood`）。

- **時計**（`bh_now`）と、**リポジトリごとの SQLite**（`bh_sql`・`bh_take`）。1 つのリポジトリの操作は 1 つずつ順に流す
- **中身の置き場**（`bh_io`・`bh_put`）：キーの頭で一覧できるもの（R2・S3・ディスクなど）。WebAssembly からは待てないので、1 回の呼び出しは「試み」になる。まだ持っていない中身を求められたら（`-1`）、その試みの SQLite への書き込みを巻き戻し、求められたものを取ってきて同じ呼び出しをやり直す。置いてと頼まれた中身は、コミットの前に置く
- **終わったあとにすること**（`bh_effect`）：応答・リポジトリへの転送・接続への送信・切断・次の alarm の時刻・中身の削除。コミットしてから、この順に行う

呼ぶのは `bw_fetch`（HTTP の要求）、`bw_admit`（WebSocket を受け入れてよいか）、`bw_message`（届いたメッセージ）、`bw_alarm`（決めた時刻が来た）、`bw_init`（リポジトリを開いたとき）。

テストが使う `test/host/`（約 400 行、配るものではない）が、これを workerd の Durable Object と R2 で満たした例になる。自分の環境に置くときは、ここを写して置き換えるとよい。

- `main.ts`：HTTP の要求を `bw_fetch` に渡し、WebSocket の要求をリポジトリに転送する
- `durable.ts`：1 つのリポジトリ。SQLite・接続・alarm を持ち、`bw_init`・`bw_admit`・`bw_message`・`bw_alarm` を呼ぶ
- `host.ts`：試みのやり直し（`drive`）、求められた中身を取ってくるところ（`fulfil`）、終わったあとにすること

ビルドしたものは [Releases](https://github.com/ytaiki07/borrow/releases) にも置く（`v` で始まるタグを打つと `.github/workflows/release.yml` が作る）。`borrow.wasm` と、Linux（x86_64・arm64）と macOS（arm64）のコマンド、`SHA256SUMS`。

### 誰がつないでいるか

git のサーバーと同じく、サーバーは誰も認証しない。つなぐ人は WebSocket の要求で名乗るだけで、その名前が版に記録される。

- `borrow-name`：名前（必須。ないと `400` の `name-required`）
- `borrow-role`：`agent`・`checker`・`admin` のどれか（省くと `agent`、ほかは `400` の `bad-role`）

役割も名乗るだけなので、サーバーに届く人は誰でも `admin` として振る舞える（`destroy` も含む）。**誰が届くかは、置く人が前段（リバースプロキシ・VPN・ネットワークの制限など）で決める。** TLS もサーバーは持たないので、同じところで付ける。

前段が人を確かめて、誰かをヘッダーで渡す（`X-Forwarded-User` など）なら、設定の `NAME_HEADER` にそのヘッダーの名前を入れる。サーバーは名前をそのヘッダーからだけ取り、`borrow-name` は見なくなるので、版に残る名前を偽れない。役割も前段が決めるなら `ROLE_HEADER` も入れる（入れなければ役割は `borrow-role` で名乗るまま）。どちらも、前段が受け取った要求にある同じヘッダーを消してから付ける前提。

### 設定

実行環境が `bw_fetch` などに渡す。空なら既定で、おかしな値のときは `/healthz` を含むすべての要求に `500` の `misconfigured` を返す。

| 変数               | 既定        | 意味                                       |
| ------------------ | ----------- | ------------------------------------------ |
| `LEASE_MS`         | `30000`     | リースの長さ                               |
| `MAX_BORROW_MS`    | `3600000`   | 借用を持っていられる長さ                   |
| `GC_GRACE_MS`      | `86400000`  | `gc` が置いたばかりの中身を消さない猶予    |
| `MAX_OBJECT_BYTES` | `104857600` | 1 つの中身の大きさの上限（超えると `413`） |
| `GC_INTERVAL_MS`   | `86400000`  | リポジトリが自分で `gc` を流す間隔（`0` で止める） |
| `NAME_HEADER`      | `borrow-name` | 名前を取るヘッダー（前段が付けるもの）     |
| `ROLE_HEADER`      | `borrow-role` | 役割を取るヘッダー（前段が付けるもの）     |

## コマンドで使う（git のように）

手元用のコマンド `borrow`（`blood/cli`、ネイティブの実行ファイル）で、手元のディレクトリを作業コピーにする。Releases から取るか、`bun run build:cli` で `dist/client/borrow` に作る。

名前は `BORROW_NAME`、なければログイン名（`USER`）で名乗る。`init` は `admin`、ほかは `agent` として送る。前段が自分の資格情報を求めるときは、git の `http.extraHeader` と同じく `BORROW_EXTRA_HEADER`（`Name: value`）に入れると、すべての要求に付けて送る。https と wss には Blood の TLS 1.3 を使うが、**Blood の TLS と暗号はまだ監査されていない**。社内の CA で署名したサーバーには、`SSL_CERT_FILE` にその PEM を渡す。

git と違って、`push` のときに自分が変えた行だけを借りてから統合する。同じ行をほかの人が変えていればその場で断られ、違う行なら古い版から変えたものでもサーバーが今の版に差し込む。

```sh
borrow clone https://borrow.example.com/repos/app   # main の今の版を ./app に取ってくる
cd app
vim src/a.ts
borrow status
borrow diff
borrow push -m "a を直す"                            # 変えた行を借りて統合し、手元を新しい版にそろえる
borrow pull
```

| コマンド | 中身 |
| --- | --- |
| `borrow init <リポジトリの URL> [-p <ポインター>]` | 今のディレクトリの中身で新しいリポジトリを作り、作業コピーにする |
| `borrow clone <リポジトリの URL> [<ディレクトリ>] [-p <ポインター>]` | ポインターの今の版を新しいディレクトリに取ってくる |
| `borrow status` | 手元の版からの変更（M・A・D）と、ポインターが進んでいるか |
| `borrow diff [<パス>...]` | 変更した行 |
| `borrow pull` | ポインターの最新の版に手元をそろえる。手元でもサーバーでも変わったファイルがあれば、何も書き換えずに断る |
| `borrow push [-m <メッセージ>] [--wait]` | テキストは変えた行だけを、新しいファイル・消したファイル・バイナリはファイルごとに `&mut` で借り、統合して返す。ほかのタスクが持っていれば断る（`--wait` なら待つ） |
| `borrow hold <領域>... [--wait]` | 編集の前に領域を借りて持ち続ける。同じ作業コピーの `push` が統合すると終わり、Ctrl-C で止めるとすぐ返す |
| `borrow restore <パス>...` | 手元の変更を捨てる（新しく作ったファイルは触らない） |
| `borrow log [-n <数>]` | ポインターの版を新しい順に（`*` が手元の版） |
| `borrow pointers` | ポインターの一覧 |
| `borrow switch <ポインター>` | 変更のない作業コピーを別のポインターの版にする |
| `borrow remote [set-url <URL>]` | リポジトリの URL を見る・変える |

- 作業コピーの状態は `.borrow/` に置く。`.git` と `.borrow` は追わない。`.borrowignore` には `.gitignore` の簡単な書き方（`*`・`**`・`?`、末尾の `/`、`/` を含むものは根から）が使える。否定（`!`）はまだない
- 同じ行を変えていて `push` が断られたら、変更を控えて `borrow restore <パス>`、`borrow pull` して変え直す。マージの印は入れない

## API

HTTP で受けるのはファイルの中身だけで、それ以外はすべてリポジトリへの WebSocket の上のメッセージで行う。名乗るのはつなぐときに 1 回だけで、中身の読み書きには名乗らなくてよい。

| HTTP | 中身 |
| --- | --- |
| `GET /healthz` | `{ ok: true }` を返す |
| `PUT /repos/<名前>/objects/<sha256>` | 中身を置く。ハッシュが合わなければ断る |
| `GET /repos/<名前>/objects/<sha256>` | 中身を取る。読むたびにハッシュを確かめる |
| `GET /repos/<名前>` | WebSocket につなぐ（`borrow-name` が要る。`Upgrade: websocket` がないと `426`）。名前は英数字と `._-` の 1〜128 文字で、`.` では始まらない |

リポジトリは最初の `init` で作られる。接続の上では JSON を送り、`{ type: 'reply', req, status, body }` が返る。`status` は HTTP と同じ番号（`200` 成功、`202` 待ち、`400` 形の誤り、`403` 役割が足りない、`404` ない、`409` 断られた）。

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
| `destroy`       | admin   | `{ confirm: 'destroy' }`。リポジトリの状態（版・ポインター・借用・記録）と中身をすべて消し、つないでいる全員に `destroyed` を送り、送ってきた接続のほかはすべて切る |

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

`gc` は、どの版からも、待っている統合からも辿れない木を消し、そのあと残った木と待っている統合の変更のどれからも指されていない中身を置き場から消す。置かれてから `graceMs`（既定は `GC_GRACE_MS`、なければ 24 時間）たっていない中身は消さない。置いたばかりでまだ統合していない中身を守るため。

各リポジトリは、最後の `gc` から `GC_INTERVAL_MS`（既定は 1 日）たつと、alarm で自分で `gc` を流す。手で `gc` を送ってもよい。

検査に落ちた統合の木と中身は、待ちの列から外れたあとの `gc` で消える。猶予より長く統合せずに置いておいた中身が消えたときは、統合が `missing-object` で断られるので、置き直してから送り直す。

### 回収

- ハートビートが `LEASE_MS` 途絶えたタスクは（接続が切れただけでは取り消さない）、借用をすべて取り消し、待っている統合を `expired` で断る
- 借用は `MAX_BORROW_MS` を過ぎると `stalled` で取り消す
- どちらも、次に誰かがリポジトリに触れたときか、alarm で行う

## 開発

| 場所 | 中身 |
| --- | --- |
| `blood/server/` | サーバー（HTTP の口と設定・中身のストア・版と木とポインター・借用と待ち・統合・凍結） |
| `blood/core/` | 領域の判定と行の差分。サーバーとコマンドが同じものを使う |
| `blood/host/`・`blood/wasm/` | 実行環境に求めるもの（import）と、外に出す口（`bw_*`、テスト用の `bc_*`） |
| `blood/cli/` | 手元用のコマンド |
| `proofs/` | Lean 4 の証明 |
| `spec/` | TLA+ の仕様 |
| `test/`・`e2e/` | テスト（`test/host/` はテスト用の実行環境で、配るものではない） |

Blood は `~/.blood`、Lean は `~/.elan`、Java と TLA+ の道具は `~/.local/opt` に置く（PATH になくてよい）。WebAssembly を作るには Clang 16 以上と `wasm-ld` も要る。workerd は `bun install` で入る。

```sh
curl -fsSLO https://github.com/anomalyco/blood/raw/HEAD/tools/install/install.sh && sh install.sh --version 0.0.23
curl -fsSL -o jdk.tar.gz https://api.adoptium.net/v3/binary/latest/21/ga/linux/x64/jdk/hotspot/normal/eclipse
tar xzf jdk.tar.gz -C ~/.local/opt && ln -sfn "$(ls -d ~/.local/opt/jdk-21* | head -1 | xargs basename)" ~/.local/opt/jdk
mkdir -p ~/.local/opt/tlaplus && curl -fsSL -o ~/.local/opt/tlaplus/tla2tools.jar https://github.com/tlaplus/tlaplus/releases/latest/download/tla2tools.jar

bun install
bun run check
```

- `bun run build`：`dist/borrow.wasm` と `dist/client/borrow` を作る
- `bun run test`：vitest の中の workerd と、ネットワークのサーバーの両方でテストを流す
- `bun run test:blood`・`bun run test:cli`：Blood のテストと、コマンドのテストだけ（`BORROW_CLI` でほかの実行ファイルにも使える）
- `bun run check:proofs`：Lean の証明をビルドし、証明済みのモデルの表を作り直して Blood の実装と突き合わせる
- `bun run check:spec`：TLC で `Borrow.cfg`（安全性）と `Liveness.cfg`（活性）を検査する
- `bun run check`：型検査・テスト・証明・仕様をまとめて行う。GitHub Actions（`.github/workflows/check.yml`）が push と pull request のたびに流す

## 検証

- **Lean**（`proofs/Proofs/Region.lean`）：`covers` が反射的で推移的、`overlaps` が対称、同じパス・同じ 1 行を含む 2 つの領域は必ず重なる（重ならない `&mut` どうしは同じ行を決して持たない）、重なる領域の祖先も重なる、行番号の写しが書き換えられた行の内側を写さない。`test/lean-conformance.test.ts` が、40 通りのパスと 33 通りの行の範囲付きの領域のすべての組み合わせ、2952 通りの行番号の写しで、Blood の実装（WebAssembly）が同じ答えを返すことを確かめる
- **TLA+**（`spec/Borrow.tla`）：開く・借りる・待つ・取れる・取り下げる・返す（ポインターごと・すべて）・持ちすぎによる取り消し（借用ごと）・リース切れ・統合・統合の待ち（タスクごとに 1 つ）・承認・凍結・凍結の解除・ポインターの移動・承認つきの移動（凍結中のポインター）を状態遷移として書く
  - `Borrow.cfg`（タスク 2 つ・ポインター 2 つ・セル 1 つ）の不変条件：違うタスクが同じポインターの同じセルを同時に `&mut` で持たない／リースの切れたタスクは何も持たず何も待たない／待っている統合のタスクは生きている／タスクごとに待っている統合は 1 つまで／借用の待ちに輪がない。性質：ポインターの中身を変えるのはそのセルを持っていたタスクの統合かポインターの移動だけ／凍結中のポインターが変わるのは承認された統合か承認つきの移動だけ／凍結と解除は借用を変えない。セルを 2 つにすると状態が数百万を超え、手元で回しきれない
  - `Liveness.cfg`（タスク 2 つ・ポインター 1 つ・セル 2 つ）：凍結がいつかは外れ、持ちすぎた借用がいつかは取り消されるなら、待っている借用はいつか終わる（取れるか、取り下げるか、リースが切れる）。終わるときは、取れるなら頼んだとおりの領域が取れる
- **記録の検査**（`test/trace.ts`）：workerd で流すテストのたびに、使ったリポジトリの記録（`log`）を頭から再生し、`Borrow.cfg` の安全性の性質（違うタスクが重なる `&mut` を同時に持たない、リースの切れたタスクは何も持たず何も待たない、タスクごとに待つ借用と待つ統合は 1 つまで、ポインターの中身を変えるのは持っていたタスクの統合か移動だけ、凍結中は承認された統合だけ）を確かめる。行番号の写しも記録に残すので、行の範囲の重なりも写したあとの番号で確かめる

## 現時点の制限

- 統合の前にテストを流すのは外の `checker` の役目で、サーバーは結果を記録するだけ。まとめてテストして落ちたら半分に分ける処理や、先行してテストを始める処理はまだない
- 追記するファイル（CHANGELOG）や再生成するファイルの特別な扱い、`lend`（借用の一部を貸す）、断片で取る `&` はまだない
- TLA+ の仕様は行番号の写しを持たず、行を「セル」として扱う。実装の記録は TLC ではなく、`test/trace.ts` が仕様の安全性の性質で確かめる（下の「検証」）
- 行の差分は `blood/core/lines.blood` の Myers 差分（共通の先頭と末尾を除いてから取る）で、git の差分とは hunk の切り方が違うことがある。サーバーとコマンドが同じ実装を使うので、両者の間ではずれない
- Blood はまだ pre-alpha で、1.0 までは書き方が変わる。`blood/workspace.blood` で版を 0.0.23 に固定している
- 中身は版ごとにファイル全体を置く（gzip で縮めるだけ）。Git の packfile のように、似た中身を差分で詰めることはまだしない
- 検査や凍結で待っている `push` を Ctrl-C で止めても、待っている統合は取り下げられない（取り下げる操作がない）。リースが切れたときに断られる
- コマンドの `push` は、同じ行を変えた相手とのマージを手伝わない（断って、どの行かを示すだけ）。シンボリックリンクと、サーバーが受け付けないパス（`#` を含むものなど）は追わない
