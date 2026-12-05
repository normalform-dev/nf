# Rerun the benchmark

This guide takes you from a fresh clone to a rerun of the full benchmark of phase 3, a comparison of your results with the committed ones, and a pull request that adds your results beside the original. You need Node and an Anthropic API key; the guide starts its own PostgreSQL server from an npm package, so you need neither Docker nor a PostgreSQL install. [README.md](README.md) explains what the benchmark measures, its four arms and its kill criterion, and this page assumes only that you have skimmed it.

The rerun has four stages: load the data, estimate the cost, run the two phases, and compare and submit.

## What you need

- Node 22.18 or later, on macOS or Linux. The commands below are for a POSIX shell.
- An Anthropic API key with access to `claude-sonnet-5-5`, the model of the original run, and with enough credit for the estimate the harness prints in step 2.
- About 10 GB of free disk. The downloads take about 2.5 GB, and the loaded databases about 5 GB.
- A GitHub account that can read [normalform-dev/nf](https://github.com/normalform-dev/nf) and fork it, to submit your results by pull request. The [`gh`](https://cli.github.com) command line tool makes step 5 shorter but is optional.

## What a rerun costs and how long it takes

The cost of the full benchmark comes from the estimate in step 2, which samples a few questions per arm and projects the whole run. Read its total before you go on. As a guide, the phase 1 baseline asked arms A, B and `nf` 581 questions each for $34.04, and the design capped the original phase 3 run at $100, a cap that assumed arms A, B and `nf` would mostly reuse the baseline's records. A rerun asks those arms afresh, as step 3 explains, so it costs more than the original run did.

The baseline's 1,743 runs took about half an hour with 8 questions in flight (`--concurrency 8`), or about an hour at the default of 4. A rerun of phase 3 asks about as many runs, 181 in the warm-up and 4 × 418 in the measure phase, but how long arm C's runs take has not been measured yet. The download of BEAVER's 2.26 GB file took three minutes on one connection; the BIRD download and the load of both sets have not been timed.

## 1. Get the code and the data

Clone the repository and install its dependencies:

```bash
git clone https://github.com/normalform-dev/nf.git
cd nf
npm ci
```

Start the benchmark's PostgreSQL server, which runs from the `embedded-postgres` package with its data in `bench/data/pg`:

```bash
export "$(node bench/pg.mjs start)"
```

The command prints `NF_BENCH_PG_URL=postgres://postgres:<password>@127.0.0.1:54339`, and `export` puts it in your shell, so every later command uses that server. In a new shell, run the same line again; the server keeps running until `node bench/pg.mjs stop`.

Download the datasets, load them and check every gold query:

```bash
node bench/fetch.mjs
```

`fetch.mjs` checks every file it keeps against the SHA-256 that it pins, and stops if one differs, so you load the same bytes as the original run. When it finishes, it prints how many questions each set can use. With the data as it stood on 5 December 2026, all 500 of BIRD's questions and 99 of BEAVER's 121 are usable.

## 2. Build and estimate

Build `nf`, which arms `nf` and C drive, and give the harness your API key:

```bash
npm run build
export ANTHROPIC_API_KEY=<your key>
```

Estimate the cost of both phases:

```bash
node bench/run.mjs --phase full --estimate 3 --no-reuse
```

The estimate asks three questions per arm, which cost $0.25 for the baseline's three arms, and ends with a line `all arms: $<total> for the warm-up and the measure phase`. With three questions per arm the projection is rough; the baseline's own estimate was a quarter too high. Choose a spending limit above that total, such as one and a half times it, for step 3.

## 3. Run the full benchmark

Pick a name for your run, made of letters, digits, `.`, `_` and `-`, such as your GitHub user name and the date. Then run the warm-up and the measure phase with the same name and seed:

```bash
NAME=rerun-<your-github-user>-<yyyy-mm-dd>
node bench/run.mjs --phase warmup --name "$NAME" --max-spend <limit>
node bench/run.mjs --phase measure --name "$NAME" --no-reuse --max-spend <limit>
```

The warm-up asks arm C 181 questions and then accepts the field notes whose evidence holds. The measure phase asks all four arms the other 418 questions, prints each arm's accuracy and the kill criterion's verdict, and writes `bench/results/$NAME-warmup.json` and `bench/results/$NAME-measure.json`. The default seed, 1, is the one that [README.md](README.md#how-to-run-it) runs the original with, and the same seed gives the same split into warm-up and measured questions; if the original's results file records another `seed`, pass it with `--seed` to both commands.

`--no-reuse` makes the measure phase ask arms A, B and `nf` itself. Without it, the measure phase takes most of those arms' records from the committed baseline instead, so your results file would compare your arm C with the original's arm B, and only arm C would be your own measurement. Use it unless you only want to rerun arm C at a lower cost.

The measure phase counts the warm-up's spend toward `--max-spend`, so one limit on both commands bounds the whole run. If a run stops, because of the limit, a crash or an API error, run the same command again with `--resume` added; the harness asks only what is missing. A run that the limit stops for good gives a partial result and no verdict. If the API answers with rate-limit errors, lower `--concurrency`.

When you are done, stop the server:

```bash
node bench/pg.mjs stop
```

## 4. Compare with the committed results

Compare your measure phase with the original one. Its results file is in `bench/results/`, and [results/README.md](results/README.md) names it once the original run is committed:

```bash
node bench/compare.mjs bench/results/full-<date>-measure.json bench/results/$NAME-measure.json
```

The script prints three parts:

- **Settings**: the model, effort, turn limit, seed, harness commit, Node and PostgreSQL versions of the two runs, with a `*` beside each one that differs or that a file does not record. The files that the harness wrote before it recorded the seed and its version, such as the baseline of 5 December 2026, show "not recorded" there.
- **Accuracy**: for each arm, overall and per dataset, the share of questions answered correctly and correctly as a set, on the questions both files answered, and your accuracy minus the original's in percentage points. A question that ended in a harness or API error in either file is counted under `errors` and left out.
- **The kill criterion**: each file's verdict on BEAVER, which decides, and on BIRD, which is reported beside it, and whether the two verdicts agree. When either file is partial, or records no verdict, the script says it cannot compare them, because a partial run reached no decision.

A model's answers vary from run to run, so expect each arm's accuracy to differ by a few points. How much it varies has not been measured, which is one reason a rerun is useful. A disagreement in the BEAVER verdict matters more than any single accuracy figure, because the verdict decides whether catalog content and field notes stay on by default.

## 5. Submit your rerun

Move your two results files into a folder of their own, named with your GitHub user name and the date of the run:

```bash
mkdir -p bench/results/reruns/<your-github-user>-<yyyy-mm-dd>
mv bench/results/$NAME-warmup.json bench/results/$NAME-measure.json bench/results/reruns/<your-github-user>-<yyyy-mm-dd>/
```

Move them only after the measure phase has finished, because it reads the warm-up's file from `bench/results/`. Then add a `README.md` to the folder:

```markdown
# Rerun by <your-github-user>, <yyyy-mm-dd>

- Commit: <the harness commit from the results file>
- Machine: <OS and version, CPU, memory>
- Node: <node --version>
- PostgreSQL: <the embedded server from bench/pg.mjs, or another server and its version>
- Model and settings: <model, effort, max turns, seed, concurrency>
- Commands: <the exact commands of steps 2 and 3, flags included>
- Spend: <the total the measure phase printed>
- Anything that differed from bench/RERUN.md: <or "nothing">

## Comparison

<the output of node bench/compare.mjs>
```

Fork [normalform-dev/nf](https://github.com/normalform-dev/nf) on GitHub, then commit only the folder to a branch and push it to your fork. The `gh` command line tool does both in a few lines:

```bash
gh repo fork --remote --remote-name fork
git checkout -b rerun/<your-github-user>-<yyyy-mm-dd>
git add bench/results/reruns/<your-github-user>-<yyyy-mm-dd>
git commit -m "Rerun of the phase 3 benchmark by <your-github-user>"
git push -u fork HEAD
```

Open a pull request from that branch into `main` of normalform-dev/nf:

```bash
gh pr create --repo normalform-dev/nf --base main --title "Rerun of the phase 3 benchmark by <your-github-user>" --body-file bench/results/reruns/<your-github-user>-<yyyy-mm-dd>/README.md
```

Without `gh`, fork the repository on its GitHub page, push the branch to your fork with `git push`, and open the pull request from the fork's page. Leave `bench/data/` out of the commit: it holds the downloads, the database server and its password, and git ignores it.

## What a rerun depends on

A rerun repeats the original only when these match. Every results file that `bench/run.mjs` writes records the settings in its first lines, and `bench/compare.mjs` shows them side by side.

| What | Where it is fixed | What the results file records |
|---|---|---|
| The datasets | `bench/fetch.mjs` pins each source to a revision where the host allows it, and the SHA-256 of every file it keeps; [README.md](README.md#the-datasets) lists the sources | Nothing beyond the commit, which holds the pins |
| The gold fixes for BEAVER | [data-fixes/beaver-gold.json](data-fixes/beaver-gold.json) | The commit |
| The harness | The repository | `harness.commit`, and `harness.modified`, which is true when a tracked file differed from that commit |
| The model, effort and turn limit | `--model` (default `claude-sonnet-5-5`), `--effort` (default `medium`), `--max-turns` (default 20) | `model`, `effort`, `max_turns` |
| The warm-up split and the order of questions | `--seed` (default 1) | `seed` |
| Node and PostgreSQL | Your machine, and the `embedded-postgres` version in `package-lock.json` | `node`, `postgres` |

BIRD's database dump comes from an archive whose URL names no revision. `fetch.mjs` reads only two files from it, checks each against its CRC-32 in the archive and against a pinned SHA-256, and never keeps the archive itself, so the archive as a whole has no checksum. If the host changes those two files, `fetch.mjs` stops rather than load them.

The Db2 for i extension of the benchmark, which phase 5 of [the roadmap](../docs/ROADMAP.md) also plans, is not part of this guide yet.
