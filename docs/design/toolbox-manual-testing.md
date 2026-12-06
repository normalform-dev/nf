# Manual test: type: toolbox sources

This guide walks through the `type: toolbox` feature by hand, one step at a time, on the sample shop in the compose container. Each step gives the command and what you should see. Run every command from the root of this worktree, in one shell, because later steps reuse the variables that earlier steps set.

The steps take about fifteen minutes, most of it the first sidecar build. Part 1 sets up, part 2 uses the feature as a person would, part 3 checks that it refuses what it should, and part 4 runs the automated suites.

## Part 1: set up

### 1. Start the database

Start the existing PostgreSQL container:

```bash
podman start normalform-postgres-1
```

It prints the container's name. Do not use `npm run db:up`, which recreates the container.

### 2. Make your own copy of the shop

Seed a database for this test, so that nothing else changes under you:

```bash
node scripts/test-db.mjs shop_manual
```

It prints `{"database":"shop_manual","regions":5,"customers":2000,"orders":20000,"order_lines":60000}`. Point `nf` at it for the rest of the session:

```bash
export NF_PGDATABASE=shop_manual
```

### 3. Build nf and the sidecar

Install, build `nf`, then build the Toolbox sidecar:

```bash
npm ci && npm run build
```

```bash
npm run build:toolbox
```

The second command prints the binary's path, ending in `.nf/toolbox/nf-toolbox-sidecar`. The first build downloads Toolbox's Go modules and takes about a minute; `go version` must show 1.21 or newer, and Go fetches 1.27.4 itself if needed.

### 4. Look at the two files

Read the configuration the rest of the guide uses:

```bash
cat examples/toolbox/nf.yaml examples/toolbox/tools.yaml
```

`nf.yaml` names `tools.yaml` and its source `shop-pg`, and carries a long `block:` list. `tools.yaml` holds the connection, a `postgres-sql` tool named `region-revenue`, and Toolbox's prebuilt `postgres-list-tables` tool. Note that the Toolbox file writes defaults as `${NAME:default}`, with one colon.

Make a scratch folder for the scripts below:

```bash
export T=$(mktemp -d) C=examples/toolbox/nf.yaml
```

## Part 2: use it

### 5. Check the source

Ask `nf` to start the sidecar, sign on and check the identity:

```bash
npx nf sources --check --config $C | jq '.sources[] | {name, type, level, check}'
```

You should see `"type": "toolbox"`, `"level": 2`, and a `check` with `"ok": true` and the identity `nf_reader`, `"safe": true`, `"can_write": false`.

### 6. Run plain SQL

Run the first example script against the Toolbox source:

```bash
npx nf run examples/scripts/first-query.ts --config $C --quiet | jq '{ok, result, sources: [.sources[] | {name, level, read_only}]}'
```

The result is `{"regions": 5, "customers": 2000, "orders": 20000, "order_lines": 60000}`, the source is level 2, and `read_only` is `["identity", "transaction"]`.

### 7. Call a Toolbox tool and check it with SQL

Run the example that calls `region-revenue` and repeats the sum in SQL:

```bash
npx nf run examples/toolbox/region-revenue.ts --config $C --quiet | jq '{ok, result, evidence: [.evidence[] | {ref, kind, tool, params}]}'
```

The result is `{"tool": 2912040.92, "sql": 2912040.92}`. The evidence has a `tool` entry `q1` with `params: [{"region": "Central"}]` and a `sql` entry `q2`.

### 8. Call a prebuilt Toolbox tool

Write a script that calls `list-tables`, which is Toolbox code rather than SQL in the file:

```bash
cat > $T/list-tables.ts <<'EOF'
export const meta = { name: "list-tables", description: "Toolbox's prebuilt list-tables tool" } satisfies ScriptMeta;
export default async () => {
  const rows = await tools["list-tables"]({});
  return { tables: rows.map((r) => r.object_name), columns: rows.columns.map((c) => `${c.name}:${c.type}`) };
};
EOF
npx nf run $T/list-tables.ts --config $C --quiet | jq '.result'
```

The result lists the shop's four tables, and the columns `schema_name:text`, `object_name:text` and `object_details:json`. The types come from the values, because Toolbox returns none.

### 9. Read the catalog

List the tables, then the columns of one:

```bash
npx nf catalog --config $C | jq '.tables'
```

```bash
npx nf catalog orders --config $C | jq '[.columns[] | {name, type, primaryKey}]'
```

The first shows `customers`, `order_lines`, `orders` and `regions`. The second shows `orders`' columns with `id` as the primary key.

### 10. Run two statements at once

Run two 2-second statements in parallel and time it:

```bash
cat > $T/parallel.ts <<'EOF'
export const meta = { name: "parallel", description: "two slow statements at once" } satisfies ScriptMeta;
export default async () => {
  const [a, b] = await parallel([() => sql`SELECT pg_sleep(2), 1 AS n`, () => sql`SELECT pg_sleep(2), 2 AS n`]);
  return [a[0].n, b[0].n];
};
EOF
time (npx nf run $T/parallel.ts --config $C --quiet | jq -c '{ok, result}')
```

The result is `[1, 2]` and the time is about 2.5 seconds, not 4, because the sidecar gives each statement its own connection.

### 11. Replay a run

Run the tool example again, keep its run id, and replay it:

```bash
export ID=$(npx nf run examples/toolbox/region-revenue.ts --config $C --quiet | jq -r .run.id)
npx nf run examples/toolbox/region-revenue.ts --config $C --quiet --replay $ID | jq -c '{ok, result, cached: [.evidence[].cached]}'
```

The replay returns the same result with `cached: [true, true]`, and it starts no sidecar.

## Part 3: check what it refuses

### 12. A routine on the block list

Try to take a session lock:

```bash
cat > $T/lock.ts <<'EOF'
export const meta = { name: "lock", description: "take a session lock" } satisfies ScriptMeta;
export default async () => sql`SELECT pg_advisory_lock(42)`;
EOF
npx nf run $T/lock.ts --config $C --quiet | jq -c '.error | {code, message}'
```

The error is `READ_ONLY`, saying that `pg_advisory_lock` is on the block list of source `shop`. Nothing reached the database.

### 13. A write

Try an `UPDATE`:

```bash
cat > $T/write.ts <<'EOF'
export const meta = { name: "write", description: "try to change a row" } satisfies ScriptMeta;
export default async () => sql`UPDATE regions SET name = name WHERE id = 1`;
EOF
npx nf run $T/write.ts --config $C --quiet | jq -c '.error | {code, sqlstate, message}'
```

PostgreSQL refuses it: `READ_ONLY`, SQLSTATE `25006`, "cannot execute UPDATE in a read-only transaction".

### 14. Propose mode

Try to propose the same change:

```bash
cat > $T/propose.ts <<'EOF'
export const meta = { name: "propose", description: "propose a change" } satisfies ScriptMeta;
export default async () => propose(sql`UPDATE regions SET name = name WHERE id = 1`);
EOF
npx nf run $T/propose.ts --config $C --quiet --mode propose | jq -c '.error | {code, message}'
```

The error is `REFUSED`: the source has no writer identity, because a Toolbox source is level 2.

### 15. The time budget

Run a 30-second statement with a 2-second budget:

```bash
cat > $T/slow.ts <<'EOF'
export const meta = { name: "slow", description: "a statement that outlives the budget" } satisfies ScriptMeta;
export default async () => sql`SELECT pg_sleep(30)`;
EOF
time (npx nf run $T/slow.ts --config $C --quiet --budget seconds=2 | jq -c '.error | {code, message}')
```

The error is `TIME_EXCEEDED` after about 2.5 seconds; the sidecar cancelled the statement on the server.

### 16. The sidecar is not built

Point `nf` at a folder without the binary:

```bash
NF_TOOLBOX_DIR=$T/nowhere npx nf run examples/scripts/first-query.ts --config $C --quiet | jq -c '.error | {code, next}'
```

The error is `BAD_CONFIG`, and `next` says to run `npm run build:toolbox`.

### 17. A wrong password

Override the password that the Toolbox file reads:

```bash
NF_READER_PASSWORD=wrong npx nf run examples/scripts/first-query.ts --config $C --quiet | jq -c '.error | {code, message}'
```

The error is `SIGN_ON_FAILED`, with PostgreSQL's "password authentication failed for user nf_reader".

### 18. A source the file does not have

Make a configuration of your own beside a copy of the Toolbox file:

```bash
mkdir $T/cfg && cp examples/toolbox/tools.yaml $T/cfg/
printf 'sources:\n  shop:\n    type: toolbox\n    file: tools.yaml\n    source: no-such-source\n' > $T/cfg/nf.yaml
npx nf run examples/scripts/first-query.ts --config $T/cfg/nf.yaml --quiet | jq -c '.error | {code, message}'
```

The error is `BAD_CONFIG`: "there is no source named no-such-source", with the file's path.

### 19. A field a toolbox source does not take

Add a connection field to the source:

```bash
printf 'sources:\n  shop:\n    type: toolbox\n    file: tools.yaml\n    host: localhost\n' > $T/cfg/nf.yaml
npx nf sources --config $T/cfg/nf.yaml
```

`nf` stops with `BAD_CONFIG`: `host` is not a field of a toolbox source, which takes `type, file, source, restricted, notes, block`.

### 20. Restricted columns with attached tools

Restrict a column on a source whose file has tools:

```bash
printf 'sources:\n  shop:\n    type: toolbox\n    file: tools.yaml\n    restricted: [public.customers.name]\n' > $T/cfg/nf.yaml
npx nf run examples/scripts/first-query.ts --config $T/cfg/nf.yaml --quiet | jq -c '.error | {code, message}'
```

The error is `BAD_CONFIG`: the source restricts columns, so its Toolbox tools cannot run. This happens even though the script calls no tool.

### 21. A tool the sidecar leaves out

Add a tool that needs an auth service:

```bash
cat >> $T/cfg/tools.yaml <<'EOF'
---
kind: tool
name: signed-in-revenue
type: postgres-sql
source: shop-pg
description: Revenue, for signed-in callers only.
authRequired: [my-auth]
statement: SELECT 1 AS one
EOF
printf 'sources:\n  shop:\n    type: toolbox\n    file: tools.yaml\n' > $T/cfg/nf.yaml
npx nf run examples/toolbox/region-revenue.ts --config $T/cfg/nf.yaml --quiet | jq -c '{ok, warnings}'
```

The run succeeds, and `warnings` says that tool `signed-in-revenue` is left out because it needs an authService.

### 22. No sidecar is left running

After all of the above:

```bash
pgrep -fl nf-toolbox-sidecar || echo "no sidecar left running"
```

It prints `no sidecar left running`.

## Part 4: the automated suites

Run the four suites against your database. The PostgreSQL suites reseed it.

```bash
npm run typecheck && npm test
```

```bash
NF_PGDATABASE=shop_manual npm run test:pg
```

```bash
NF_PGDATABASE=shop_manual npm run test:toolbox
```

`npm test` passes 941 tests and `test:pg` passes 305. `test:toolbox` passes 152 and skips 47, and passes the 12 tests of `test/toolbox/mysql.test.ts` too when MySQL is running, as [MCP Toolbox sources](../dbs/toolbox.md#mysql) shows. The 47 skipped tests are the PostgreSQL tests that need a writer, the native guard list, effects analysis or native settings, listed by reason in `test/toolbox/not-on-toolbox.ts`.

## Clean up

Remove the scratch folder and the test database:

```bash
rm -rf $T && podman exec normalform-postgres-1 psql -U postgres -c 'DROP DATABASE shop_manual'
```
