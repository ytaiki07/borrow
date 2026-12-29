# borrow

English | [日本語](README.ja.md)

A borrow-based version control system for many agents changing the same repository in parallel. Instead of resolving conflicts at merge time, it prevents them before editing, the way Rust's borrows do.

**This is a research project.** Breaking changes are made at any time, and compatibility is not kept: a new version may not read repositories, working copies or messages of an older one.

The server is `dist/borrow.wasm` (a single WebAssembly module), written entirely in [Blood](https://github.com/anomalyco/blood). It carries no deployment setup: whoever uses it runs it in their own environment.

## Ideas

There are only three mechanisms, and everything else is built from them.

1. **Versions**: the hash of a tree (a map from path to content hash) and a parent version. Numbers increase within a repository
2. **Pointers**: a name mapped to a version. `main` and `release/1` are just names. A pointer moves only by an integration or a compare-and-swap move
3. **Borrows**: per-pointer `&mut` (exclusive) and `&` (a record of what was read) on regions (`src/a.ts`, `src/a.ts#L10-20`, a directory)

Pointers can carry tags, and conditions ("only advance to a tree that passed this check") attach to a pointer or a tag. Code freeze is the one built-in, expressed by the reserved tag `sys:freeze`.

Contents are stored per repository under `<repository>/<SHA-256>`, gzip-compressed when that makes them smaller. Files over 1 MiB are cut into content-defined chunks (16–256 KiB), as restic and borg do. A version names every file by the SHA-256 of its bytes, and a large file's list of chunks (its manifest) is kept under that name, so a large file changed a little stores only its changed chunks and a new manifest, and changing how files are cut renames nothing. A manifest is taken only when its chunks join into its name, each the size it says (`400` `manifest-mismatch` otherwise). The server holds one object at a time (8 MiB by default), so its memory use does not depend on file size. The command reads, sends, receives and writes a large file a few MiB at a time too: for a 200 MB file, `push` peaks at 53 MiB and `clone` at 21 MiB.

## Running the server

`bun run build:wasm` builds `dist/borrow.wasm`. The module asks its host for the following (all imports are `bh_*` in `env`; see `blood/host/host.blood`).

- **A clock** (`bh_now`) and **one SQLite database per repository** (`bh_sql`, `bh_take`). Operations on one repository run one at a time, in order
- **A bucket for contents** (`bh_io`, `bh_put`): something that lists by key prefix (R2, S3, a disk). It stores an encoding with each object (`gzip`, `manifest` or none) and returns it in listings. WebAssembly cannot wait, so each call is an *attempt*: when the module asks for content the host does not have yet (`-1`), the host rolls back that attempt's SQLite writes, fetches what was asked for and runs the same call again. Objects the module asks to store are stored before the commit, and before the host fetches anything else the same attempt asked for, since the attempt may read what it just stored. If a call answers 2 (broken), nothing commits; answer the message's `req` with an error so that its sender does not wait for ever. Besides `head`, `get`, `list` and `body`, the module asks for `digest` (`{ op: 'digest', keys }`) before it takes a manifest: the SHA-256 of the objects joined in order, read as a stream, and each one's size, as `{ sha256, sizes }` (or `{ unreadable: key }` for an object kept as a delta, or nothing when one is missing). The manifest is refused unless they join into its name
- **What to do afterwards** (`bh_effect`): replies, forwarding to a repository, sending to connections (to the sender, to an agent's connections, or to every connection with a role), closing, the next alarm time and deleting objects. These happen after the commit, in this order

The host calls `bw_fetch` (an HTTP request), `bw_admit` (whether to accept a WebSocket), `bw_message` (an incoming message), `bw_alarm` (a scheduled time has come) and `bw_init` (a repository was opened).

Call `bw_init` inside one transaction. The SQLite schema has a version (`schema` in `meta`), and each open applies the migrations a database lacks, in order, all or none, so a stop halfway leaves no half-migrated tables. A repository written with a newer schema than the module knows is refused rather than guessed at (replace `borrow.wasm` with a newer one).

`test/host/` (about 400 lines, used by the tests and not shipped) is an example host on workerd's Durable Objects and R2. To run borrow elsewhere, copy it and replace the parts.

- `main.ts`: passes HTTP requests to `bw_fetch` and forwards WebSocket requests to the repository
- `durable.ts`: one repository. It holds the SQLite database, the connections and the alarm, and calls `bw_init`, `bw_admit`, `bw_message` and `bw_alarm`
- A host should answer a client's WebSocket close frame (as `durable.ts` does in `webSocketClose`); the command waits up to 100 ms for that answer when it disconnects
- `host.ts`: rerunning attempts (`drive`), fetching what was asked for (`fulfil`), and what to do afterwards. It keeps the objects it read or stored lately (up to 16 MiB, so that it takes little of an isolate's memory) and answers `get` and `head` for them at once, without ending the attempt: an object's key is its content's hash, so a copy never goes out of date, and it is dropped when the object is deleted. With 20 agents this halved the time 200 tasks took, since every borrow and integration reads the file it changes

Stop reading a request body one byte past `MAX_OBJECT_BYTES` and pass that on (`bodyUpTo` in `main.ts`). Reading a body without `Content-Length` whole can use up memory.

Builds are also on [Releases](https://github.com/ytaiki07/borrow/releases): `borrow.wasm`, the command for Linux (x86_64, arm64) and macOS (arm64), and `SHA256SUMS`. Tags are not pushed by hand. Each time the checks pass on main, `.github/workflows/release.yml` runs semantic-release, which picks the next version from the commit messages and makes the tag and the release (see "Commit messages" under Development).

### Who is connecting

Clients name themselves on the WebSocket request, and that name is recorded in versions.

- `borrow-name`: the name (required; without it, `400` `name-required`)
- `borrow-role`: one of `agent`, `checker`, `admin` (`agent` if omitted; anything else is `400` `bad-role`)

The irreversible `destroy` is refused unless the `ALLOW_DESTROY` setting is `true`. The server has no TLS; add it in front of it.

### Settings

The host passes these to `bw_fetch` and the rest. Empty means the default; an invalid value makes every request, `/healthz` included, answer `500` `misconfigured`.

| Variable           | Default       | Meaning                                    |
| ------------------ | ------------- | ------------------------------------------ |
| `LEASE_MS`         | `30000`       | Length of a lease                          |
| `MAX_BORROW_MS`    | `3600000`     | How long a borrow may be held              |
| `GC_GRACE_MS`      | `86400000`    | How long `gc` leaves newly stored objects alone |
| `MAX_OBJECT_BYTES` | `8388608`     | Largest object (a chunk, a manifest, a file up to 1 MiB); larger is `413` |
| `GC_INTERVAL_MS`   | `86400000`    | How often a repository runs `gc` by itself (`0` turns it off) |
| `ALLOW_DESTROY`    | `false`       | Accept `destroy` only when `true` (otherwise `403` `destroy-disabled`) |
| `CONTENDED_IDLE_MS` | `0`          | How long a borrow others wait for may sit while its task only sends heartbeats, before it is revoked with `idle` (`0` turns it off) |

## Using the command (like git)

The local command `borrow` (`blood/cli`, a native executable) turns a local directory into a working copy. Get it from Releases, or build it into `dist/client/borrow` with `bun run build:cli`.

It names you by `BORROW_NAME`, or else your login name (`USER`). `init` and `verify` are sent as `admin`, everything else as `agent`. https and wss use Blood's TLS 1.3, but **Blood's TLS and cryptography have not been audited yet**. For a server signed by an in-house CA, give its PEM in `SSL_CERT_FILE`.

Unlike git, `push` borrows exactly the lines you changed as it integrates, in one step on the server. If someone else holds or changed the same lines, it is refused on the spot; if they changed other lines, the server splices your change into the current version even when you started from an older one.

```sh
borrow clone https://borrow.example.com/repos/app   # fetch main's current version into ./app
cd app
vim src/a.ts
borrow status
borrow diff
borrow push -m "fix a"                              # borrow the changed lines, integrate, and move up to the new version
borrow pull
```

To be protected before editing rather than at `push`, hold the lines first. `--background` returns at once, so an agent can hold, edit and push in one script; `--read` borrows what the change depends on, so the push is refused if someone changes it first:

```sh
borrow hold --background src/a.ts#L40-80            # nobody else can change these lines until you push
borrow hold --background --read src/api.ts          # a push is refused if someone changes api.ts first
vim src/a.ts
borrow push -m "use the new api"                    # ends both holds
```

| Command | What it does |
| --- | --- |
| `borrow init <repo-url> [-p <pointer>]` | Create a new repository from the current directory and make it a working copy |
| `borrow clone <repo-url> [<dir>] [-p <pointer>]` | Fetch a pointer's current version into a new directory |
| `borrow status` | Changes since your version (M, A, D), whether the pointer has moved on, and what this working copy holds |
| `borrow diff [<path>...]` | The changed lines |
| `borrow pull` | Bring the working copy to the pointer's latest version. A text file changed both here and on the server is merged, and lines both changed keep the server's version; any other file changed on both sides gets the server's version. Your file is kept under `.borrow/rejected/` and pull says what to make again (see below) |
| `borrow push [-m <message>] [--wait] [--no-symbols] [--rewrite '<from> => <to>']...` | Without `-m`, the message names the changed files. Borrow `&mut` only the changed lines of text files, and whole new, deleted or binary files, and integrate, in one step (`borrow: true`), so nothing is held while the contents upload; give the borrows back. Refused if another task holds them (with `--wait`, borrow first and wait). Also refused when a push since your version changed a name your change uses or declares (`symbols: true`, see "Checking names"); `--no-symbols` skips that. `--rewrite` (any number of times) says the push is a refactoring made of these rewrites, which the server applies again on the latest version and to calls others write meanwhile; without it the server works them out from the diff (see "Checking names"). A refused push keeps what `borrow hold` holds |
| `borrow hold <region>... [--read] [--wait] [--background]` | Borrow regions before editing and keep them. `--read` borrows `&` (others may still write; your `push` is refused with `dependency-changed` if they do). `--background` keeps them from a process in the background and returns once they are held, writing what it reports to `.borrow/hold.log` (Unix only). A `push` from the same working copy ends the hold; Ctrl-C gives them back at once |
| `borrow release` | Give back everything this working copy holds, and stop a hold in the background |
| `borrow restore <path>...` | Throw away local changes (new files are left alone) |
| `borrow log [-n <count>]` | The pointer's versions, newest first (`*` marks yours) |
| `borrow pointers` | List the pointers |
| `borrow switch [-c] <pointer>` | Move a working copy with no changes to another pointer's version. `-c` creates the pointer at this working copy's version (sent as `admin`) and moves to it, keeping local changes, like `git switch -c` |
| `borrow merge <pointer>` | Bring another pointer's changes into a working copy with no changes: a three-way merge against the newest version both share, left as local changes. The next push records the merge, so merging again brings only what is new |
| `borrow remote [set-url <url>]` | Show or change the repository URL |
| `borrow git-export [-m <message>] [--push <remote>/<branch>]` | Commit the version this working copy is at to Git in the same directory and tag it `borrow/<pointer>/v<N>`; `--push` sends both to a Git host (see "Working with Git") |
| `borrow verify [--repair]` | Check that the bucket still has every object and chunk the server's versions name (sent as `admin`). With `--repair`, send the missing ones again from the local copies of objects or the working copy's files |
| `borrow help [<command>]`, `borrow <command> --help` | Usage (all, or one command). `borrow --version` prints the version |

- A working copy keeps its state in `.borrow/`. `.git` and `.borrow` are not tracked. Paths with a `.git` or `.borrow` segment (any case) or a NUL are refused by the server with `bad-path` and never written by the command. Writing through a directory that is a symbolic link is refused too, so nothing is written outside the working copy. `.borrowignore` takes a simple form of `.gitignore` syntax (`*`, `**`, `?`, a trailing `/`, patterns with `/` anchored at the root, and `!` to take back what an earlier line left out). As in `.gitignore`, the last matching line decides, and nothing inside an ignored directory can be taken back. A working copy without `.borrowignore` reads `.gitignore` instead
- Which files are executable is kept in `.borrow-exec`, a tracked file listing their paths one to a line. The command keeps it up to date from the files' modes (so `chmod +x` shows as a change to it), and `clone`, `pull` and `switch` set the modes from it. Symbolic links are not tracked
- `.borrow/index.json` remembers each file's size, times, inode and hash, as git's index does, so `status`, `diff` and `push` read only the files that changed
- A `push` keeps the `op` it sent in `.borrow/push.json` until its outcome is known. If the answer is lost (a dropped connection, a stopped command), the next `push` asks the server what became of it first, so it never integrates twice
- If `push` is refused because the same lines changed, run `borrow pull`. It merges each text file you changed with the server's version: your changes to other lines stay, and where both of you changed the same lines the server's lines are kept, your whole file is saved under `.borrow/rejected/` (dropped once a push has the file), and it shows the lines to make again (it then exits with 1). No merge markers are written. Text files up to 32 MiB are merged, including those over 1 MiB that the server borrows only whole (so any change to them by someone else refuses your push). A file `pull` cannot merge (binary, over 32 MiB, added on both sides, or deleted on one side) gets the server's version, or goes when the server deleted it, and yours is kept under `.borrow/rejected/`; when the server deleted a file you changed, pull names the files it added in the same update, in case the file moved. `pull` never stops part way, so changes to other files always arrive

### Working with Git

borrow is the source of truth, and Git is a read-only mirror of it, so that pull requests, CI and editors that read Git still work. Agents change files only through borrow, and only borrow writes to the Git branch, so the two never disagree.

```sh
cd existing-git-checkout
borrow init https://borrow.example.com/repos/app    # its files become v1; .gitignore is used while there is no .borrowignore
# ... agents clone, hold, edit and push ...
borrow pull
borrow git-export --push origin/borrow              # commit the current version and push it with its tag
```

- Each export is one commit whose message ends with `Borrow-Pointer` and `Borrow-Version` trailers, and is tagged `borrow/<pointer>/v<N>`. `.borrow/` is kept out of Git through `.git/info/exclude`
- An export only moves Git forward. It is refused when the working copy has changes, when Git already has a newer version, or when the branch has commits that did not come from borrow since the last export. A change made in Git goes into borrow by hand (edit and `borrow push`), after which the branch is reset to the last export
- `--push` is a plain `git push`, so Git refuses it if the remote branch has moved. Protect that branch on the Git host so that only the account that runs `git-export` can push to it. Review on a pull request from that branch; fixes it asks for are made in borrow

## Many agents at once

Locking has a bad name for many agents: when agents take whole files, they spend their time waiting for each other. `sim/agents.sim.ts` measures this against the real server (`bun run sim`). 20 agents change one repository of 10 files, each made of 10 functions of 20 lines. A task picks a function, spends a fixed time working out its change and rewrites two of its lines; when the change cannot go in, the agent reads again and does the task over. Speed is the agents' total editing time divided by the time it took, so 20x would be no waiting at all.

| How agents borrow | Spread: any of the 10 files | Hot: half the tasks in 2 files |
| --- | --- | --- |
| Lines, at `push` (`borrow push`) | 9.8x, 22 tasks done over | 11.1x, 26 tasks done over |
| Lines, before editing (`borrow hold --background <file>#L..`) | **14.6x**, none done over | **12.3x**, 2 done over |
| Whole files, before editing | 6.1x | 3.2x |
| The whole repository, before editing | 1.0x | 1.0x |

Each task took 2 seconds to edit and each agent did 4. Taking whole files falls to about 3x when work gathers in a few files, close to the 2–3x reported for Cursor's experiment with 20 agents. Taking lines before editing keeps most of the parallelism and throws away no work, because two agents rarely want the same lines; borrowing them only at `push` never waits but redoes the tasks whose lines someone changed first. With 0.3 s tasks the server's own time shows (one repository runs one message at a time): lines at `push` reached 10.6x and lines before editing 9.9x, against 6.5x and 3.4x for whole files. Borrowing the lines in the integration itself (`borrow: true`, what `borrow push` does) rather than in a message before it redoes a third fewer tasks (20 agents, 0.3 s tasks, averaged over 4 runs: 31 to 21 spread, 70 to 47 hot), since a clash is refused only once the change it clashed with is in, and the retry reads it. These are simulated agents with random, independent tasks: real agents choose what to change, and changes that conflict in meaning (an API changed in another file) still need checks or `hold --read`.

`sim/semantic.sim.ts` measures what that leaves out: changes that no longer fit together. Each function declares a version of its parameters (`export function s3_7(a, v1) {`), and some of its lines call API functions with the parameters they expect. Most tasks rewrite two lines of a function to call API functions with the parameters the agent sees; the rest change an API function's parameters and every call to it, in every file (a refactoring). A call that names parameters its function no longer has is broken: the text merged cleanly, the code does not fit. 20 agents, 8 tasks of 0.3 s each, averaged over 3 runs, tasks spread over the 10 files:

| How agents work | 10% of tasks refactor | 2% refactor |
| --- | --- | --- |
| Text merge, lines borrowed in the integration (`borrow push --no-symbols`) | 10.4x, 34.0 broken calls | 12.8x, 3.3 broken |
| Lines held before editing (`borrow hold`) | 4.3x, 7.7 broken | 7.8x, 1.7 broken |
| Everything merged, as a CRDT would (nothing refused) | 12.5x, 25.7 broken, and 12.7 edits interleaved on lines someone else changed | 14.3x, 2.3 broken, 6.0 interleaved |
| Checked by names (`borrow push`) | 6.5x, none broken | 9.6x, none broken |
| Checked by names, refactorings reserving the name they change (`watch` with `write: true`) | 8.6x, none broken | 10.3x, none broken |
| Checked by names, refactorings sending their rewrites (`borrow push --rewrite`) | **11.2x, none broken** | **12.6x, none broken** |

A plain `borrow push`, which leaves the server to work the rewrite out from the refactoring's diff, does as well as sending it: 11.2x and none broken (10%), 13.1x and none (2%), in runs where text merge gave 9.9x with 28.7 broken and 12.4x with 4.7.

With half the tasks in 2 files: text merge 9.3x and 28.3 broken, rewrites 10.4x and none (10%); 11.5x and 1.7 broken against 10.6x and none (2%). Holding lines falls behind because a refactoring holds lines in every file and others wait for it, and `hold --read` on the files that declare what a change calls (2.1x, 288 tasks done over) is refused by any change to those files. Checking by names alone refuses the calls made at the same time as a refactoring, or the refactoring itself, and they are done again; reserving the name sends the short changes after the long one. Sending the rewrites refuses neither: the server applies the refactoring again on the latest version and to the calls made meanwhile, so fewer tasks are done over than with text merge (10.3 against 13.7) and none is broken.

What it costs (`sim/cost.sim.ts`, the server's CPU time per integration on the tests' host; `sim/push.sim.ts` and `sim/memory.sim.ts` for the command), main against this:

| | main | checked by names |
| --- | --- | --- |
| `borrow push` by 1 agent, by 10 at once | 11 ms, 76 ms | 10 ms, 77 ms |
| 2 lines of a 2,000-line file | 9.2 ms | 9.6 ms |
| 20 agents at once, 2 lines each | 18.1 ms | 16.6 ms |
| 1 line of a 770 KiB file | 60 ms | 61 ms |
| A tenth of the lines of a 770 KiB file | 13.4 s | 1.9 s |
| Half the lines of a 195 KiB file | 4.9 s | 1.7 s |
| From a base 500 versions old | 5.5 ms | 5.5 ms |
| Server memory after all of these | 217 MiB | 214 MiB with a pause between the large diffs, 267 MiB without (garbage not yet collected) |
| Command's memory, clone and push of 2,000 files | 11 MiB | 11 MiB |

The large diffs are faster because a borrow of many line ranges of one file now reads, counts and diffs the file once rather than once per range. Footprints take about 200 bytes per version; `gc` drops those older than its grace period, and an integration checked by names from a base older than that is refused with `old-base`. The agents are still simulated, and a real refactoring also misses calls for other reasons, so tests stay needed; what the check removes is the breakage that comes only from working at the same time.

## API

HTTP carries only file contents; everything else is messages on a WebSocket to the repository. You name yourself once when connecting; reading and writing contents needs no name.

| HTTP | What it does |
| --- | --- |
| `GET /healthz` | Answers `{ ok: true }` |
| `PUT /repos/<name>/objects/<sha256>` | Store an object. Refused if the hash does not match. A manifest is refused with `409` `missing-chunk` until every chunk it names is stored. A delta (`\0borrow-delta 1\n<base sha256> 1\n`, then `C <start> <length>\n` to copy bytes of the base and `I <length>\n<bytes>` to insert) goes under the hash of the file it rebuilds; `409` `missing-base` when the base is not stored |
| `HEAD /repos/<name>/objects/<sha256>` | `200` if stored, `404` if not (the command uses this to skip chunks the server has) |
| `GET /repos/<name>/objects/<sha256>` | Fetch an object, checked against its hash on every read. A manifest comes back as it is; fetch its chunks in order and join them |
| `POST /repos/<name>/objects/have` | Body: hashes, one per line (up to 500). Answers `{ missing: [...] }` |
| `POST /repos/<name>/objects/get` | Body: hashes, one per line (up to 256). Answers the objects framed as `<sha256> <size>\n` and the bytes, as many as fit in `MAX_OBJECT_BYTES` (at least one); ask again for the rest. Objects the server lacks are left out |
| `POST /repos/<name>/objects/put` | Body: up to 256 framed objects, `MAX_OBJECT_BYTES` in all. Every one is checked before any is stored; a manifest's chunks may come in the same batch. The command sends and fetches through these three |
| `GET /repos/<name>` | Connect a WebSocket (needs `borrow-name`; without `Upgrade: websocket`, `426`). Names are 1–128 letters, digits and `._-`, not starting with `.` |

A repository is created by its first `init`. On the connection you send JSON and get `{ type: 'reply', req, status, body }` back. `status` uses HTTP numbers (`200` done, `202` waiting, `400` malformed, `403` role not enough, `404` not found, `409` refused).

| `type`          | Role    | Contents                                                                                                                                   |
| --------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `init`          | admin   | `{ pointer, files: { path: hash } }` creates the first version and the pointer                                                             |
| `pointers`      | anyone  | `{ tag? }`. The pointers (version, tags, freeze)                                                                                           |
| `pointer`       | anyone  | `{ pointer }`                                                                                                                              |
| `createPointer` | admin   | `{ name, from }`. `from` is a pointer name or a version number                                                                             |
| `move`          | admin   | `{ pointer, expect, to, approved? }`. Only to a version whose conditions passed. During a freeze, needs `approved: true`                   |
| `tag`, `untag`  | admin   | `{ pointer, tag }`. Tags starting with `sys:` cannot be set                                                                                |
| `freeze`        | admin   | `{ pointer, paths?, borrow?: 'allow' \| 'reject', until? }`. `until` is an ISO 8601 time, after which an alarm lifts the freeze             |
| `unfreeze`      | admin   | `{ pointer }`. Lift the freeze and run the waiting integrations in order                                                                   |
| `condition`     | admin   | `{ pointer \| tag, check, remove? }`                                                                                                       |
| `version`       | anyone  | `{ version }`. The version and its tree, and the `message` if the integration gave one                                                     |
| `tree`          | anyone  | `{ hash }`                                                                                                                                 |
| `log`           | anyone  | `{ after?, limit? }`. Up to 1000 entries at a time; pass the last `seq` as `after` for more. The record of what changed state (used to check traces against the TLA+ spec) |
| `open`          | agent   | `{ task }` opens a task (takes a lease)                                                                                                    |
| `task`          | agent   | `{ task }`. Borrows held, borrows waiting, integrations waiting                                                                            |
| `heartbeat`     | agent   | `{ task }`. Extends the lease. Borrowing, integrating and releasing extend it too                                                          |
| `borrow`        | agent   | `{ task, targets: [{ pointer \| tag, region, base? }], kind?: 'mut' \| 'shared', wait? }`. All or nothing. With `wait: true`, wait until free (`202`). Answers the task's borrows and `at`: for each pointer, the version it was granted on and each borrowed path's hash there (`{ main: { version, files: { path: hash \| null } } }`, null for a directory or a file not there yet), so the agent can read what to edit without asking for the pointer and the version again |
| `cancel`        | agent   | `{ task, wait }`. Withdraw a waiting borrow                                                                                                |
| `release`       | agent   | `{ task, pointer? }`. Give the borrows back                                                                                                |
| `integrate`     | agent   | `{ task, op, pointer, base, changes: { path: hash \| null }, message? }` or `{ task, op, parts: [...], message? }` (into several pointers at once). `message` is a description of up to 4096 characters, kept in the new version. With `borrow: true`, it borrows what it changes first (see "Integrating") |
| `watch`         | agent   | `{ task, pointer, base, names }`. Hear `symbol-changed` (`{ task, pointer, version, symbols }`) when an integration writes one of the names, until the task integrates into the pointer or gives its borrows back. Answers `{ watching, changed }`, where `changed` lists the versions after `base` that already wrote them. Holds nothing and refuses no one |
| `withdraw`      | agent   | `{ task, op }`. Withdraw your own task's waiting integration (settled as `rejected` `withdrawn`; the borrows stay) |
| `outcome`       | agent   | `{ task, op }`. What became of your integration `op`: its settled outcome, `queued` while it waits, or `404` `no-such-op` if the server never took it. The command asks this when a push's answer was lost |
| `pending`       | checker | The waiting integrations, in order, and the checks each still lacks: for its trees now (`trees`, `needs`) and for the trees it will have once those before it go in (`ahead`, `needsAhead`) |
| `check`         | checker | `{ tree, name, passed }`. Runs the waiting integrations again                                                                              |
| `approve`       | admin   | `{ pending }`. Approve an integration waiting on a freeze                                                                                  |
| `verify`        | admin   | The objects that versions, trees and waiting integrations name, and the chunks of the manifests among them, that the bucket lacks: `{ objects, chunks, missing: [{ hash, file }] }`. `file` is the file the object belongs to (for a chunk, the large file's manifest), for whoever has it to send again |
| `gc`            | admin   | `{ graceMs? }`. Delete objects and trees nothing reaches (see "Cleaning up")                                                               |
| `destroy`       | admin   | `{ confirm: 'destroy' }`. Only when `ALLOW_DESTROY` is `true`. Deletes all of the repository's state (versions, pointers, borrows, log) and contents, sends `destroyed` to everyone connected, and closes every connection but the sender's |

### Borrowing

- `&mut` is exclusive per pointer, and a path overlaps its parents and children. Line ranges (`#L10-20`, counted from 1, both ends included; `#L5-4` is the position before line 5) overlap only when they share a line. The overlap rules are checked against a model proven in Lean, over every combination
- A line range keeps two sets of line numbers: those of the version it was borrowed at (`base`) and those of the pointer's current version. Each time the pointer moves, the current numbers follow the diff; if lines inside the range are rewritten, the borrow is revoked with `revoked` (`overwritten`). Borrowing from an older `base` maps the range forward when its lines have not been rewritten since (otherwise `stale-base`)
- `&` records the hash of the file as read; when another task changes it, you get `changed`, and integrating anyway is refused with `dependency-changed`
- Binary files (a NUL in the first 8000 bytes), files over 1 MiB and files that are not UTF-8 cannot be borrowed by lines, only whole
- Borrowing by tag (`{ tag: 'supported', region }`) takes the same region on every pointer with that tag, all or nothing

### Connections

An agent keeps its connection open once its task is open, and sends heartbeats, borrows, integrates and receives notices on it. Only contents go through `/objects`, in parallel, before their hashes go to `integrate`. One connection per agent is enough (not per task); notices reach all of the agent's connections.

Notices (with `event` instead of `type`):

- `granted`: a waiting borrow was granted (`borrows` lists what is now held, and `at` what it was granted on, as `borrow` answers)
- `refused`: a waiting borrow can no longer be granted, for instance because the lines it asked for were rewritten (`stale-base`)
- `contended`: someone else wants a borrow you hold, sent when they start waiting for it or are refused as `busy`. `{ task, pointer, region, waiting, since, until, in }`, where `waiting` counts the waits it holds up and `since` is when the oldest of them began. With `CONTENDED_IDLE_MS` set and a wait held up, `until` is when the borrow is taken back if the task does nothing but heartbeats, and `in` is how long that is from now (milliseconds). An agent that holds lines while it thinks can push early or release. The `task` message answers the same for each of the task's borrows under `contended`, and `borrow status` shows it
- `changed`: something read with `&` changed
- `revoked`: a borrow was revoked (`why` is `expired`, `stalled`, `idle` or `overwritten`)
- `settled`: the outcome of a waiting integration
- `frozen`, `unfrozen`: a pointer you hold borrows on was frozen or unfrozen
- `checks-needed` (to every `checker` connection): an integration started waiting for checks, or its trees changed because another integration landed first. `{ pending, task, trees, needs, ahead, needsAhead }`, where `needs` lists the missing checks per pointer and `ahead` the trees it will have once the integrations waiting before it go in. A checker can start its jobs from this instead of polling `pending`

Rules for waiting:

- A waiting borrow holds nothing and takes everything at once when all of it is free; nothing is held while waiting
- First come, first served. A region that overlaps a waiting borrow is not given to later borrows (waiting or not). Only the lines a task does not hold yet take part: a task widening its own borrow (holding `L1-1`, asking for `L1-2`) is not queued behind waits for `L1-1`, which cannot go before it anyway. As long as holders give back or their leases run out, waiting borrows are eventually granted
- If waiting would make a cycle (tasks waiting on what each other holds or is queued for), the borrow is refused with `deadlock`, and existing borrows stay
- A task can wait for one borrow at a time, and cannot ask for others while it waits (`waiting`)
- A wait is granted in the pointer's version at that moment (`base` is that version). Line ranges are given in the line numbers of the version when waiting began and follow the diff to it; lines rewritten inside them in between widen the range to what replaced them, since the agent has not edited yet and reads that version first. A whole file is granted as it is now. Only a file deleted in between makes the wait `refused`
- A resend with the same `req` answers `waiting` while waiting and the grant afterwards, also after reconnecting. A `req` that another task is waiting with is refused with `req-in-use`

### Integrating

- In one integration, the server checks that every change lies inside a `&mut` (for line ranges, that every hunk of the diff from `base` is inside the range), that nothing read with `&` changed, and that the conditions' checks passed; then it advances the pointer and gives back the task's borrows on it
- With `borrow: true`, the integration first borrows `&mut` what it changes, as `borrow push` would (each hunk of the diff from `base` for a text file, the whole path for any other change), all or nothing and without waiting, then integrates, in one step. It is refused as a borrow would be: `busy` when another task holds or waits first for any of it, `stale-base` when the lines were rewritten since `base`. Nothing is held between borrowing and integrating, so no one else is refused as `busy` while the contents upload, and a refusal comes only once the change that clashed has gone in, so a retry reads it. If the integration is refused, it gives back what it borrowed and keeps the task's other borrows. In spec/Borrow.tla this is a Borrow followed at once by an Integrate
- A change borrowed by lines is spliced into the pointer's latest version, only the borrowed lines (`splice`). A change borrowed by file is refused with `stale-path` if the pointer changed that file after `base`
- Several pointers in `parts` all take the change or none do (a hotfix into main and release at once)
- If checks are still missing, the integration waits in the queue (`202`) and goes through when a `checker` reports. A failed check is refused with `check-failed`
- Checks are tied to the tree that would become the version. If another integration lands while one waits, the waiting one is planned again on the new version, its tree changes, and the earlier result no longer counts: only a tree that passed its checks is ever integrated
- To spare that wait, the server works out ahead of time, in queue order, the tree each waiting integration will have once those before it go in (`ahead`: A, A+B, A+B+C) and tells checkers. A checker can test them all at once; when the first passes and goes in, the next one's tree is the one worked out ahead, its pass is already there, and it goes in at once. If one ahead is refused or withdrawn, those after it are worked out again
- A task can have one integration waiting; integrating with another `op` meanwhile is refused with `already-pending`
- A resend with the same `op` answers the first outcome. `op`s are remembered per task, so one another task used is refused with `op-in-use`

### Checking names

Borrows keep two changes off the same lines; they do not notice when one change breaks what another relies on (a function's parameters changed in one file, a new call with the old ones added in another), and text merges, git's included, let both in. So every integration also gets a *footprint*, worked out by the server from the diff between its `base` and what it sends, with no help from the agent (`blood/server/footprint.blood`):

- it **reads** the names used on the lines it adds;
- it **writes** the names declared on the lines it adds or removes: a line that starts with `function`, `class`, `interface`, `type`, `enum`, `struct`, `trait`, `def`, `fn`, `func`, `const`, `let`, `var` and the like (after `export`, `pub`, `async` and other modifiers), or, indented, `def`, `fn`, `func` or `function` (methods). A dotted name (`fn Outcome.rejected`) declares its last part. A local `const` inside a body is not a declaration

An integration sent with `symbols: true` (as `borrow push` does) is refused with `symbol-changed` when a version integrated into the pointer after its `base` wrote a name it reads or writes, or read a name it writes. This is the validation of optimistic concurrency control with read and write sets, on names rather than rows, and it is checked in both orders: a new call to `total` is refused if `total`'s declaration changed after your version, and changing `total`'s declaration is refused if a call to it was added after your version. The detail names the version and the names (`{ pointer, version, symbols }`), so the agent knows what to read again. The footprint of every integration is kept (`footprints`), with or without `symbols`, so that later ones can be checked against it.

Names are matched as words, in any language, without parsing. A word that only looks like a name (a comment that mentions `total`) costs a retry; a declaration the rules do not recognize is not checked. Files that cannot be borrowed by lines (binary, over 1 MiB) add nothing. Changing only a function's body is not a change to its name.

A refactoring can say what it does as literal rewrites, `rewrites: [{ from: "total(items)", to: "total(items, 0)" }]` (`borrow push --rewrite 'total(items) => total(items, 0)'`). The server then treats it as an operation it can apply again rather than a fixed set of lines, as operational transformation does for edits:

- the lines of the refactoring that the rewrites alone make (each hunk's new lines are its old lines rewritten) are taken out of what it sends and made again on the pointer's version, so a call line someone changed meanwhile takes the rewrite instead of refusing the refactoring as `stale-base`;
- the rewrites are applied to the files changed since its base, so calls in the old form added meanwhile take the new one;
- a later integration from a base before the refactoring that clashes with it only on names its rewrites cover has the rewrites applied to what it changes, instead of being refused.

A push that sends no rewrites gets them worked out from its own diff (unless it sends `infer: false`): for each name whose declaration it changes, if every call line of that name it changed has its call (the name and its brackets) changed into the same new form, that change is the rewrite (`total(items)` to `total(items, 0)`). Calls changed in different ways, or a declaration changed with no call, give no rewrite, and the push is checked as before. So an agent refactoring with an ordinary `borrow push` gets the same as `--rewrite`.

A clash is settled this way only when, after rewriting, every use of the clashing names on the lines added meanwhile is in a new form (`to`) and no old form (`from`) is left; otherwise it is refused with `symbol-changed` as before. The lines the rewrites change are borrowed for the integration like the rest of it (`busy` if another task holds them). A rewrite whose `to` contains its `from` is refused (`bad-rewrite`), so applying rewrites always ends.

`watch` lets an agent hear about such a change while it works rather than at `push`: it names the functions its change will call, and gets `symbol-changed` as soon as another integration writes one, so it can read again before it finishes.

### Freezes

- While `sys:freeze` is set, integrations that touch the frozen regions are not refused but wait, in order, and run in order once it is lifted. Approved integrations (`approve`) and those outside the regions still go through during a freeze
- With `borrow: 'reject'`, new `&mut` borrows of the frozen regions are refused too
- Time during a freeze does not count toward `MAX_BORROW_MS`, and borrows on a frozen pointer are not revoked as `idle`. Reclaiming after missed heartbeats goes on

### Cleaning up

`gc` deletes trees that no version and no waiting integration reaches, then deletes from the bucket the objects that no remaining tree and no waiting integration's changes point to. Objects stored less than `graceMs` ago (default `GC_GRACE_MS`, else 24 hours) are kept, to protect contents stored but not yet integrated.

It also drops the footprints of versions integrated before the grace period (see "Checking names"), except those a waiting integration may still be checked against.

Each repository runs `gc` by itself, by alarm, `GC_INTERVAL_MS` (1 day by default) after the last one. You can also send `gc` by hand.

The tree and contents of an integration that failed its checks go in the next `gc` after it leaves the queue. If contents stored longer than the grace period without being integrated are deleted, the integration is refused with `missing-object`; store them again and resend.

### Reclaiming

- A task whose heartbeats stop for `LEASE_MS` (a dropped connection alone does not count) loses all its borrows, and its waiting integration is refused with `expired`
- A borrow held past `MAX_BORROW_MS` is revoked with `stalled`
- With `CONTENDED_IDLE_MS` set, a borrow that a wait is held up by is revoked with `idle` once its task has sent nothing but heartbeats for that long. The time counts from the latest of the task's last `borrow`, `integrate` or `release`, the borrow's start, and the start of the oldest wait it holds up, so the holder always has the whole time after hearing `contended`. Heartbeats keep an agent's task alive while it thinks; this keeps a stuck one from holding others up until `MAX_BORROW_MS`. An agent that thinks longer than this while holding lines others want loses them, so set it well above how long your agents usually take
- All of these happen the next time anyone touches the repository, or by alarm

## Development

| Where | What |
| --- | --- |
| `blood/server/` | The server (HTTP and settings, the object store, versions, trees and pointers, borrows and waits, integration, freezes) |
| `blood/core/` | Region rules and line diffs, shared by the server and the command |
| `blood/host/`, `blood/wasm/` | What the module asks of its host (imports) and what it offers (`bw_*`, and `bc_*`: the core's line and region calculations, including `bc_merge3`, the merge `pull` does, for hosts and clients that cannot run the command) |
| `blood/cli/` | The local command |
| `proofs/` | Lean 4 proofs |
| `spec/` | TLA+ specifications |
| `test/`, `e2e/` | Tests (`test/host/` is the tests' host, not shipped) |

Tools come from [mise](https://mise.jdx.dev/) (`mise.toml`): `mise install` gets Bun, Node and Java, and `mise run setup` gets what mise has no plugins for, Blood in `~/.blood`, Lean (through elan) in `~/.elan` and the TLA+ tools in `~/.local/opt/tlaplus`. Building WebAssembly also needs Clang 16 or later and `wasm-ld` from the system. `bun install` installs workerd. CI installs the tools the same way.

```sh
mise install
mise run setup
mise run check
```

- `bun run build`: builds `dist/borrow.wasm` and `dist/client/borrow`
- `bun run test`: runs the tests both inside workerd in vitest and against a network server
- `bun run test:blood`, `bun run test:cli`: only the Blood tests, or only the command's tests (`BORROW_CLI` points them at another executable)
- `bun run check:proofs`: builds the Lean proofs, regenerates the tables of the proven model and compares them with the Blood implementation
- `bun run check:spec`: runs TLC on `Borrow.cfg` (safety) and `Liveness.cfg` (liveness)
- `bun run check`: type checks, tests, proofs and specs together. GitHub Actions (`.github/workflows/check.yml`) runs it on every push and pull request

### Commit messages

Versions follow from [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/). A pull request whose commits do not follow it fails the checks.

- `fix: …`: a fix. The next version raises the third number, like `0.1.1`
- `feat: …`: something added. Raises the second number, like `0.2.0`
- `feat!: …`, or `BREAKING CHANGE: …` in the body: breaks compatibility. Raises the first number, like `1.0.0`
- `docs:`, `test:`, `ci:`, `refactor:`, `chore:` and the like: no new version

A scope is fine too (`fix(cli): …`). The released command answers its version to `borrow --version`.

## Verification

- **Lean** (`proofs/Proofs/Region.lean`): `covers` is reflexive and transitive, `overlaps` is symmetric, two regions that contain the same path and the same line always overlap (non-overlapping `&mut` borrows never share a line), ancestors of overlapping regions overlap, and the line-number mapping never maps the inside of rewritten lines. `test/lean-conformance.test.ts` checks that the Blood implementation (WebAssembly) gives the same answers for every combination of 40 paths and 33 line-range regions, and for 2952 line-number mappings
- **Lean** (`proofs/Proofs/Chunks.lean`): the chunk cuts join back into the original data, no chunk is empty or over the maximum, and none but the last is shorter than the minimum. `test/lean-conformance.test.ts` checks that the Blood implementation gives the same cuts in 112 cases: 8 size settings, 0–1000 bytes, before and after a one-byte change
- **TLA+** (`spec/Store.tla`, `Store.cfg`): storing chunks and manifests, versions naming them, dropping them, the grace period passing and `gc`, as state transitions; checks that the manifests that versions and waiting integrations name, and their chunks, always remain, and that a stored manifest never lacks a chunk
- **TLA+** (`spec/Names.tla`, `Names-*.cfg`): integrations checked by names, at the level of names: a program of declarations (with the version of their parameters) and call slots, body tasks that keep writing calls for ever, and refactors that change a name's parameters and its calls; text conflicts per line, footprints, `symbol-changed`, reservations and rewrites applied again on the latest version (lifted lines, others' rewrites on what a late change writes, refusal when an old form is left). Properties: every call fits its declaration (`Fits`), a body that integrates leaves its call (`BodyLands`), reservations are held only by refactors with work left, and every refactor eventually lands however often bodies integrate (`RefactorsLand`, under weak fairness). With reservations (1.0 million states) and with rewrites (4.1 million), with one refactor, and with two refactors of the same name, all hold. Two runs must fail, and do: a text merge lets a broken call in within 5 steps (`Names-text.cfg`), and checking names alone can refuse a refactoring for ever while bodies keep calling the name (`Names-names.cfg`). Rewrites worked out from the diff are the model's rewrites; the parsing of lines into names is not modelled
- **TLA+** (`spec/Borrow.tla`): opening, borrowing, waiting, granting, withdrawing, giving back (per pointer and all), revoking for holding too long (per borrow), lease expiry, integrating, waiting integrations (one per task), approval, withdrawing an integration, freezing, unfreezing, moving a pointer and an approved move (of a frozen pointer), as state transitions
  - `Borrow.cfg` (2 tasks, 2 pointers, 1 cell) invariants: different tasks never hold `&mut` on the same cell of the same pointer at once; a task whose lease ran out holds and waits for nothing; the task of a waiting integration is alive; at most one waiting integration per task; waits for borrows have no cycle. Properties: only an integration by the task that held a cell, or a pointer move, changes a pointer's contents; a frozen pointer changes only by an approved integration or an approved move; freezing and unfreezing do not change borrows. With 2 cells the states run into the millions, too many to check locally
  - `Liveness.cfg` (2 tasks, 1 pointer, 2 cells): if freezes are eventually lifted and borrows held too long are eventually revoked, every waiting borrow eventually ends (granted, withdrawn or by lease expiry), and when granted, it grants exactly the region asked for
- **Trace check** (`test/trace.ts`): after every test run in workerd, replays the log of each repository used and checks the safety properties of `Borrow.cfg` (no two tasks hold overlapping `&mut` at once; a task whose lease ran out holds and waits for nothing; at most one waiting borrow and one waiting integration per task; only an integration by the holder or a move changes a pointer's contents; during a freeze, only approved integrations). The log records line-number mappings too, so line-range overlaps are checked with the mapped numbers

## Current limits

- borrow is young: the first commit was on 2026-12-25, and it has been written by one person with Claude. Blood, the language it is written in, was first released on 2026-12-22 and keeps no compatibility before 1.0, and its TLS and cryptography have not been audited. Until this changes, use it where a mistake costs little
- Running tests before integration is the job of an outside `checker`; the server only records results. Testing in batches and splitting a failing batch in half is not there yet (the trees worked out ahead let a checker test the queue at once, one tree per integration)
- Two tasks that append to the end of the same file (a CHANGELOG entry) or insert above the same line (an import) both get in, where git refuses with a conflict: each borrows an insertion position (`CHANGELOG.md#L3-2`), positions share no line, and the later one goes after the earlier. What is missing is choosing the order of such entries, noticing appends that conflict in meaning (two entries for the same release), and special handling for generated files. There is no `lend` (lending part of a borrow), and no `&` taken in fragments
- The TLA+ spec has no line-number mapping and treats lines as "cells". The implementation's log is checked not by TLC but by `test/trace.ts`, against the spec's safety properties (see "Verification")
- Line diffs are Myers diffs in `blood/core/lines.blood` (after removing the common head and tail and the lines only one side has, as git's xdiff does), falling back to patience diff's unique lines when they differ in more than 1,024 places, and may cut hunks differently from git. The server and the command share the implementation, so they never disagree with each other
- An integration looks up each new object in the bucket once. On Workers' free plan, which allows 1,000 requests to Cloudflare services per invocation, a push of about 1,000 new files or more may be refused; the paid plan allows 10,000 by default
- Blood is still pre-alpha and its syntax will change before 1.0. `blood/workspace.blood` pins version 0.0.23
- A file up to 1 MiB that the command changed a little goes as a delta from the version it had (as git's packfiles keep most objects), when that is less than half its size; the server rebuilds it, checks it against its name and keeps chains at most 16 deep. On this repository's own history, 300 edits take 220 KiB as deltas instead of 1,243 KiB gzip-compressed whole. Reading a file kept as a delta reads its bases too. A version's tree (path to hash) is split into nodes of about 64 files, ended where a path's hash says (as a prolly tree is), so versions share the nodes they did not change: with 8,000 files, a version that changes one file adds 17 KB rather than 725 KB, and reading a version takes 14 ms (measured on the tests' host)
- Checking by names reads declarations by their first words, in any language, without a parser: names that only look alike cost a retry (`--no-symbols` skips the check), declarations it does not recognize go unchecked, and names are not told apart by module. A change to a function's body is not checked, only to its declaration. Reservations (`watch` with `write: true`) last until the task integrates, gives its borrows back or loses its lease
- Where two agents changed the same lines, `pull` keeps the server's lines and leaves the other edit to be made again by hand; it does not merge them itself. The command does not track symbolic links or paths the server does not accept (such as ones containing `#`)

## License

[MIT](LICENSE). borrow is a research project, so breaking changes are made at any time and compatibility is not kept (see the top of this file).
