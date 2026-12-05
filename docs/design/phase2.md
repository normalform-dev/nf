# Phase 2 design decisions

This note fixes the decisions behind the `mapepire` adapter and Db2 for i. [ROADMAP.md](../ROADMAP.md) says what phase 2 delivers and what its gate is, and [V1-LOG.md](../V1-LOG.md) records why each decision went the way it did. The Mapepire client this phase builds on is `src/adapters/mapepire/client.ts`, which is already on `main`.

## One adapter, engine profiles as data

`src/adapters/mapepire/index.ts` implements `spec/adapter.d.ts` (contract 1.0) over the client. An engine profile in `src/adapters/mapepire/profiles/` holds everything that differs by engine, as data plus a few small functions:

- the JDBC driver class, the URL template and the connection properties;
- the dialect card, which states the level that the conformance kit proves;
- the SQL that checks whether the sign-on identity can write or bypass read-only;
- the SQL for `explain`, and how to read an estimate from its result;
- the fragments, `bucket` and `decimal`;
- how read-only is enforced on the read path;
- the mapping from `java.sql.Types` codes and driver type names to the portable types.

There are two profiles: `db2i`, for Db2 for i through jt400, and `postgresql`, for PostgreSQL through pgjdbc, which serves as the test bed.

## The read path and the write path

- The reader is one client, which means one child process and one JDBC connection. A source with a writer starts a second client for the write path, which signs on only when `transaction()` first needs it, as on the native PostgreSQL adapter.
- A run holds its jobs for the whole investigation. The adapter starts its clients when the source connects and closes them when the run ends.
- The adapter sends one statement at a time on each client, on the read path as on the write path, and both profiles' cards state `concurrentStatements: false`. The server could run each request on its own thread, but pgjdbc and jt400 cancel whatever runs on the connection, so a cancel by call id sent while two statements shared the connection could stop the wrong one. One at a time also lets the read path roll back after each statement. On the write path the adapter waits for each reply before it commits, because the server runs `commit` as soon as the message arrives. The runtime still sends up to four calls at once, and the adapter queues them; a queued call's deadline runs while it waits, so a call behind slow ones can time out before it reaches the server. (Amended during review of the phase 2 pull request; the first version of this note let statements on one client run at the same time.)
- The adapter keeps its own deadline for each call. The server's timeout counts whole seconds, and under memory pressure the server can stop answering without an error. When a call passes its deadline, the adapter cancels it by request id. If no reply comes within two seconds after that, the adapter closes the client and starts a new one before the next call.

## Read-only on Db2 for i

The layers, from the floor up:

1. **The user profile's authority.** It is the floor. At sign-on the adapter reads the profile's special authorities from `QSYS2.USER_INFO` and `QSYS2.SQL_CHECK_SPECIAL_AUTHORITY`. A profile with `*ALLOBJ`, `*SECADM` or `*SERVICE` is reported as `safe: false`, as `spec/adapter.d.ts` defines it, because those authorities let a statement reach far beyond its tables, and the runtime refuses it with `IDENTITY_UNSAFE`. A Db2 for i source can accept such a profile only with its own setting, `allowSpecialAuthorities: true`, which `nf.yaml` refuses on any other source, and the envelope's warnings then name the authorities. (Amended during review: the first version let `allowWritableReader` accept these authorities, which every Db2 for i source sets, so the adapter reported them as safe and the envelope could not tell such a run apart.)
2. **The connection.** jt400's `access` property is set to `read call`, so the driver refuses `INSERT`, `UPDATE`, `DELETE` and DDL on the read client, while a `CALL` of a read-only procedure still works. The profile's notes say what that leaves open.
3. **The guard.** The card's `guard.sideEffectRoutines` lists the `QSYS2` services and procedures whose effect outlives the statement, such as `QSYS2.QCMDEXC`, `QSYS2.SEND_MESSAGE`, `QSYS2.IFS_WRITE` and the procedures that end jobs. `guard.sessionStatements` lists `SET`, because Db2 for i keeps special registers such as `CURRENT SCHEMA` and `CURRENT PATH` for the whole job, and `CALL`, because jt400's `read call` lets a `CALL` of any program through. The bridge applies these lists in `observe` mode only, so the `db2i` profile also applies them itself, in every mode, through the profile's `refuse()`: on Db2 for i nothing else on the read path of a `propose` or `apply` run stops a program. `refuse()` also refuses every JDBC escape clause, such as `{call X}`, because jt400 rewrites it into a `CALL` that the guard, which reads the statement as written, does not see.

If the IBM i offers no profile that may only read, the test source uses the profile in `.env` with `allowWritableReader`, and with `allowSpecialAuthorities` when that profile holds a special authority, and the envelope warns. The log records which profile the gate ran as.

## Describe, explain, cancel and dates on Db2 for i

- `describe` prepares the statement, which also describes its output, and runs nothing.
- `explain` has no single row estimate that is cheap to read on Db2 for i, so the card sets `rowEstimate: false` and `explain` returns `estimatedRows: null` with a plan text. If the kit's level 2 needs an estimate, the profile may use `QSYS2.OVERRIDE_QAQQINI` or Visual Explain later; this phase does not.
- `cancel(callId)` sends the server's `cancel` message for that request. When no reply comes within two seconds, the adapter stops that server and starts a new one, with a new job, before the next call. It does not fall back to `QSYS2.CANCEL_SQL`, as the first version of this note said: `CANCEL_SQL` has to run from another job, and on a Db2 for i source the reader is the only connection, which is busy with the statement to cancel, while a server that does not answer cannot run it either. Whether stopping the server also ends the statement on the IBM i at once, or only when the host server notices the closed connection, is not verified. The envelope's `sources[].job` names the job the reader signed on in. (Amended during review of the phase 2 pull request.)
- The connection sets `date format` and `time format` to `iso`, so DATE, TIME and TIMESTAMP arrive in ISO 8601 form. A `timestamptz` from pgjdbc arrives in the JVM's time zone with a space, such as `2025-01-31 04:00:00-06`, and the profile converts it to ISO 8601 in UTC.
- Names fold to upper case, and the limit form is `FETCH FIRST n ROWS ONLY`.

## The scratch library on the IBM i

All IBM i work happens in one library, `NFSCRATCH`. The setup script creates it if it does not exist, creates the shop tables in it, and loads the rows from `examples/seed.mjs`'s `generate()`, so the revenue script returns the oracle's figures on Db2 for i too. Nothing outside `NFSCRATCH` is created, changed or deleted. The library name can be set through `NF_IBMI_LIBRARY`.

## One envelope schema

The design asks for `envelope.schema.json` and the schema of `ibmi run`'s result to become one schema. The `ibmi run` handoff is not in any checkout on this machine, so `spec/envelope.schema.json` becomes that one schema from Normal Form's side. It stays engine-neutral, and the fields that only one engine fills are optional. Db2 for i adds `sources[].job`, which holds the qualified job name of each client. The log records that the `ibmi run` schema was not available to compare against.

## The gate, made precise

- The conformance kit passes on a real IBM i at the level the `db2i` card states, and on PostgreSQL through pgjdbc at the level the `postgresql` profile states.
- The revenue script gives the same `result` on Db2 for i, on PostgreSQL through the `mapepire` adapter and on PostgreSQL through the native adapter. Every envelope is valid against the shared schema, and the evidence of all three has the same refs and kinds in the same order.
- The PostgreSQL parts run in CI when the `MAPEPIRE_REPO_TOKEN` secret exists, and locally otherwise. The IBM i parts run locally behind `NF_IBMI_TESTS=1`.
