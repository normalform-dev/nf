# Db2 for i

This page connects `nf` to Db2 for i on an IBM i and runs the example revenue script there, which gives the same figures as on the PostgreSQL sample database. You first load the sample shop into a library of its own on the IBM i, and then add the IBM i as a source in `nf.yaml` and run the script.

`nf` reaches the IBM i through the `mapepire` source type. For each source, `nf` starts the Mapepire server as a Java process on your own machine, and that server connects to the IBM i with the IBM Toolbox for Java JDBC driver (jt400). Nothing is installed on the IBM i. If your IBM i already runs a Mapepire server, `nf` can connect to it instead, and then needs neither Java nor the build: see [Use a Mapepire server on the IBM i](#use-a-mapepire-server-on-the-ibm-i).

## What you need

- `nf` built as the [quickstart](quickstart.md#build-nf) describes, in a clone of this repository.
- Java 8 or later (`java -version`), Maven 3 (`mvn -version`), and git with read access to `github.com/normalform-dev/nf-jdbc-bridge`.
- An IBM i whose database host server is running, which you can start with `STRHOSTSVR SERVER(*DATABASE)`.
- A user profile and password on that IBM i. To load the sample shop, the profile must be able to create a library, or you need an empty library that it may create tables in.

## Build the Mapepire server

Build the server and fetch the JDBC drivers:

```bash
scripts/build-mapepire.sh
```

The script writes `mapepire-server.jar`, `jt400.jar` and `postgresql.jar` to `.nf/mapepire` in the repository, which is where `nf` looks for them unless a source names them. To keep them somewhere else, set `NF_MAPEPIRE_DIR` both when you run the script and when you run `nf`.

The script is part of the nf repository and is not in the installed package. If you installed `nf` from a package rather than running it from a clone, run the script in a clone of the repository with `NF_MAPEPIRE_DIR` set to a folder outside `node_modules`, such as `~/.nf/mapepire`, and set the same `NF_MAPEPIRE_DIR` when you run `nf`, or name the jars with `jar` and `driver` in `nf.yaml`. The default folder of an installed `nf` sits inside its package in `node_modules`, which `npm install` replaces, so jars kept there are lost at the next install.

## Load the sample shop

Put the IBM i's host name and the profile in your shell's environment. Replace `ibmi.example.com` and `NFREADER` with your own:

```bash
export DB2i_HOST=ibmi.example.com DB2i_USER=NFREADER
read -rs DB2i_PASS && export DB2i_PASS
```

Then load the shop:

```bash
node examples/mapepire/seed-ibmi.mjs
```

The script creates the library `NFSCRATCH` when it does not exist, creates the four shop tables in it, and loads the same rows as the PostgreSQL sample. It prints `{"library":"NFSCRATCH","regions":5,"customers":2000,"orders":20000,"order_lines":60000}`. Set `NF_IBMI_LIBRARY` to use another library.

> **Warning:** The script drops and recreates the tables `regions`, `customers`, `orders` and `order_lines` in the library, so point it at a library that holds nothing you want to keep.

## Add the source

Add a source of `type: mapepire` with `engine: db2i` to your `nf.yaml`:

```yaml
sources:
  ibmi:
    type: mapepire
    engine: db2i
    host: ${DB2i_HOST}
    user: ${DB2i_USER}
    password: ${DB2i_PASS}
    library: NFSCRATCH
    allowWritableReader: true
```

`library` is the library that unqualified table names refer to, so a script can write `FROM orders`. `nf` finds the jars where the build put them; if you keep them elsewhere, set `jar` and `driver` to their paths, relative to the folder that holds `nf.yaml`. The repository's [examples/mapepire/nf.yaml](../examples/mapepire/nf.yaml) holds this source.

`allowWritableReader: true` is required. `nf` cannot prove that a Db2 for i profile may only read, because objects often grant `*PUBLIC` the `*CHANGE` authority, so it reports every profile as one that may write and refuses to sign on unless the source accepts that. `nf` also refuses a profile with `*ALLOBJ`, `*SECADM` or `*SERVICE`, such as a `*SECOFR` profile, unless the source also sets `allowSpecialAuthorities: true`. [Security](security.md#db2-for-i) explains what still keeps a run from writing, and how to choose the profile.

## Use a Mapepire server on the IBM i

If the IBM i runs a Mapepire server, which listens on port 8076 unless its administrator chose another port, give the source a `server` map. `nf` then connects to that server over a secure WebSocket with mapepire-js, instead of starting a server of its own, so you can skip [Build the Mapepire server](#build-the-mapepire-server):

```yaml
sources:
  ibmi:
    type: mapepire
    engine: db2i
    host: ibmi.example.com
    user: ${DB2i_USER}
    password: ${DB2i_PASS}
    library: NFSCRATCH
    server:
      port: 8076
    allowWritableReader: true
```

`host` must be a name that the server's certificate lists, because `nf` checks the certificate and stops with `SIGN_ON_FAILED` when the name does not match. When a public certificate authority, such as Let's Encrypt, did not sign the certificate, save the certificate as a PEM file and set `ca` under `server` to its path, relative to the folder that holds `nf.yaml`. A source with `server` cannot also set `jar`, `driver`, `java`, `url` or `port`, because the Mapepire server opens the database connection on the IBM i itself.

The standard Mapepire server lacks a few requests that `nf`'s own build of the server adds, so `nf` does the same work in other ways. A run gives the same result through either server, except that `describe()` gives no `scale` for a decimal column, because the standard server leaves the precision and scale out of a prepared statement's description:

- `nf` reads the catalog through the IBM i catalog procedures, such as `SYSIBM.SQLTABLES` and `SYSIBM.SQLCOLUMNS`.
- `nf` rolls back after each statement with the CL command `ROLLBACK`, which it runs through `QSYS2.QCMDEXC`, because the reading connection refuses the SQL statement `ROLLBACK`.
- To stop a statement that passes its deadline, `nf` opens a second connection and calls `QSYS2.CANCEL_SQL` with the reader's database job. `nf` sends the cancel up to three times while the statement still runs. Some statements do not stop for `QSYS2.CANCEL_SQL`, such as a query of `QSYS2.RECORD_LOCK_INFO`, and IBM i refuses the cancel when the profile is not allowed to make it. Such a statement runs on after the run ends, until it finishes or until someone ends its job, because closing the WebSocket does not stop a statement on the IBM i.

## Run the revenue script

Run the script against the new source, in the shell that holds the three variables:

```bash
npx nf run examples/scripts/revenue.ts --config examples/mapepire/nf.yaml --source ibmi --args '{"year":2025}'
```

The first run takes a few seconds longer than on PostgreSQL, because `nf` starts Java and signs on to the IBM i. On stderr, `nf` prints the same progress lines as on PostgreSQL:

```text
▸ Aggregate
  q1 · ibmi · revenue by region and month · 60 rows · 283 ms
  q2 · ibmi · top 5 customers · 5 rows · 557 ms
```

## Check it works

The run worked if the envelope's `ok` is `true`, Central's revenue in `result.byRegion` is `1463915.10`, and the exit code is `0`. The source in the envelope looks like this:

```json
{
  "name": "ibmi",
  "engine": "db2i",
  "version": "7.4",
  "level": 2,
  "contract": "1.0",
  "identity": { "user": "NFREADER", "can_write": true },
  "read_only": ["transaction"],
  "job": "123456/QUSER/QZDASOINIT"
}
```

`job` is the database job on the IBM i that the reader signed on in, which you can find with `WRKACTJOB` or `QSYS2.ACTIVE_JOB_INFO` while the run lasts. If a statement passes its deadline and the Mapepire server does not answer the cancel, `nf` starts a new server, and the reads after that run in a new job that `job` does not name. `warnings` also carries a line saying that the reading identity may write, which every run on this source prints.

## What differs from PostgreSQL

A Db2 for i source reaches conformance level 2, so it reads but cannot propose or apply changes: Db2 for i has no `RETURNING` clause on `UPDATE` and `DELETE`, which `propose` needs. `nf` refuses a `writer` on this source. Scripts that run on both engines need to keep a few rules in mind:

- Db2 for i folds unquoted names to upper case. A result column whose name has no lower-case letter arrives in lower case, so `SELECT name AS region` gives the key `region` on both engines. `nf catalog` shows names as Db2 stores them, such as `ORDER_DATE`, while `nf types` names each field as the key the column has in a row, such as `order_date`, so that the type check accepts `r.order_date` and rejects `r.ORDER_DATE`.
- `GROUP BY` takes expressions, not column positions such as `GROUP BY 1`. To limit rows, use `sql.limit(n)`, which writes `FETCH FIRST n ROWS ONLY` on Db2 for i.
- `explain()` gives no row estimate, so `nf` does not apply the `estimatedRows` budget to this source's statements.
- The user profile is the command surface. A `CALL` of a procedure, `QSYS2.QCMDEXC` and the other system services run whenever the profile's authority allows them. In every mode, `nf` refuses `SET` and JDBC escape clauses such as `{call X}` or `{fn UCASE(x)}`, and whatever the source's `block` list names. [Security](security.md#db2-for-i) shows how to block `CALL`, `QCMDEXC` or a service, and the [reference](reference.md#the-guard-of-observe-mode) lists the system routines that act outside the statement.

## Next steps

- [Security](security.md#db2-for-i) explains what keeps a run read-only on Db2 for i and how to set up the profile.
- The [reference](reference.md#nfyaml) lists every field of a `mapepire` source.
- [Answer a question](guides/answer-a-question.md) shows how to write a script of your own.
