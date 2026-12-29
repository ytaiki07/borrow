# borrow

English | [日本語](README.ja.md)

A version control system for many agents changing the same repository in parallel. Nobody locks anything: the server checks each change as it goes in, by the lines it changed and by the names it uses and declares, and refuses only what no longer fits, before it reaches the pointer. A refactoring that others' new code still calls the old way is carried across to that code instead of breaking it. The name comes from the first design, which borrowed lines before editing as Rust borrows values; that is gone since version 4 (see "Many agents at once" for why).

**This is a research project.** Breaking changes are made at any time, and compatibility is not kept: a new version may not read repositories, working copies or messages of an older one.

The server is `dist/borrow.wasm` (a single WebAssembly module), written entirely in [Blood](https://github.com/anomalyco/blood). It carries no deployment setup: whoever uses it runs it in their own environment.

## Ideas

There are only three mechanisms, and everything else is built from them.

1. **Versions**: the hash of a tree (a map from path to content hash) and a parent version. Numbers increase within a repository
2. **Pointers**: a name mapped to a version. `main` and `release/1` are just names. A pointer moves only by an integration or a compare-and-swap move
3. **Checked integrations**: a change names the version it was made on (its base). The server takes it only when the lines it changed are still the same on the pointer, and no name it uses or declares was changed since (see "Checking names"), and then splices it into the pointer's latest version, so what others changed elsewhere stays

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
- `host.ts`: rerunning attempts (`drive`), fetching what was asked for (`fulfil`), and what to do afterwards. It keeps the objects it read or stored lately (up to 16 MiB, so that it takes little of an isolate's memory) and answers `get` and `head` for them at once, without ending the attempt: an object's key is its content's hash, so a copy never goes out of date, and it is dropped when the object is deleted. With 20 agents this halved the time 200 tasks took, since every integration reads the file it changes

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
| `WATCH_MS`         | `600000`      | How long a `watch` lasts unless its task sends it again |
| `GC_GRACE_MS`      | `86400000`    | How long `gc` leaves newly stored objects alone |
| `MAX_OBJECT_BYTES` | `8388608`     | Largest object (a chunk, a manifest, a file up to 1 MiB); larger is `413` |
| `GC_INTERVAL_MS`   | `86400000`    | How often a repository runs `gc` by itself (`0` turns it off) |
| `ALLOW_DESTROY`    | `false`       | Accept `destroy` only when `true` (otherwise `403` `destroy-disabled`) |

## Using the command (like git)

The local command `borrow` (`blood/cli`, a native executable) turns a local directory into a working copy. Get it from Releases, or build it into `dist/client/borrow` with `bun run build:cli`.

It names you by `BORROW_NAME`, or else your login name (`USER`). `init` and `verify` are sent as `admin`, everything else as `agent`. https and wss use Blood's TLS 1.3, but **Blood's TLS and cryptography have not been audited yet**. For a server signed by an in-house CA, give its PEM in `SSL_CERT_FILE`.

Unlike git, `push` sends exactly the lines you changed, and the server takes them in one step. If someone else changed the same lines since your version, it is refused on the spot; if they changed other lines, the server splices your change into the current version even when you started from an older one. Nothing is held while you edit, so nobody waits for you and you wait for nobody.

```sh
borrow clone https://borrow.example.com/repos/app   # fetch main's current version into ./app
cd app
vim src/a.ts
borrow status
borrow diff
borrow push -m "fix a"                              # integrate the changed lines and move up to the new version
borrow pull
```

| Command | What it does |
| --- | --- |
| `borrow init <repo-url> [-p <pointer>]` | Create a new repository from the current directory and make it a working copy |
| `borrow clone <repo-url> [<dir>] [-p <pointer>]` | Fetch a pointer's current version into a new directory |
| `borrow status` | Changes since your version (M, A, D), and whether the pointer has moved on |
| `borrow diff [<path>...]` | The changed lines |
| `borrow pull` | Bring the working copy to the pointer's latest version. A text file changed both here and on the server is merged, and lines both changed keep the server's version; any other file changed on both sides gets the server's version. Your file is kept under `.borrow/rejected/` and pull says what to make again (see below) |
| `borrow push [-m <message>] [--no-symbols] [--rewrite '<from> => <to>']...` | Without `-m`, the message names the changed files. Integrate the changed lines of text files, and whole new, deleted or binary files, in one step. Refused when someone changed the same lines (or the same whole file) since your version, and when a push since your version changed a name your change uses or declares (`symbols: true`, see "Checking names"); `--no-symbols` skips the names. `--rewrite` (any number of times) says the push is a refactoring made of these rewrites, which the server applies again on the latest version and to calls others write meanwhile; without it the server works them out from the diff (see "Checking names"). While required checks or a freeze hold the push, Ctrl-C withdraws it |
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
- If `push` is refused because the same lines changed (`stale-base`), run `borrow pull`. It merges each text file you changed with the server's version: your changes to other lines stay, and where both of you changed the same lines the server's lines are kept, your whole file is saved under `.borrow/rejected/` (dropped once a push has the file), and it shows the lines to make again (it then exits with 1). No merge markers are written. Text files up to 32 MiB are merged, including those over 1 MiB that the server takes only whole (so any change to them by someone else refuses your push). A file `pull` cannot merge (binary, over 32 MiB, added on both sides, or deleted on one side) gets the server's version, or goes when the server deleted it, and yours is kept under `.borrow/rejected/`; when the server deleted a file you changed, pull names the files it added in the same update, in case the file moved. `pull` never stops part way, so changes to other files always arrive

### Working with Git

borrow is the source of truth, and Git is a read-only mirror of it, so that pull requests, CI and editors that read Git still work. Agents change files only through borrow, and only borrow writes to the Git branch, so the two never disagree.

```sh
cd existing-git-checkout
borrow init https://borrow.example.com/repos/app    # its files become v1; .gitignore is used while there is no .borrowignore
# ... agents clone, edit and push ...
borrow pull
borrow git-export --push origin/borrow              # commit the current version and push it with its tag
```

- Each export is one commit whose message ends with `Borrow-Pointer` and `Borrow-Version` trailers, and is tagged `borrow/<pointer>/v<N>`. `.borrow/` is kept out of Git through `.git/info/exclude`
- An export only moves Git forward. It is refused when the working copy has changes, when Git already has a newer version, or when the branch has commits that did not come from borrow since the last export. A change made in Git goes into borrow by hand (edit and `borrow push`), after which the branch is reset to the last export
- `--push` is a plain `git push`, so Git refuses it if the remote branch has moved. Protect that branch on the Git host so that only the account that runs `git-export` can push to it. Review on a pull request from that branch; fixes it asks for are made in borrow

## Many agents at once

Locking has a bad name for many agents: when agents take whole files, they spend their time waiting for each other. `sim/agents.sim.ts` measured this against the real server. 20 agents change one repository of 10 files, each made of 10 functions of 20 lines. A task picks a function, spends a fixed time working out its change and rewrites two of its lines; when the change cannot go in, the agent reads again and does the task over. Speed is the agents' total editing time divided by the time it took, so 20x would be no waiting at all. These runs are from version 3, which still had borrows (`sim/results.txt`):

| How agents worked | Spread: any of the 10 files | Hot: half the tasks in 2 files |
| --- | --- | --- |
| Lines checked at `push` (`borrow push`, as now) | 9.8x, 22 tasks done over | 11.1x, 26 tasks done over |
| Lines held before editing (`borrow hold`, until version 3) | **14.6x**, none done over | **12.3x**, 2 done over |
| Whole files held before editing | 6.1x | 3.2x |
| The whole repository held before editing | 1.0x | 1.0x |

Each task took 2 seconds to edit and each agent did 4. Holding lines before editing threw away no work when tasks were long and independent, since two agents rarely want the same lines; checking at `push` never waits but redoes the tasks whose lines someone changed first. With 0.3 s tasks the server's own time shows: lines at `push` reached 10.6x and lines held before editing 9.9x. Holding was removed in version 4 anyway: once changes that conflict in meaning are counted (below), it fell to 4.3x and still let broken calls in, and it needed leases, heartbeats, waiting, deadlock detection and taking borrows back from agents that stopped, all so that one stuck agent would not hold up the rest. Version 4 gave 13.0x with 13 tasks done over (spread) and 9.8x with 22 (hot) in the same run with 2 seeds, so where tasks are long and gather in a few files, holding lines first did better.

`sim/semantic.sim.ts` measures what that leaves out: changes that no longer fit together. Each function declares a version of its parameters (`export function s3_7(a, v1) {`), and some of its lines call API functions with the parameters they expect. Most tasks rewrite two lines of a function to call API functions with the parameters the agent sees; the rest change an API function's parameters and every call to it, in every file (a refactoring). A call that names parameters its function no longer has is broken: the text merged cleanly, the code does not fit. 20 agents, 8 tasks of 0.3 s each, averaged over 3 runs, tasks spread over the 10 files:

| How agents work | 10% of tasks refactor | 2% refactor |
| --- | --- | --- |
| Text merge, lines checked at the integration (`borrow push --no-symbols`) | 10.4x, 34.0 broken calls | 12.8x, 3.3 broken |
| Lines held before editing (`borrow hold`, until version 3) | 4.3x, 7.7 broken | 7.8x, 1.7 broken |
| Everything merged, as a CRDT would (nothing refused) | 12.5x, 25.7 broken, and 12.7 edits interleaved on lines someone else changed | 14.3x, 2.3 broken, 6.0 interleaved |
| Checked by names (`borrow push`) | 6.5x, none broken | 9.6x, none broken |
| Checked by names, refactorings reserving the name they change (`watch` with `write: true`) | 8.6x, none broken | 10.3x, none broken |
| Checked by names, refactorings sending their rewrites (`borrow push --rewrite`) | **11.2x, none broken** | **12.6x, none broken** |
| Checked by names, rewrites worked out by the server (`borrow push`, as now) | **11.2x, none broken** | **13.1x, none broken** |

The last row comes from runs where text merge gave 9.9x with 28.7 broken (10%) and 12.4x with 4.7 (2%).

With half the tasks in 2 files: text merge 9.3x and 28.3 broken, rewrites 10.4x and none (10%); 11.5x and 1.7 broken against 10.6x and none (2%). Holding lines falls behind because a refactoring holds lines in every file and others wait for it, and `hold --read` on the files that declare what a change calls (2.1x, 288 tasks done over) is refused by any change to those files. Checking by names alone refuses the calls made at the same time as a refactoring, or the refactoring itself, and they are done again; reserving the name sends the short changes after the long one. Sending the rewrites refuses neither: the server applies the refactoring again on the latest version and to the calls made meanwhile, so fewer tasks are done over than with text merge (10.3 against 13.7) and none is broken.

What checking names cost when it came in (`sim/cost.sim.ts`, the server's CPU time per integration on the tests' host; `sim/push.sim.ts` and `sim/memory.sim.ts` for the command), version 3.5 against version 3.6:

| | without names | checked by names |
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

The large diffs got faster because many line ranges of one file are now read, counted and diffed once rather than once per range. Footprints take about 200 bytes per version; `gc` drops those older than its grace period, and an integration checked by names from a base older than that is refused with `old-base`. The agents are still simulated, and a real refactoring also misses calls for other reasons, so tests stay needed; what the check removes is the breakage that comes only from working at the same time.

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
| `freeze`        | admin   | `{ pointer, paths?, until? }`. `until` is an ISO 8601 time, after which an alarm lifts the freeze                                            |
| `unfreeze`      | admin   | `{ pointer }`. Lift the freeze and run the waiting integrations in order                                                                   |
| `condition`     | admin   | `{ pointer \| tag, check, remove? }`                                                                                                       |
| `version`       | anyone  | `{ version }`. The version and its tree, and the `message` if the integration gave one                                                     |
| `tree`          | anyone  | `{ hash }`                                                                                                                                 |
| `log`           | anyone  | `{ after?, limit? }`. Up to 1000 entries at a time; pass the last `seq` as `after` for more. The record of what changed state (used to check traces against the TLA+ spec) |
| `task`          | agent   | `{ task }`. The task's waiting integration and its watches. A task belongs to the agent that first names it in `integrate` or `watch`; another agent naming it is refused (`task-owned-by-another-agent`, or `403` `not-your-task`) |
| `integrate`     | agent   | `{ task, op, pointer, base, changes: { path: hash \| null }, message? }` or `{ task, op, parts: [...], message? }` (into several pointers at once). `message` is a description of up to 4096 characters, kept in the new version (see "Integrating") |
| `watch`         | agent   | `{ task, pointer, base, names, write? }`. Hear `symbol-changed` (`{ task, pointer, version, symbols }`) when an integration writes one of the names, until the task integrates into the pointer, sends `unwatch`, or `WATCH_MS` passes without sending `watch` again (which renews all its watches on the pointer). Answers `{ watching, changed, reserved, until }`, where `changed` lists the versions after `base` that already wrote them. With `write: true` it also reserves the names (see "Checking names") |
| `unwatch`       | agent   | `{ task, pointer? }`. End the task's watches (on one pointer, or all) |
| `withdraw`      | agent   | `{ task, op }`. Withdraw your own task's waiting integration (settled as `rejected` `withdrawn`) |
| `outcome`       | agent   | `{ task, op }`. What became of your integration `op`: its settled outcome, `queued` while it waits, or `404` `no-such-op` if the server never took it. The command asks this when a push's answer was lost |
| `pending`       | checker | The waiting integrations, in order, and the checks each still lacks: for its trees now (`trees`, `needs`) and for the trees it will have once those before it go in (`ahead`, `needsAhead`) |
| `check`         | checker | `{ tree, name, passed }`. Runs the waiting integrations again                                                                              |
| `approve`       | admin   | `{ pending }`. Approve an integration waiting on a freeze                                                                                  |
| `verify`        | admin   | The objects that versions, trees and waiting integrations name, and the chunks of the manifests among them, that the bucket lacks: `{ objects, chunks, missing: [{ hash, file }] }`. `file` is the file the object belongs to (for a chunk, the large file's manifest), for whoever has it to send again |
| `gc`            | admin   | `{ graceMs? }`. Delete objects and trees nothing reaches (see "Cleaning up")                                                               |
| `destroy`       | admin   | `{ confirm: 'destroy' }`. Only when `ALLOW_DESTROY` is `true`. Deletes all of the repository's state (versions, pointers, tasks, log) and contents, sends `destroyed` to everyone connected, and closes every connection but the sender's |

### Integrating

- An integration names its `base`. For each file it changes:
  - A text file changed by lines (UTF-8, no NUL in the first 8000 bytes, up to 1 MiB, there before and after): each hunk of the diff from `base` must still be the same on the pointer, wherever lines added or removed elsewhere have moved it; if lines inside it were rewritten since, the integration is refused with `stale-base`, naming the lines (`{ pointer, path, region }`, numbered as in `base`). The change is then spliced into the pointer's latest version (`splice`), so what others changed on other lines stays. Two integrations that add lines at the same place (an entry at the end of a CHANGELOG, an import above the first line) both go in, the later one after the earlier
  - Any other change (a file added or deleted, binary, over 1 MiB or not UTF-8) goes in whole, and only if the pointer did not change the file since `base` (`stale-path` otherwise). For a binary file two agents both changed, the first push from a version wins; the other is refused, and `borrow pull` gives it the server's version and keeps its own under `.borrow/rejected/`, so that it can make its change again on top
- The line-number mapping that finds a hunk on the pointer is the one proven in Lean (it never maps into lines that were rewritten), and the server and the command share it
- Then come the names (see "Checking names") and the conditions' checks; the pointer advances only when all of them pass
- Several pointers in `parts` all take the change or none do (a hotfix into main and release at once)
- If checks are still missing, the integration waits in the queue (`202`) and goes through when a `checker` reports. A failed check is refused with `check-failed`. A waiting integration holds nothing: each time it is tried again it is planned again on the pointer's latest version, and refused with `stale-base` if lines it changed were rewritten meanwhile
- Checks are tied to the tree that would become the version. If another integration lands while one waits, the waiting one is planned again on the new version, its tree changes, and the earlier result no longer counts: only a tree that passed its checks is ever integrated
- To spare that wait, the server works out ahead of time, in queue order, the tree each waiting integration will have once those before it go in (`ahead`: A, A+B, A+B+C) and tells checkers. A checker can test them all at once; when the first passes and goes in, the next one's tree is the one worked out ahead, its pass is already there, and it goes in at once. If one ahead is refused or withdrawn, those after it are worked out again
- A task can have one integration waiting; integrating with another `op` meanwhile is refused with `already-pending`
- A resend with the same `op` answers the first outcome. `op`s are remembered per task, so one another task used is refused with `op-in-use`

### Connections

An agent keeps one connection open while it works (not one per task), and integrates and receives notices on it; contents go through `/objects`, in parallel, before their hashes go to `integrate`. Notices (with `event` instead of `type`) reach all of the agent's connections:

- `settled`: the outcome of a waiting integration
- `symbol-changed`: an integration wrote a name the task watches (see "Checking names")
- `frozen`, `unfrozen`: a pointer was frozen or unfrozen (to every agent connection)
- `checks-needed` (to every `checker` connection): an integration started waiting for checks, or its trees changed because another integration landed first. `{ pending, task, trees, needs, ahead, needsAhead }`, where `needs` lists the missing checks per pointer and `ahead` the trees it will have once the integrations waiting before it go in. A checker can start its jobs from this instead of polling `pending`
- `destroyed`: the repository was destroyed

### Checking names

The check by lines keeps two changes off the same lines; it does not notice when one change breaks what another relies on (a function's parameters changed in one file, a new call with the old ones added in another), and text merges, git's included, let both in. So every integration also gets a *footprint*, worked out by the server from the diff between its `base` and what it sends, with no help from the agent (`blood/server/footprint.blood`):

- it **reads** the names used on the lines it adds;
- it **writes** the names declared on the lines it adds or removes: a line that starts with `function`, `class`, `interface`, `type`, `enum`, `struct`, `trait`, `def`, `fn`, `func`, `const`, `let`, `var` and the like (after `export`, `pub`, `async` and other modifiers), or, indented, `def`, `fn`, `func` or `function` (methods). A dotted name (`fn Outcome.rejected`) declares its last part. A local `const` inside a body is not a declaration

An integration sent with `symbols: true` (as `borrow push` does) is refused with `symbol-changed` when a version integrated into the pointer after its `base` wrote a name it reads or writes, or read a name it writes. This is the validation of optimistic concurrency control with read and write sets, on names rather than rows, and it is checked in both orders: a new call to `total` is refused if `total`'s declaration changed after your version, and changing `total`'s declaration is refused if a call to it was added after your version. The detail names the version and the names (`{ pointer, version, symbols }`), so the agent knows what to read again. The footprint of every integration is kept (`footprints`), with or without `symbols`, so that later ones can be checked against it.

Names are matched as words, in any language, without parsing. A word that only looks like a name (a comment that mentions `total`) costs a retry; a declaration the rules do not recognize is not checked. Files that are not changed by lines (binary, over 1 MiB) add nothing. Changing only a function's body is not a change to its name.

A refactoring can say what it does as literal rewrites, `rewrites: [{ from: "total(items)", to: "total(items, 0)" }]` (`borrow push --rewrite 'total(items) => total(items, 0)'`). The server then treats it as an operation it can apply again rather than a fixed set of lines, as operational transformation does for edits:

- the lines of the refactoring that the rewrites alone make (each hunk's new lines are its old lines rewritten) are taken out of what it sends and made again on the pointer's version, so a call line someone changed meanwhile takes the rewrite instead of refusing the refactoring as `stale-base`;
- the rewrites are applied to the files changed since its base, so calls in the old form added meanwhile take the new one;
- a later integration from a base before the refactoring that clashes with it only on names its rewrites cover has the rewrites applied to what it changes, instead of being refused.

A push that sends no rewrites gets them worked out from its own diff (unless it sends `infer: false`): for each name whose declaration it changes, if every call line of that name it changed has its call (the name and its brackets) changed into the same new form, that change is the rewrite (`total(items)` to `total(items, 0)`). Calls changed in different ways, or a declaration changed with no call, give no rewrite, and the push is checked as before. So an agent refactoring with an ordinary `borrow push` gets the same as `--rewrite`.

A rewrite replaces its `from` only where it stands as a use of the name itself: not inside a longer name (`subtotal(items)` is left alone for `total(items)`) and not as a member of another object (`cart.total(items)`, `p->total(items)`, `M::total(items)`). Such a member call still reads the name, so a clash on it is refused with `symbol-changed` rather than changed without anyone seeing. A clash is settled this way only when, after rewriting, every use of the clashing names on the lines added meanwhile is in a new form (`to`) and no old form (`from`) is left; otherwise it is refused with `symbol-changed` as before. A rewrite whose `to` contains its `from` is refused (`bad-rewrite`), so applying rewrites always ends.

`watch` lets an agent hear about such a change while it works rather than at `push`: it names the functions its change will call, and gets `symbol-changed` as soon as another integration writes one, so it can read again before it finishes. With `write: true` it reserves the names for a refactoring: while they are reserved, other tasks' integrations checked by names that read or write them are refused with `symbol-reserved`, so the short changes that call a function go after the long one that changes it. Only one task reserves a name at a time (`busy`). A watch, and a reservation with it, ends when the task integrates into the pointer, sends `unwatch`, or `WATCH_MS` (10 minutes by default) passes without the task sending `watch` again, so an agent that stops holds nothing up for long.

### Freezes

- While `sys:freeze` is set, integrations that touch the frozen regions are not refused but wait, in order, and run in order once it is lifted. Approved integrations (`approve`) and those outside the regions still go through during a freeze
- A freeze with `until` is lifted by alarm at that time, with nobody sending anything

### Cleaning up

`gc` deletes trees that no version and no waiting integration reaches, then deletes from the bucket the objects that no remaining tree and no waiting integration's changes point to. Objects stored less than `graceMs` ago (default `GC_GRACE_MS`, else 24 hours) are kept, to protect contents stored but not yet integrated.

It also drops the footprints of versions integrated before the grace period (see "Checking names"), except those a waiting integration may still be checked against, and forgets tasks that have nothing waiting and nothing watched and have done nothing for the grace period (their outcomes are kept, so a resent `op` still answers what it did).

Each repository runs `gc` by itself, by alarm, `GC_INTERVAL_MS` (1 day by default) after the last one. You can also send `gc` by hand.

The tree and contents of an integration that failed its checks go in the next `gc` after it leaves the queue. If contents stored longer than the grace period without being integrated are deleted, the integration is refused with `missing-object`; store them again and resend.

### Nothing to reclaim

Nothing is held, so there are no leases, heartbeats or borrows to take back from an agent that stops. What an agent leaves behind is at most a waiting integration, which goes in or is refused when it is tried again (or is withdrawn), and its watches, which end after `WATCH_MS`.

## Development

| Where | What |
| --- | --- |
| `blood/server/` | The server (HTTP and settings, the object store, versions, trees and pointers, integration, footprints and watches, freezes) |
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
- `bun run check:spec`: runs TLC on `Integrate.cfg` (safety), `Integrate-live.cfg` (liveness), `Store.cfg` and the `Names-*.cfg` runs, and checks that `Integrate-none.cfg`, `Names-text.cfg` and `Names-names.cfg` find the failures they should
- `bun run check`: type checks, tests, proofs and specs together. GitHub Actions (`.github/workflows/check.yml`) runs it on every push and pull request

### Commit messages

Versions follow from [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/). A pull request whose commits do not follow it fails the checks.

- `fix: …`: a fix. The next version raises the third number, like `0.1.1`
- `feat: …`: something added. Raises the second number, like `0.2.0`
- `feat!: …`, or `BREAKING CHANGE: …` in the body: breaks compatibility. Raises the first number, like `1.0.0`
- `docs:`, `test:`, `ci:`, `refactor:`, `chore:` and the like: no new version

A scope is fine too (`fix(cli): …`). The released command answers its version to `borrow --version`.

## Verification

- **Lean** (`proofs/Proofs/Region.lean`): `covers` is reflexive and transitive, `overlaps` is symmetric, two regions that contain the same path and the same line always overlap (regions that do not overlap never share a line), ancestors of overlapping regions overlap, and the line-number mapping never maps the inside of rewritten lines, which is what `stale-base` relies on. `test/lean-conformance.test.ts` checks that the Blood implementation (WebAssembly) gives the same answers for every combination of 40 paths and 33 line-range regions, and for 2952 line-number mappings
- **Lean** (`proofs/Proofs/Chunks.lean`): the chunk cuts join back into the original data, no chunk is empty or over the maximum, and none but the last is shorter than the minimum. `test/lean-conformance.test.ts` checks that the Blood implementation gives the same cuts in 112 cases: 8 size settings, 0–1000 bytes, before and after a one-byte change
- **TLA+** (`spec/Store.tla`, `Store.cfg`): storing chunks and manifests, versions naming them, dropping them, the grace period passing and `gc`, as state transitions; checks that the manifests that versions and waiting integrations name, and their chunks, always remain, and that a stored manifest never lacks a chunk
- **TLA+** (`spec/Names.tla`, `Names-*.cfg`): integrations checked by names, at the level of names: a program of declarations (with the version of their parameters) and call slots, body tasks that keep writing calls for ever, and refactors that change a name's parameters and its calls; text conflicts per line, footprints, `symbol-changed`, reservations and rewrites applied again on the latest version (lifted lines, others' rewrites on what a late change writes, refusal when an old form is left). Properties: every call fits its declaration (`Fits`), a body that integrates leaves its call (`BodyLands`), reservations are held only by refactors with work left, and every refactor eventually lands however often bodies integrate (`RefactorsLand`, under weak fairness). With reservations (1.0 million states) and with rewrites (4.1 million), with one refactor, and with two refactors of the same name, all hold. Two runs must fail, and do: a text merge lets a broken call in within 5 steps (`Names-text.cfg`), and checking names alone can refuse a refactoring for ever while bodies keep calling the name (`Names-names.cfg`). Rewrites worked out from the diff are the model's rewrites; the parsing of lines into names is not modelled
- **TLA+** (`spec/Integrate.tla`): integrating with no borrows, as state transitions: tasks read a pointer's version, change some of its cells (lines), and integrate; the server refuses a change to a cell that changed since its base and otherwise splices it into the latest version; integrations wait in a queue for checks or a freeze, are planned again when retried, are approved, failed or withdrawn; pointers are frozen and unfrozen
  - `Integrate.cfg` (2 tasks of 2 writes each, 2 pointers, 2 cells; 706,980 states) invariants: no change is lost (every write that went into a cell is still reflected in it, so a change from an older version never overwrites one it did not see); at most one waiting integration per task; a waiting integration's task has what it read and changed. Property: a frozen pointer changes only by an approved integration. `Integrate-three.cfg` (3 tasks, one pointer; 11,397,432 states, run by hand) finds no error either
  - `Integrate-live.cfg` (2 tasks, 1 pointer, 2 cells): if freezes are eventually lifted and waiting integrations are tried again, every waiting integration is eventually settled
  - `Integrate-none.cfg` is the same with the check by lines turned off, as a text merge where the later change wins would be: TLC finds a lost change in a few steps, which shows that the check is what keeps it
- **Trace check** (`test/trace.ts`): after every test run in workerd, replays the log of each repository used and checks the safety properties: at most one waiting integration per task, only waiting integrations are approved and settled, a pointer moves only from the version it was at (integrations and moves), and during a freeze only approved integrations and approved moves change it

## Current limits

- borrow is young: the first commit was on 2026-12-25, and it has been written by one person with Claude. Blood, the language it is written in, was first released on 2026-12-22 and keeps no compatibility before 1.0, and its TLS and cryptography have not been audited. Until this changes, use it where a mistake costs little
- Running tests before integration is the job of an outside `checker`; the server only records results. Testing in batches and splitting a failing batch in half is not there yet (the trees worked out ahead let a checker test the queue at once, one tree per integration)
- Nothing is held while an agent edits, so two agents can work on the same lines at once; the second to push is refused with `stale-base` and does its part again after `borrow pull`. With long tasks on lines others are likely to change, that costs more redone work than holding the lines first did (see "Many agents at once"). A binary file has no lines, so the same goes for the whole file
- Two tasks that append to the end of the same file (a CHANGELOG entry) or insert above the same line (an import) both get in, where git refuses with a conflict: an insertion position (`CHANGELOG.md#L3-2`) shares no line with another, and the later one goes after the earlier. What is missing is choosing the order of such entries, noticing appends that conflict in meaning (two entries for the same release), and special handling for generated files
- The TLA+ spec has no line-number mapping and treats lines as "cells", and has no pointer moves. The implementation's log is checked not by TLC but by `test/trace.ts`, against the spec's safety properties (see "Verification")
- Line diffs are Myers diffs in `blood/core/lines.blood` (after removing the common head and tail and the lines only one side has, as git's xdiff does), falling back to patience diff's unique lines when they differ in more than 1,024 places, and may cut hunks differently from git. The server and the command share the implementation, so they never disagree with each other
- An integration looks up each new object in the bucket once. On Workers' free plan, which allows 1,000 requests to Cloudflare services per invocation, a push of about 1,000 new files or more may be refused; the paid plan allows 10,000 by default
- Blood is still pre-alpha and its syntax will change before 1.0. `blood/workspace.blood` pins version 0.0.23
- A file up to 1 MiB that the command changed a little goes as a delta from the version it had (as git's packfiles keep most objects), when that is less than half its size; the server rebuilds it, checks it against its name and keeps chains at most 16 deep. On this repository's own history, 300 edits take 220 KiB as deltas instead of 1,243 KiB gzip-compressed whole. Reading a file kept as a delta reads its bases too. A version's tree (path to hash) is split into nodes of about 64 files, ended where a path's hash says (as a prolly tree is), so versions share the nodes they did not change: with 8,000 files, a version that changes one file adds 17 KB rather than 725 KB, and reading a version takes 14 ms (measured on the tests' host)
- Checking by names reads declarations by their first words, in any language, without a parser: names that only look alike cost a retry (`--no-symbols` skips the check), declarations it does not recognize go unchecked, and names are not told apart by module. A change to a function's body is not checked, only to its declaration. Reservations (`watch` with `write: true`) last until the task integrates, sends `unwatch` or lets `WATCH_MS` pass
- Where two agents changed the same lines, `pull` keeps the server's lines and leaves the other edit to be made again by hand; it does not merge them itself. The command does not track symbolic links or paths the server does not accept (such as ones containing `#`)

## License

[MIT](LICENSE). borrow is a research project, so breaking changes are made at any time and compatibility is not kept (see the top of this file).
