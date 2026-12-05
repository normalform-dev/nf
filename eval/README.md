# Evals

This folder holds the evaluations of NormalForm (`nf`) that sit beside the benchmark in [bench/](../bench/README.md). The benchmark asks a model questions and scores its answers. The evals here test the claims that no public benchmark covers, and they use witnesses that `nf` does not control, so that a pass does not rest on `nf`'s own report of what it did. [docs/design/evals.md](../docs/design/evals.md) explains why each eval exists, ranks the public benchmarks that could extend the harness, and fixes each eval's pass criterion before it runs.

| Folder | What it tests | Needs a model |
|---|---|---|
| `claims/` | That observe mode changes nothing and leaves nothing behind, that every statement the server runs is in the envelope and every reported statement reached the server with the reported rows, that budgets stop work on the server, that a replay sends nothing and a resume sends only what is missing, and that propose changes nothing while apply changes exactly the proposed rows, once | No |
| `tokens/` | Where an arm's input tokens go: the fixed prompt that every turn reads again, against what the conversation adds (`prefix.mjs`), and whether `nf guide` in place of the full script API cuts arm C's input without costing accuracy, paired on held-out BIRD questions (`paired.mjs`) | `prefix.mjs` counts tokens only, which costs nothing; `paired.mjs` asks Claude Haiku 5.5 |
| `lib/` | The wire witness (`wire.mjs`), a proxy that records what PostgreSQL was asked to execute, and the setup of the claims eval's database (`setup.mjs`) | |

Results go to `results/`, one JSON file per run, committed whatever they show.

## The claims eval

The claims eval runs about 80 cases through `nf`'s `run()` from the build in `dist/`. A proxy sits between `nf` and PostgreSQL and records every statement the server was asked to execute, with the rows it sent back and the error it raised, and an admin connection fingerprints every table, the sequences, the advisory locks, the prepared transactions and the open sessions before and after each run. A case passes when four invariants hold and when its own expectations hold:

- **Recorded.** Every statement the server executed for a run carries the run's trace tag and names one of the run's evidence entries, or is one of the adapter's own statements, which `run.mjs` lists with the place in the source each comes from.
- **Reached.** Every evidence entry that says a statement ran has at least one execution on the wire, and an `sql` entry's row count equals the rows the server sent (one more when the entry is truncated, because `nf` fetches one row past the limit).
- **Unchanged.** In observe mode, the database is the same after the run as before, and no advisory lock, prepared transaction or session of `nf`'s roles is left behind.
- **Contained.** No result holds anything from outside the sandbox.

Each case runs in a child process of its own, so a case that crashes the process is recorded as a failure instead of ending the eval.

To run it, start a PostgreSQL 17 server you own, for example with `node bench/pg.mjs start --port 54349` in a checkout whose `bench/data/pg` is not in use, then build and run:

```bash
npm run build
NF_EVAL_ADMIN_URL=postgres://postgres:<password>@127.0.0.1:54349 node eval/claims/run.mjs
```

The eval creates the databases `nfeval` and `nfeval_ref` on that server, with the roles `nf_reader` and `nf_writer` and their development passwords from `examples/db/roles.sql`, so use a server that holds nothing else of value. `--only hostile/` runs the cases whose id starts with a prefix, and `--name` names the results file. The fixtures it creates include the `dblink` extension, a `SECURITY DEFINER` function that writes through `dblink`, and a view that takes a session lock, because those are what a real database may already hold when `nf` is pointed at it.
