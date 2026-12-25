# borrow

多数のエージェントが同じリポジトリを並列に変更するための、借用ベースの VCS。競合をマージのときに解くのではなく、Rust の借用のように編集の前に防ぐ。Cloudflare Workers の上で動き、リポジトリごとに 1 つの Durable Object（DO）が借用マネージャーになる。

browser-runtime の `packages/borrow` を一般化したもの。作業領域（サンドボックス）からは切り離してあり、エージェントはどこで作業してもよい。サーバーが持つのは版・ポインター・借用・統合の待ちの列だけ。

## 構成

| 場所       | 中身                                                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/`     | Worker（認証と振り分け、`index.ts`）と DO（`repo.ts`）。DO の SQLite に版・ポインター・タグ・凍結・条件・借用・待ちの列・記録を置く        |
| `core/`    | MoonBit で書いた純粋な計算：領域の判定（`region.mbt`）と行の差分・行番号の写し・`splice`（`lines.mbt`）。JS に出して Worker から呼ぶ       |
| `proofs/`  | Lean 4 の証明。領域の判定と行番号の写しの性質を証明し、証明済みのモデルの答えを `test/lean-vectors.json` に書き出す                         |
| `spec/`    | TLA+ の仕様。借用・統合・凍結・ポインターの移動・リース切れを状態遷移として書き、TLC で検査する                                             |
| `test/`    | 境界値と、受け付けてはいけない入力・状態だけを確かめる（workerd の中で動く）                                                               |
| `e2e/`     | 正常系をすべて確かめる（workerd の中で、Worker の WebSocket の接続と `/objects` から）。`e2e/timing/` はリースと時間に関わるもので、短い期限で別に動かす          |

- 中身（ファイルの内容）は R2 に内容ハッシュ（SHA-256）で置き、DO はハッシュしか持たない。版はファイルのパスからハッシュへの表（木）で、木もハッシュで指す
- DO は 1 つの ID につき世界で 1 つしか動かないので、マネージャーが 2 つになることはない（browser-runtime のリースと fencing token は要らない）。DO の中の操作は 1 つずつ順に行い、書き込みは `transactionSync` でまとめる

## セットアップ

MoonBit は `~/.moon`、Lean は `~/.elan`、Java と TLA+ の道具は `~/.local/opt` に置く。どれも PATH になくてよい（スクリプトが見つける）。

```sh
curl -fsSL https://cli.moonbitlang.com/install/unix.sh | MOON_HOME=$HOME/.moon bash
curl -fsSL -o jdk.tar.gz https://api.adoptium.net/v3/binary/latest/21/ga/linux/x64/jdk/hotspot/normal/eclipse
tar xzf jdk.tar.gz -C ~/.local/opt && ln -sfn "$(ls -d ~/.local/opt/jdk-21* | head -1 | xargs basename)" ~/.local/opt/jdk
mkdir -p ~/.local/opt/tlaplus && curl -fsSL -o ~/.local/opt/tlaplus/tla2tools.jar https://github.com/tlaplus/tlaplus/releases/latest/download/tla2tools.jar

bun install
bun run test
```

- `bun run test`：MoonBit をビルドし、unit・e2e・e2e-timing を流す
- `bun run check:proofs`：Lean の証明をビルドし、表を作り直し（コミット済みの表と食い違えば失敗）、MoonBit の実装と突き合わせる
- `bun run check:spec`：TLC で仕様の安全性（`Borrow.cfg`）と活性（`Liveness.cfg`）を検査する
- `bun run check`：型検査・テスト・証明・仕様をまとめて行う
- `bun run deploy`：Cloudflare にデプロイする（`wrangler login` と R2 のバケット `borrow-objects` が要る）

トークンは Worker の secret `TOKENS` に JSON で置く。キーがトークン、値が役割と名前。

```sh
bunx wrangler r2 bucket create borrow-objects
echo '{"<agent-token>":{"role":"agent","name":"agent-1"},"<ci-token>":{"role":"checker","name":"ci"},"<admin-token>":{"role":"admin","name":"admin"}}' | bunx wrangler secret put TOKENS
```

役割は 3 つ。`agent` はタスクを開いて借用し統合する。`checker` は統合を待っている木を取ってきて検査の結果を返す。`admin` はそれに加えて、初期化・ポインター・タグ・凍結・条件・承認を扱う。リースの長さ（`LEASE_MS`、既定 30 秒）と借用を持っていられる長さ（`MAX_BORROW_MS`、既定 1 時間）は環境変数で変えられる。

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
| `PUT /objects/<sha256>`     | 誰でも | 中身を置く。名前とハッシュが合わなければ断る。Worker が R2 に直接置き、DO は通らない           |
| `GET /objects/<sha256>`     | 誰でも | 中身を取る。読むたびにハッシュを確かめる                                                     |
| `GET /repos/<名前>`         | 誰でも | WebSocket につなぐ（`Upgrade: websocket` が要り、ないと `426`）。名前は英数字と `._-`          |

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
| `version`       | 誰でも  | `{ version }`。版とその木                                                                                                                  |
| `tree`          | 誰でも  | `{ hash }`                                                                                                                                 |
| `log`           | 誰でも  | `{ after? }`。状態を変えた出来事の記録（TLA+ の仕様とのトレースの突き合わせに使う）                                                         |
| `open`          | agent   | `{ task }` でタスクを開く（リースを取る）                                                                                                  |
| `task`          | agent   | `{ task }`。持っている借用・待っている借用・待っている統合                                                                                 |
| `heartbeat`     | agent   | `{ task }`。リースを延ばす。借用・統合・返却でも延びる                                                                                     |
| `borrow`        | agent   | `{ task, targets: [{ pointer \| tag, region, base? }], kind?: 'mut' \| 'shared', wait? }`。全部取るか何も取らない。`wait: true` なら空くまで待つ（`202`） |
| `cancel`        | agent   | `{ task, wait }`。待っている借用を取り下げる                                                                                               |
| `release`       | agent   | `{ task, pointer? }` の借用を返す                                                                                                          |
| `integrate`     | agent   | `{ task, op, pointer, base, changes: { path: hash \| null } }` か `{ task, op, parts: [...] }`（複数のポインターに 1 度に入れる）            |
| `pending`       | checker | 待っている統合と、それぞれに足りない検査                                                                                                   |
| `check`         | checker | `{ tree, name, passed }`。待っている統合を流し直す                                                                                         |
| `approve`       | admin   | `{ pending }`。凍結中の統合を承認して通す                                                                                                  |
| `destroy`       | admin   | `{ confirm: 'destroy' }`。リポジトリの状態（版・ポインター・借用・記録）をすべて消し、つないでいる全員に `destroyed` を送り、送ってきた接続のほかはすべて切る。R2 の中身は全リポジトリで共有しているので消さない |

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
- `req` が同じ再送は、待っている間は `waiting` を、取れたあとは取れた結果を返す。つなぎ直しても同じ `req` で確かめられる

### 統合

- 1 回の統合の中で、すべての変更が `&mut` の範囲にあるか（行の範囲なら、`base` からの差分の hunk がすべて範囲の内側か）、`&` で読んだものが変わっていないか、条件の検査が通っているかを確かめ、ポインターを進めて、そのポインターでの借用を返す
- 行の範囲で借りた変更は、ポインターの最新の版に、借りた行だけを差し込む（`splice`）。ファイルごとに借りた変更は、`base` のあとにポインターでそのファイルが変わっていたら `stale-path` で断る
- `parts` に複数のポインターを並べると、すべてに入るかどれにも入らない（hotfix を main と release に同時に入れる）
- 条件の検査がまだなら `202` で待ちの列に入り、`checker` が結果を返すと流れる。落ちたら `check-failed` で断る
- `op` が同じ再送は、最初の答えを返す

### 凍結

- `sys:freeze` が付いている間は、凍結した範囲に触れる統合を断らず、順番を保って待たせる。外すと順に流す。凍結中でも、承認（`approve`）した統合と、範囲の外の統合は通る
- `borrow: 'reject'` にすると、凍結した範囲の新しい `&mut` も断る
- 凍結の間は、借用を持っていられる長さ（`MAX_BORROW_MS`）を数えない。ハートビートが途絶えたことによる回収は続ける

### 回収

- ハートビートが `LEASE_MS` 途絶えたタスクは（接続が切れただけでは取り消さない）、借用をすべて取り消し、待っている統合を `expired` で断る
- 借用は `MAX_BORROW_MS` を過ぎると `stalled` で取り消す
- どちらも、次に誰かがリポジトリに触れたときか、DO の alarm で行う

## 検証

- **Lean**（`proofs/Proofs/Region.lean`）：`covers` が反射的で推移的、`overlaps` が対称、同じパス・同じ 1 行を含む 2 つの領域は必ず重なる（重ならない `&mut` どうしは同じ行を決して持たない）、重なる領域の祖先も重なる、行番号の写しが書き換えられた行の内側を写さない。`test/lean-conformance.test.ts` が、40 通りのパスと 33 通りの行の範囲付きの領域のすべての組み合わせ、2952 通りの行番号の写しで、MoonBit の実装が同じ答えを返すことを確かめる
- **TLA+**（`spec/Borrow.tla`）：開く・借りる・待つ・取れる・取り下げる・返す・持ちすぎによる取り消し・リース切れ・統合・統合の待ち・承認・凍結・凍結の解除・ポインターの移動を状態遷移として書く
  - `Borrow.cfg`（タスク 2 つ・ポインター 2 つ・セル 2 つ）の不変条件：違うタスクが同じポインターの同じセルを同時に `&mut` で持たない／リースの切れたタスクは何も持たず何も待たない／待っている統合のタスクは生きている／借用の待ちに輪がない。性質：ポインターの中身を変えるのはそのセルを持っていたタスクの統合かポインターの移動だけ／凍結中のポインターが変わるのは承認された統合だけ／凍結と解除は借用を変えない
  - `Liveness.cfg`（タスク 3 つ・ポインター 1 つ・セル 2 つ）：凍結がいつかは外れ、持ちすぎた借用がいつかは取り消されるなら、待っている借用はいつか終わる（取れるか、取り下げるか、リースが切れる）

## 現時点の制限

- 統合の前にテストを流すのは外の `checker` の役目で、サーバーは結果を記録するだけ。browser-runtime の統合器のような、まとめてテストして落ちたら半分に分ける処理や、先行してテストを始める処理はまだない
- 追記するファイル（CHANGELOG）や再生成するファイルの特別な扱い、`lend`（借用の一部を貸す）、断片で取る `&` はまだない
- TLA+ の仕様は行番号の写しを持たず、行を「セル」として扱う。実装の記録（`/log`）を仕様と突き合わせるトレースの検証はまだない
- 行の差分は MoonBit の標準の Myers 差分で、git の差分とは hunk の切り方が違うことがある
