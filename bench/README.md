# The benchmark

This harness measures the claim that Normal Form should prove first: that an agent answers questions about a database in fewer turns and tokens, at equal or better accuracy, when it writes `nf` scripts than when it sends SQL. One model answers the same questions through several interfaces, which the harness calls arms, and the harness records how each arm did on every question. [docs/design/phase1.md](../docs/design/phase1.md) fixes the design of the phase 1 baseline, the section "The full benchmark" of [docs/design/phase3.md](../docs/design/phase3.md) fixes the full benchmark of phase 3, and this page explains how to load the data, run the harness and read its results.

To rerun the benchmark from a fresh clone, with only Node and an Anthropic API key, and to compare your results with the committed ones or submit them, follow [RERUN.md](RERUN.md).

## The arms

Every arm runs the same agent loop with the same model, the same question text and the same instructions about the shape of the answer. Only the tools differ:

| Arm | Tools | What reaches the database |
|---|---|---|
| A | `execute_sql`, which runs one SQL statement per call and returns its rows | A plain `pg` connection |
| B | `run_code`, which runs JavaScript in a QuickJS sandbox where `await execute_sql(statement)` returns a statement's rows as objects | A plain `pg` connection, through a sandbox written for the benchmark that shares no code with `nf` |
| nf | `run_script`, which runs an `nf` script with the library's `run()` and returns its envelope; `catalog`, which lists the tables or one table's columns and keys; and `describe`, which returns the columns a statement would produce | `nf`'s PostgreSQL adapter, from the build in `dist/` |
| C | The same three tools as `nf`, but its scripts may also call `catalog.search`, `catalog.sample`, `catalog.profile` and `catalog.notes`, use the workspace `local`, and propose field notes with `notes.propose` | `nf`'s PostgreSQL adapter, from the build in `dist/`, with the notes folder of the question's database |

The phase 1 baseline asked arms A, B and `nf`, and a run without `--phase` still does. Arm C runs only in the full benchmark of phase 3, described [below](#the-full-benchmark-of-phase-3).

All four sign on as `bench_reader`, a role that holds `SELECT` on the benchmark's tables and no other privilege on them. Arms A and B share a pool of connections across questions, so the harness runs each of their statements alone in a read-only transaction that it always rolls back, and then resets the session with `DISCARD ALL`. A statement such as `SET default_transaction_read_only = off` or `SET statement_timeout = 0` therefore lasts only as long as itself, and cannot open the way to a write or change what a later question sees. The `nf` arm reads through `nf`'s PostgreSQL adapter, which already runs every read in a read-only transaction that it rolls back, and which connects afresh for each script. Each arm ends a question by calling `submit_answer` with the id of an earlier tool result, such as `r3`. The harness takes that result's rows as the answer, so no arm types its answer twice and no answer is executed a second time. A code or script result becomes rows this way: an array of arrays is used as it is, an array of objects gives each object's values in order, and a single value becomes one row with one column.

A statement in arms A and B returns at most 10,000 rows, and so does a call in an `nf` script that sets no limit of its own. A script can set a higher limit, and code in arm B can call `execute_sql` more than once, so the harness scores only the first 10,000 rows of a submitted answer in every arm, and every arm's instructions say so. `nf` also limits each run to 100,000 rows read and a result of 1,000,000 bytes by default. Arms A and B have neither limit, so the `nf` arm lifts both; otherwise an answer of 10,000 wide rows would fail in `nf` alone. The `nf` arm keeps `nf`'s default budgets of 200 statements and 120 seconds per script. The model, however, sees at most 20,000 characters of each tool result, so a large result reaches it cut short, with a note saying so. Because arm B returns rows as objects, two columns with the same name collapse into one key; its instructions therefore ask the model to give every column a distinct name. Arm A keeps both columns, and `nf` reports the duplicate as an error.

The `nf` arm is a baseline, not the design's arm C: it has catalog structure and `describe` only. The model in this arm sees the script API in its instructions as [spec/script.d.ts](../spec/script.d.ts) stood when the baseline ran on 5 December 2026, which [lib/script-api-baseline.d.ts](lib/script-api-baseline.d.ts) keeps unchanged, because `spec/script.d.ts` has since gained the workspace, field notes and named tools, and the full benchmark must ask the baseline's `nf` arm and not a new one. It sees each envelope without the fields that are the same on every run (the run id, the script's hash, the sources and the budget).

Arm C sees [lib/script-api-full.d.ts](lib/script-api-full.d.ts), which is `spec/script.d.ts` as the full benchmark of 5 December 2026 saw it (main at 9182621), so that later comments in the contract do not change arm C's prompt, and its instructions say in a few sentences what `catalog.search`, `catalog.sample`, `catalog.profile`, `catalog.notes` and `local` do. Every script it runs gets the notes folder of the question's database, `bench/data/notes/<database>/`, where `<database>` is the question's `db_id` (one of BIRD's eleven databases, or `dw`), so a script sees only the accepted notes about its own database. In the warm-up its instructions also require it to propose at least one field note before it submits its answer, about the fact it learned that the next agent would most need, with the refs of the evidence entries that show it; in the measured runs they ask it instead to start with `catalog.search` and to read the notes of the tables it uses. A statement on the workspace and a `catalog.search` do not count among arm C's statements, because neither sends a statement to the database. The statements that `catalog.profile` and `catalog.sample` send count like any other, which for a profile is one per column; the evidence entry that a profile adds for the table as a whole sends nothing, so it does not count. The `nf` and C arms lift the rows budget to a billion rows rather than to JavaScript's largest safe integer, because a workspace load may read every row the budget has left and the `pg` driver cannot take a count above 2^32 − 1. Keeping `nf` beside C shows what catalog content, the workspace and the notes add on their own.

## What the harness measures

For each question and arm, the results file records these measures:

- **correct**: the answer's rows match the rows of the gold SQL. When the gold SQL has an `ORDER BY` at its top level, the rows must match one for one and in order. Otherwise the two results must hold the same distinct rows. Some BEAVER gold queries sort by values that many rows share, so their own order is only one of several correct ones; [data-fixes/beaver-gold.json](data-fixes/beaver-gold.json) marks them, and for them **correct** compares the rows as sets.
- **correct_set**: the two results hold the same distinct rows in any order. This is BIRD's own execution accuracy (EX), and the harness reports it beside **correct** because the 2026 revision of BIRD Mini-Dev adds a tie-breaking `ORDER BY` to many gold queries whose question asks for no order.
- **turns**: the requests sent to the model.
- **tokens**: input tokens (uncached, written to the cache and read from it, and their sum) and output tokens, thinking included.
- **statements** and **refused**: the statements the arm sent toward the database, and how many of them the database or the bridge refused because the session may only read or the identity lacks a privilege. A syntax or type error counts under **errors** instead. In the `nf` arm a `catalog` call with a table counts as two statements, because it reads the columns and the keys.
- **cost_usd**: the cost of the tokens at the prices in [lib/prices.mjs](lib/prices.mjs).

The scorer compares rows by position and ignores column names, as BIRD does. Before it compares, it normalises each value, so that the same answer reached through different arms compares equal: a number and its decimal text are one value, numbers agree to 10 significant digits, and a timestamp written with a space, a `T` or an offset is one instant. [test/unit/bench.test.ts](../test/unit/bench.test.ts) tests these rules.

## The datasets

| Set | What the harness uses | Source | Licence |
|---|---|---|---|
| BIRD Mini-Dev | The 500 PostgreSQL questions of the 2026 revision | [birdsql/bird_mini_dev](https://huggingface.co/datasets/birdsql/bird_mini_dev), file `data/mini_dev_postgresql.jsonl` at revision `5b256b5a`, checked against the SHA-256 in the dataset's manifest | CC BY-SA 4.0 |
| BIRD Mini-Dev | The PostgreSQL dump of its eleven databases, and their table lists | `MINIDEV_postgresql/BIRD_dev.sql` and `MINIDEV/dev_tables.json` in [minidev.zip](https://bird-bench.oss-cn-beijing.aliyuncs.com/minidev.zip), the archive the [mini_dev repository](https://github.com/bird-bench/mini_dev) links, each checked against its CRC-32 in the archive and against a SHA-256 that `fetch.mjs` pins | CC BY-SA 4.0 |
| BEAVER | The 121 questions and gold SQL of the `dw` database | `dev_dw.json` in [peterbaile/beaver](https://github.com/peterbaile/beaver) at commit `bccdeb66`, checked against a SHA-256 that `fetch.mjs` pins | MIT |
| BEAVER | The rows of the `dw` database (97 tables, about 9.8 million rows) | `test_database/dw/dw.sqlite` in [target-benchmark/beaver-corpus](https://huggingface.co/datasets/target-benchmark/beaver-corpus) at revision `8b683135` (2.26 GB), checked against a SHA-256 that `fetch.mjs` pins | Not stated by the mirror; the data is BEAVER's, which is MIT |

`fetch.mjs` reads only the two entries it needs from the 800 MB BIRD archive, through HTTP range requests, so it downloads about 230 MB of it.

BEAVER is the private-schema set because its databases come from a real enterprise data warehouse whose schema is not on the public web. Its authors publish the data as a MySQL dump on Google Drive and as a Hugging Face set that needs an account and an accepted agreement, and neither is a PostgreSQL dump. The harness therefore loads the ungated SQLite copy that the TARGET benchmark mirrors, converting its tables to PostgreSQL. Its gold SQL is written for MySQL, and 40 of the 121 gold queries fail in PostgreSQL, so [data-fixes/beaver-gold.json](data-fixes/beaver-gold.json) changes some of them, keeping each original query beside its change. It ports the ones whose translation is mechanical, fixes the ones that run but give a wrong answer in PostgreSQL, such as those that compare dates stored as text alphabetically, and drops the questions whose gold answer cannot be trusted, each with its reason. `fetch.mjs` applies the file when it builds the questions, and refuses an entry whose original query is not the dataset's. It then runs each gold query in PostgreSQL, and the harness asks only the questions whose gold query runs and returns between 1 and 10,000 rows, because only the first 10,000 rows of an answer count and no answer could match a larger gold. [results/README.md](results/README.md) explains the changes. The harness uses the `dw` database only. BEAVER's other questions are about five OpenStack databases, one of which is 1.9 GB, and they would need a second schema description in the prompt.

## Untrusted data

Every download is untrusted data. Each dataset gets its own directory under `bench/data/`, which git ignores, and nothing in it is executed. The URL of the BIRD archive is not pinned to a revision, so `fetch.mjs` pins the SHA-256 of the two files it takes from it, the digests of the copies read on 5 December 2026, and checks them after the download and again before each load or check. It never keeps the archive itself, so the archive has no pinned digest. The other three files come from URLs pinned to a revision, and `fetch.mjs` pins and checks their SHA-256 in the same way, so that a rerun loads the same bytes. A changed file stops the script.

The BIRD dump reaches `psql`, which loads it, only through the filter in [lib/dump.mjs](lib/dump.mjs). The filter passes only the statements a plain `pg_dump` of tables writes, and the `COPY` data that follows a `COPY` statement, and any other statement stops the load. Because `psql` runs a line that starts with a backslash as a meta-command, such as `\!`, which runs a shell command, the filter must agree with `psql` about where each statement and each block of `COPY` data ends. It therefore refuses a statement that `psql` could read differently: one that holds a backslash anywhere, a `$`, a comment or a `psql` variable outside quotes, a quote or a parenthesis that is still open at its last `;`, or a `;` before its end. [test/unit/bench.test.ts](../test/unit/bench.test.ts) holds the dumps that once got past an earlier version of the filter. The BEAVER file is opened read-only with `node:sqlite`, and `fetch.mjs` writes the SQL that loads it. Both loads run as `bench_owner`, a role with no password and no privilege outside its own databases, into the databases `bird` and `beaver` in the compose container, never into `shop`.

A load into a server named by `NF_BENCH_PG_URL`, such as the host server described below, does not use `psql`, because the machine may have none. `fetch.mjs` sends the same filtered text over a `pg` connection instead, through `runSql` in [lib/run-sql.mjs](lib/run-sql.mjs): it splits the statements at the ends the filter's own lexer finds, sends each one in the extended protocol, which takes one statement per message, and streams the data of each `COPY` through the `COPY` protocol of `pg-copy-streams`. That package sends the `COPY` statement itself as a simple query, which could hold more than one statement, but the lexer has already checked that its only `;` is its last character. No `psql` reads the text, so no line can run as a meta-command, and the filter still refuses every statement a plain `pg_dump` of tables would not write. The connection signs on as `bench_owner`, which a server with password sign-on cannot accept without a password, so `fetch.mjs` gives the role a random password for the load and removes it again when the load ends, whether or not it succeeds.

## Set up

Start the compose container and build `nf`, which the `nf` arm drives:

```bash
npm ci && npm run db:up && npm run build
```

Download the datasets, load them and check every gold query:

```bash
node bench/fetch.mjs
```

A full load needs about 5 GB free on the container's disk, and `fetch.mjs` refuses a load that would leave less than 1 GB free, because every database in the container shares that disk. On a smaller disk, load part of the data. `--bird-dbs` takes a comma-separated list of BIRD databases to load, and `--beaver-max-mb` copies the rows of only the `dw` tables smaller than that many megabytes. The check marks the questions left without their data as unusable, and the harness skips them. For example, this loads seven of BIRD's databases (323 of its 500 questions) and the small `dw` tables:

```bash
node bench/fetch.mjs --bird-dbs superhero,toxicology,student_club,thrombosis_prediction,debit_card_specializing,california_schools,formula_1 --beaver-max-mb 2
```

`--only bird` or `--only beaver` works on one set, and `--steps download,load,check` chooses the steps. The check writes `bench/data/<set>/questions.json`, with each gold query's outcome, and prints how many questions are usable.

### A server on this machine's disk

When the container's disk is too small for the full load, run the benchmark's PostgreSQL on this machine instead. `bench/pg.mjs` starts a PostgreSQL 17 server from the binaries of the `embedded-postgres` package, with its data directory in `bench/data/pg`, which git ignores, and its log in `bench/data/pg.log`:

```bash
export "$(node bench/pg.mjs start)"     # start prints NF_BENCH_PG_URL=postgres://postgres:<password>@127.0.0.1:54339
node bench/fetch.mjs
npm run bench
node bench/pg.mjs stop
```

The first `start` creates the data directory, with UTF-8 text and ICU's `en-US` collation, which sorts text much as the container's `en_US.utf8` does. The server listens on 127.0.0.1 only, at port 54339 unless `--port` says otherwise, has no Unix socket, and asks every role for a password. The admin role, `postgres`, is a superuser of a server that runs as your own OS user, so anyone who signs on as it can run shell commands and read files as you through `COPY ... PROGRAM` and `pg_read_file`. Its password therefore cannot be a fixed value like the container's, whose superuser reaches only the inside of the container: the first `start` makes a random password and keeps it in `bench/data/pg.password`, which only your OS user can read. Every `start` prints the URL with that password and with the port the server actually listens on, even when the server already runs, so `export "$(node bench/pg.mjs start)"` sets `NF_BENCH_PG_URL` again in a new shell. A data directory created by an earlier version of `pg.mjs`, which gave every server the password `nf-admin-dev`, gets a random password on its next `start`. `pg_ctl` runs the server in the background, so it keeps running after `start` returns until `stop` shuts it down; `stop` keeps the data directory, so a later `start` brings the loaded databases back. `node bench/pg.mjs status` says whether it runs.

`NF_BENCH_PG_URL` holds the admin connection of the server to use, without a database. When it is set, `fetch.mjs` creates the roles and databases on that server, loads them over a connection as described under [Untrusted data](#untrusted-data), and checks the free space of the disk that holds the server's data directory, which must therefore be on this machine. `run.mjs` and every arm, `nf` included, then read from that server as `bench_reader`. Without it, everything uses the compose container on port 54329, as before.

The host server exists because, on 5 December 2026, the disk of the container's virtual machine had about 800 MB free, and the space it lacked was held by other projects' images and volumes, which this project must not remove. Making the virtual machine's disk larger would have changed a machine that other projects share, and a second container would have used the same full disk, so a server on the host's own disk, which had 57 GB free, was the smallest change that left everything else alone.

## Run the harness

The harness needs an Anthropic API key in `ANTHROPIC_API_KEY`. First estimate what a full run costs, from a sample of questions:

```bash
node bench/run.mjs --estimate 3
```

The estimate runs three questions per arm, spread over the two sets by their size and chosen with a fixed seed (`--seed`). It prints the measures of the sample and the projected cost of a full run, which is each set's mean cost per question in the sample times the number of questions in the set. Then run the benchmark itself:

```bash
npm run bench
```

`npm run bench` builds `nf` and runs every usable question through arms A, B and `nf`, as the baseline did. It writes `bench/results/baseline-<date>.json` and prints a table with one row per arm. Besides each record, the results file holds what a rerun must match: the model, the effort, the turn limit and the seed, the git commit of the harness with whether a tracked file differed from it (`harness`), and the versions of Node and of the PostgreSQL server. The files committed before the harness recorded the seed, the commit and the versions lack them. These options change what it runs:

| Option | Effect |
|---|---|
| `--phase warmup\|measure\|full` | Run a phase of the full benchmark, described below. `full` works only with `--estimate` |
| `--estimate [N]` | Run N questions per arm (default 3) and print the projected cost of a full run. The results file is `estimate-<date>.json` |
| `--limit N` | Run the first N usable questions of each set |
| `--dataset bird\|beaver\|all` | The sets to ask (default `all`) |
| `--arms A,B,nf,C` | The arms to run (default A, B and `nf` without `--phase`, all four in the measure phase; the warm-up runs C alone) |
| `--questions id,id` | Run these questions only, such as `bird-12,beaver-dw-3` |
| `--model` | The model (default `claude-sonnet-5-5`). It must have a price in [lib/prices.mjs](lib/prices.mjs) |
| `--effort` | The model's effort, `low` to `max` (default `medium`), the same for every arm |
| `--max-turns N` | The most model turns per question (default 20) |
| `--concurrency N` | Questions in flight at once (default 4) |
| `--name` | The results file's name, in place of `baseline-<date>`; with `--phase`, in place of `full-<date>`, and the phase is added to it |
| `--transcripts` | Keep every conversation in the results file |
| `--resume` | Carry on with the run of the same name from its progress file, described below |
| `--max-spend USD` | Start no new question once the run has spent this many dollars |
| `--no-reuse` | In the measure phase, ask arms A, B and `nf` every measured question instead of reusing the baseline's records, as described [below](#what-the-measure-phase-reuses) |

A full run, without `--estimate`, `--limit` or `--questions`, asks the questions in an order shuffled with `--seed`, and runs every arm of a question one after another. The spend limit stops the run only before a question that no arm has started, and a question once started runs all its arms, so a run that `--max-spend` stops early leaves a sample from both sets in which every arm answered the same questions. The runs in flight and the remaining arms of the questions already started can therefore take the total a little past the limit; with the default concurrency that is a few cents.

Each finished question and arm is appended to the progress file `bench/data/runs/<name>.jsonl` as soon as it ends. After a crash, run the same command with `--resume`, and with `--name` if the first run took its name from the date: the harness reads the file, asks only the questions and arms that are missing or that ended in a harness or API error, and counts the cost of every line in the file, retried ones included, in the spend. It refuses to resume a file made with another model, effort, turn limit or `--transcripts` setting, and it refuses to resume a measure phase with another `--no-reuse` setting than the one it started with, because the resumed run would otherwise replace the fresh records of arms A, B and `nf` with the baseline's, or ask afresh the records it had reused. A question that was in flight when the process died is asked again, and the tokens it had used are not counted. A run without `--resume` starts its progress file afresh, so leave the flag out only when the earlier progress should be thrown away.

A question ends when the model calls `submit_answer`, when it stops twice without calling a tool (the harness reminds it once to submit), when it reaches the turn limit, or when the model refuses. The results file records which, under `stop`. A refused request counts as a wrong answer: the harness does not turn on the API's fallback to another model, because a second model would mix two models' results.

## The full benchmark of phase 3

The full benchmark asks all four arms, and it runs in two phases. In the warm-up, arm C answers part of each database's questions and proposes field notes, and a host policy then accepts the notes whose evidence holds. In the measure phase, all four arms answer the rest of the questions, and arm C's scripts are served the accepted notes. Most of arms A, B and `nf`'s records come from the baseline, so the run pays mainly for arm C.

### How to run it

The data must already be loaded, as [Set up](#set-up) describes. Start the host server, build `nf`, and estimate the cost. The design lets the run go ahead only when the estimate's "all arms" total is at most $80, and the harness does not check that, so read the total first; when it is above $80, stop and record the estimate instead of running the phases. Otherwise run the two phases in order with the same `--seed`:

```bash
export "$(node bench/pg.mjs start)"
npm run build
node bench/run.mjs --phase full --estimate 3                  # projects the warm-up and the measure phase
node bench/run.mjs --phase warmup --max-spend 100              # arm C on the warm-up questions, then the notes policy
node bench/run.mjs --phase measure --max-spend 100             # arms A, B, nf and C on the measured questions
node bench/pg.mjs stop
```

Arm C's instructions promise `catalog.search`, `catalog.sample` and `catalog.profile`, so the build in `dist/` must have them. Before it asks arm C, in an estimate as well as in a phase, the harness runs one script through that build that asks whether a script sees each of the three, and it refuses to start when any is missing or when that script fails.

Without `--name`, the phases take the name `full-<date>`, so the warm-up writes `bench/results/full-<date>-warmup.json` and the measure phase reads it and writes `bench/results/full-<date>-measure.json`. When the two phases run on different days, give both the same `--name`, such as `--name full-2026-12-06`. Each phase keeps its progress in `bench/data/runs/<name>-<phase>.jsonl`, and after a crash the same command with `--resume` carries on as described above.

### The warm-up split

For each database, which is a question's `db_id` (one of BIRD's eleven, or BEAVER's `dw`), the harness sorts the usable questions by id, shuffles them with a generator seeded by `--seed` and the database's name, and takes the first 30%, rounded, as warm-up questions. The other 70% are the measured questions. Because each database has its own shuffle, the split depends only on the seed and that database's questions. With seed 1 and the data as loaded on 5 December 2026, the warm-up has 181 questions (151 of BIRD's 500 and 30 of BEAVER's 99), and the measure phase has 418 (349 and 69). The measure phase refuses to start when the warm-up's results file names another seed, because the two phases would then disagree about which questions are warm-up questions.

### Field notes and the host policy

Every run of arm C uses `bench/data/notes/<db_id>/` as its notes folder, which git ignores. A fresh warm-up refuses to start when `bench/data/notes` already holds anything, because notes from an earlier run would reach its scripts; move the folder aside, or carry on the earlier warm-up with `--resume`. While the warm-up runs, nobody accepts a note, so no warm-up question sees what another one proposed. For the same reason, a warm-up carried on with `--resume` refuses to ask any question while the folder holds a note that the policy accepted.

Arm C records, for each script whose envelope lists proposed notes, the run's id and the refs of the envelope's evidence entries. When every warm-up question has an answer, the policy step reads each database's notes folder and accepts, as `bench-policy`, every proposed note that a recorded warm-up run proposed and whose evidence refs are all entries of that run's envelope. It accepts through `acceptNote` from `nf`'s notes module, the same function `nf notes accept` uses, which checks first that the note is not stale. The warm-up's results file records, for each database, how many notes were proposed and how many were accepted, and which were declined and why. The notes folder stays for the measure phase, which records how many accepted notes each database had. A warm-up that `--max-spend` stops, that has a run which ended in a harness or API error, or that `--limit` or `--questions` narrowed, runs no policy step, and the measure phase refuses to start until a `--resume` of the warm-up has asked the missing questions and finished it. The measure phase also checks the warm-up's results file against the split: it refuses to start unless that file holds an arm C answer, not a harness or API error, to every warm-up question of the databases it measures. So a smoke test of the warm-up, such as `--phase warmup --limit 1`, can never supply the notes of a measure phase.

The design note records this policy as a departure from the design that favours arm C, because the notes it accepts are notes that no person checked.

### What the measure phase reuses

The measure phase does not ask arms A, B and `nf` again on a question whose record it can take from [results/baseline-2026-12-05.json](results/baseline-2026-12-05.json). A baseline record is reused when its question's gold query is not among the 37 that [results/beaver-check-2026-12-05.json](results/beaver-check-2026-12-05.json) lists as changed (ported, fixed, or fixed after failing), and when the baseline's run ended in the model's own outcome. An answer, the turn limit, no answer and a refusal are the model's own outcomes, so arm A's one baseline run that reached the turn limit is reused as a wrong answer. A harness or API error is not, so such a question is asked again.

The baseline kept no answers, only whether each answer was correct in order and as a set, so a record can be scored again only where the gold's rows did not change. Where the BEAVER check found that a gold's row order is undetermined, the record's **correct** takes the value of its **correct_set**, which is what the scorer now does for such a gold; the record keeps the baseline's verdict as `baseline_correct` when this changes it, as it does for `nf` on dw-113. A question whose gold rows changed cannot be scored again from the baseline, so all four arms answer it afresh. With seed 1, that leaves 24 BEAVER questions for each of arms A, B and `nf`, and 1,182 reused records.

Each reused record carries `reused: "baseline-2026-12-05"`. Reused records cost nothing in this run, so they are not written to the progress file and their cost does not count toward `--max-spend` or toward each arm's cost in the summary. The measure phase refuses to reuse the baseline when it runs with another model, effort or turn limit than the baseline did. The `nf` arm asked afresh sees the same instructions as in the baseline, as described [above](#the-arms).

With `--no-reuse`, the measure phase reuses nothing and asks all four arms every measured question. A rerun by someone else uses it, because otherwise most of its records for arms A, B and `nf` would be the original baseline's, and its kill criterion would compare a new arm C with the original arm B. It also lets the measure phase run with another model, effort or turn limit than the baseline, since no baseline record is used. Each phase's results file records the setting as `no_reuse`, and a measure phase carried on with `--resume` must use the setting it started with.

### Spend

`--estimate` with `--phase full` projects both phases and counts only what they will actually ask: arm C on every usable question, and arms A, B and `nf` on the measured questions they cannot reuse. It samples N questions per arm from those runs, and writes its notes to a temporary folder that it removes afterwards, so its notes never reach the real run. `--phase warmup` or `--phase measure` with `--estimate` projects that phase alone.

The full run's cap is $100 in all. The measure phase starts its spend at the warm-up's total, from the warm-up's results file, so `--max-spend 100` on both phases stops the two together at $100. As in any run, the limit is checked before each question, so the runs already in flight can take the total a few cents past it. A measured question joins the results with its reused records only when one of its runs starts, so a run that stops early still has every arm on the same questions.

### The kill criterion

The design fixed the decision before the run. C beats B when, on the measured BEAVER questions, C answers more of them correctly than B, and an exact one-sided McNemar test on the paired results gives p ≤ 0.10. The harness pairs C's and B's records by question, leaving out a question that either arm lacks or whose run ended in a harness or API error, and counts the questions only C answered correctly and those only B did. The test's p is the chance of at least as many C-only answers among those discordant pairs if each were a fair coin, which is the upper tail of a binomial distribution with p = ½, computed exactly; with no discordant pair it is 1. The measure phase's results file holds the counts and p under `kill_criterion`, and its summary prints "C beats B" only when both conditions hold. The verdict also needs every measured BEAVER question paired: a run that `--max-spend` stopped, or that `--questions` or `--limit` narrowed, is reported as partial and gives no verdict. When C does not beat B, catalog content and field notes are switched off by default and the phase 5 spec draft marks them optional. BIRD's result is computed the same way and printed beside it, but it does not decide.

## Last estimate

On 2026-12-05, with Claude Sonnet 5.5 at effort `medium`, an estimate of three questions per arm (seed 1) on the full load in the host server projected a run of the 581 usable questions (all 500 of BIRD's and 81 of BEAVER's 121) at $46.43 for the three arms: $7.26 for A, $7.01 for B and $32.16 for `nf`. It spent $0.25. The full run that followed cost $34.04, about a quarter less than projected, because the three sampled `nf` questions happened to cost twice the arm's mean; [results/README.md](results/README.md) records that run. With three questions a projection is rough, so set `--max-spend` on a full run rather than trusting the estimate alone.

An earlier estimate on the same day, of three questions per arm (seed 7) on the partial load above, projected a full run of all 500 BIRD questions and all 121 BEAVER questions at about $38 for the three arms: $8.37 for A, $7.79 for B and $22.23 for `nf`. An earlier estimate of two questions per arm, made before the harness cached the instructions across questions, projected $49. Most of the `nf` arm's extra cost is input: its instructions include the script API, and its catalog and envelopes are longer than the rows that arms A and B return.
