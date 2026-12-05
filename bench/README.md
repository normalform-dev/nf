# The baseline benchmark

This harness measures the claim that Normal Form should prove first: that an agent answers questions about a database in fewer turns and tokens, at equal or better accuracy, when it writes `nf` scripts than when it sends SQL. One model answers the same questions through three interfaces, which the harness calls arms, and the harness records how each arm did on every question. [docs/design/phase1.md](../docs/design/phase1.md) fixes the design, and this page explains how to load the data, run the harness and read its results.

## The three arms

Every arm runs the same agent loop with the same model, the same question text and the same instructions about the shape of the answer. Only the tools differ:

| Arm | Tools | What reaches the database |
|---|---|---|
| A | `execute_sql`, which runs one SQL statement per call and returns its rows | A plain `pg` connection |
| B | `run_code`, which runs JavaScript in a QuickJS sandbox where `await execute_sql(statement)` returns a statement's rows as objects | A plain `pg` connection, through a sandbox written for the benchmark that shares no code with `nf` |
| nf | `run_script`, which runs an `nf` script with the library's `run()` and returns its envelope; `catalog`, which lists the tables or one table's columns and keys; and `describe`, which returns the columns a statement would produce | `nf`'s PostgreSQL adapter, from the build in `dist/` |

All three sign on as `bench_reader`, a role that holds `SELECT` on the benchmark's tables and no other privilege on them. Arms A and B share a pool of connections across questions, so the harness runs each of their statements alone in a read-only transaction that it always rolls back, and then resets the session with `DISCARD ALL`. A statement such as `SET default_transaction_read_only = off` or `SET statement_timeout = 0` therefore lasts only as long as itself, and cannot open the way to a write or change what a later question sees. The `nf` arm reads through `nf`'s PostgreSQL adapter, which already runs every read in a read-only transaction that it rolls back, and which connects afresh for each script. Each arm ends a question by calling `submit_answer` with the id of an earlier tool result, such as `r3`. The harness takes that result's rows as the answer, so no arm types its answer twice and no answer is executed a second time. A code or script result becomes rows this way: an array of arrays is used as it is, an array of objects gives each object's values in order, and a single value becomes one row with one column.

A statement in arms A and B returns at most 10,000 rows, and so does a call in an `nf` script that sets no limit of its own. A script can set a higher limit, and code in arm B can call `execute_sql` more than once, so the harness scores only the first 10,000 rows of a submitted answer in every arm, and every arm's instructions say so. `nf` also limits each run to 100,000 rows read and a result of 1,000,000 bytes by default. Arms A and B have neither limit, so the `nf` arm lifts both; otherwise an answer of 10,000 wide rows would fail in `nf` alone. The `nf` arm keeps `nf`'s default budgets of 200 statements and 120 seconds per script. The model, however, sees at most 20,000 characters of each tool result, so a large result reaches it cut short, with a note saying so. Because arm B returns rows as objects, two columns with the same name collapse into one key; its instructions therefore ask the model to give every column a distinct name. Arm A keeps both columns, and `nf` reports the duplicate as an error.

The `nf` arm is a baseline, not the design's arm C: the workspace, catalog content and field notes that arm C adds arrive in phase 3. The model in this arm sees the script API from [spec/script.d.ts](../spec/script.d.ts) in its instructions, and sees each envelope without the fields that are the same on every run (the run id, the script's hash, the sources and the budget).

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
| BEAVER | The 121 questions and gold SQL of the `dw` database | `dev_dw.json` in [peterbaile/beaver](https://github.com/peterbaile/beaver) at commit `bccdeb66` | MIT |
| BEAVER | The rows of the `dw` database (97 tables, about 9.8 million rows) | `test_database/dw/dw.sqlite` in [target-benchmark/beaver-corpus](https://huggingface.co/datasets/target-benchmark/beaver-corpus) at revision `8b683135` | Not stated by the mirror; the data is BEAVER's, which is MIT |

`fetch.mjs` reads only the two entries it needs from the 800 MB BIRD archive, through HTTP range requests, so it downloads about 230 MB of it.

BEAVER is the private-schema set because its databases come from a real enterprise data warehouse whose schema is not on the public web. Its authors publish the data as a MySQL dump on Google Drive and as a Hugging Face set that needs an account and an accepted agreement, and neither is a PostgreSQL dump. The harness therefore loads the ungated SQLite copy that the TARGET benchmark mirrors, converting its tables to PostgreSQL. Its gold SQL is written for MySQL, and 40 of the 121 gold queries fail in PostgreSQL, so [data-fixes/beaver-gold.json](data-fixes/beaver-gold.json) changes some of them, keeping each original query beside its change. It ports the ones whose translation is mechanical, fixes the ones that run but give a wrong answer in PostgreSQL, such as those that compare dates stored as text alphabetically, and drops the questions whose gold answer cannot be trusted, each with its reason. `fetch.mjs` applies the file when it builds the questions, and refuses an entry whose original query is not the dataset's. It then runs each gold query in PostgreSQL, and the harness asks only the questions whose gold query runs and returns between 1 and 10,000 rows, because only the first 10,000 rows of an answer count and no answer could match a larger gold. [results/README.md](results/README.md) explains the changes. The harness uses the `dw` database only. BEAVER's other questions are about five OpenStack databases, one of which is 1.9 GB, and they would need a second schema description in the prompt.

## Untrusted data

Every download is untrusted data. Each dataset gets its own directory under `bench/data/`, which git ignores, and nothing in it is executed. The URL of the BIRD archive is not pinned to a revision, so `fetch.mjs` pins the SHA-256 of the two files it takes from it, the digests of the copies read on 5 December 2026, and checks them after the download and again before each load or check. A changed file stops the script.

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

`npm run bench` builds `nf` and runs every usable question through every arm. It writes `bench/results/baseline-<date>.json` and prints a table with one row per arm. These options change what it runs:

| Option | Effect |
|---|---|
| `--estimate [N]` | Run N questions per arm (default 3) and print the projected cost of a full run. The results file is `estimate-<date>.json` |
| `--limit N` | Run the first N usable questions of each set |
| `--dataset bird\|beaver\|all` | The sets to ask (default `all`) |
| `--arms A,B,nf` | The arms to run (default all three) |
| `--questions id,id` | Run these questions only, such as `bird-12,beaver-dw-3` |
| `--model` | The model (default `claude-sonnet-5-5`). It must have a price in [lib/prices.mjs](lib/prices.mjs) |
| `--effort` | The model's effort, `low` to `max` (default `medium`), the same for every arm |
| `--max-turns N` | The most model turns per question (default 20) |
| `--concurrency N` | Questions in flight at once (default 4) |
| `--name` | The results file's name, in place of `baseline-<date>` |
| `--transcripts` | Keep every conversation in the results file |
| `--resume` | Carry on with the run of the same name from its progress file, described below |
| `--max-spend USD` | Start no new question once the run has spent this many dollars |

A full run, without `--estimate`, `--limit` or `--questions`, asks the questions in an order shuffled with `--seed`, and runs every arm of a question one after another. The spend limit stops the run only before a question that no arm has started, and a question once started runs all its arms, so a run that `--max-spend` stops early leaves a sample from both sets in which every arm answered the same questions. The runs in flight and the remaining arms of the questions already started can therefore take the total a little past the limit; with the default concurrency that is a few cents.

Each finished question and arm is appended to the progress file `bench/data/runs/<name>.jsonl` as soon as it ends. After a crash, run the same command with `--resume`, and with `--name` if the first run took its name from the date: the harness reads the file, asks only the questions and arms that are missing or that ended in a harness or API error, and counts the cost of every line in the file, retried ones included, in the spend. It refuses to resume a file made with another model, effort, turn limit or `--transcripts` setting. A question that was in flight when the process died is asked again, and the tokens it had used are not counted. A run without `--resume` starts its progress file afresh, so leave the flag out only when the earlier progress should be thrown away.

A question ends when the model calls `submit_answer`, when it stops twice without calling a tool (the harness reminds it once to submit), when it reaches the turn limit, or when the model refuses. The results file records which, under `stop`. A refused request counts as a wrong answer: the harness does not turn on the API's fallback to another model, because a second model would mix two models' results.

## Last estimate

On 2026-12-05, with Claude Sonnet 5.5 at effort `medium`, an estimate of three questions per arm (seed 1) on the full load in the host server projected a run of the 581 usable questions (all 500 of BIRD's and 81 of BEAVER's 121) at $46.43 for the three arms: $7.26 for A, $7.01 for B and $32.16 for `nf`. It spent $0.25. The full run that followed cost $34.04, about a quarter less than projected, because the three sampled `nf` questions happened to cost twice the arm's mean; [results/README.md](results/README.md) records that run. With three questions a projection is rough, so set `--max-spend` on a full run rather than trusting the estimate alone.

An earlier estimate on the same day, of three questions per arm (seed 7) on the partial load above, projected a full run of all 500 BIRD questions and all 121 BEAVER questions at about $38 for the three arms: $8.37 for A, $7.79 for B and $22.23 for `nf`. An earlier estimate of two questions per arm, made before the harness cached the instructions across questions, projected $49. Most of the `nf` arm's extra cost is input: its instructions include the script API, and its catalog and envelopes are longer than the rows that arms A and B return.
