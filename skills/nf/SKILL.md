---
name: nf
description: Run SQL on the databases configured for this project with the nf command. Use it whenever a task needs to read from or ask a question of a SQL database.
---

# nf

`nf` runs one SQL statement against a source configured in `nf.yaml` and prints the rows. `nf sources` lists the sources and their drivers, and `nf --help` lists every option. Read the help once before the first query.

- Find tables and columns by querying the database's own catalog, such as `information_schema` on PostgreSQL or `QSYS2.SYSTABLES` and `QSYS2.SYSCOLUMNS` on Db2 for i.
- Each call is a shell command, so you can run independent calls in parallel with `&` and `wait`, pipe `--json` output to `jq`, and save a sequence of calls as a bash script that takes its inputs as arguments and passes them with `-p`.
- In a project that depends on the `normalform` package, a TypeScript or JavaScript script can use the same sources with `import { source } from "normalform"`; `nf --help` shows the calls.
- A read-only source refuses writes. A failed statement prints the database's error and SQLSTATE on stderr and exits 1.
