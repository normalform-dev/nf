// The PostgreSQL tests that do not run on a Toolbox source, by reason. test/toolbox/vitest.config.ts skips them by
// name, written as vitest writes it, with " > " between a describe block and its test; every other test of the in-process files of test/pg runs through the Toolbox sidecar. Each reason is a
// difference that docs/dbs/toolbox.md states.
export const notOnToolbox: Record<string, string[]> = {
  // The sidecar serves the read path only (level 2): a Toolbox source has no writer, so propose and apply are refused.
  writer: [
    "columns that share a name > refuses the statement and asks for aliases, on execute, describe and the writer path",
    "the url and the separate fields > takes the parts the fields leave out from the url, and keeps the url's credentials off the writer",
    "the writer > does not sign on until a transaction needs it, and then fails with SIGN_ON_FAILED",
    "the writer > is cancelled by cancel() like the read path",
    "arrays with a delimiter other than a comma > does the same on the writer path",
    "change tokens > refuses a statement that has its own RETURNING clause, and changes nothing",
    "change tokens > rolls back an approved UPDATE whose rows another session changed after it was proposed",
    "change tokens > does not apply an UPDATE that sets a constant twice across runs",
    "change tokens > warns about an approved token the run never proposed, exits 0 and changes nothing",
    "propose returns only the target table's rows > UPDATE ... FROM with an alias",
    "propose returns only the target table's rows > UPDATE ... FROM without an alias",
    "propose returns only the target table's rows > UPDATE with AS and no join",
    "propose returns only the target table's rows > UPDATE of a schema-qualified table",
    "propose returns only the target table's rows > DELETE ... USING with an alias",
    "propose returns only the target table's rows > DELETE ... USING without an alias",
    "propose returns only the target table's rows > proposes an INSERT that names its table with AS",
    "the ledger of applied tokens > refuses in a second run a token that the first run applied",
    "changes > proposes without changing anything, applies only with approval, and only once",
    "changes > rolls back a change whose rows moved between propose and apply",
    "a proposed DELETE keeps restricted values out of its before sample > of the table named plainly: the restricted column holds tokens",
    "a proposed DELETE keeps restricted values out of its before sample > of the table named with ONLY: the restricted column holds tokens",
    "a proposed DELETE keeps restricted values out of its before sample > through an updatable view: the before sample is withheld, with a warning",
    "a proposed DELETE keeps restricted values out of its before sample > of a table with a rule that returns other rows: the before sample is withheld, with a warning",
    "propose never commits > rolls back a proposed change it accepts",
    "a 63-byte restricted table written with a suffix > withholds the after sample of an INSERT that copies the column into another table",
    "a 63-byte restricted table written with a suffix > withholds the after sample of an UPDATE that copies the column, and names the real table",
    "a 63-byte restricted table written with a suffix > tokenizes the before sample of a DELETE, and names the real table",
    "the attempts of the gate, each of which returns tokens or is refused > a proposed change has its before sample tokenized and its after sample withheld",
    "the attempts of the gate, each of which returns tokens or is refused > an engine error while an approved change is applied keeps its code and SQLSTATE and withholds the message",
    "the attempts of the gate, each of which returns tokens or is refused > a proposed change's token is keyed, so it cannot confirm a guessed restricted value",
    "trace tags > leave the evidence of a write the engine rejects as it is without tags",
  ],
  // The sidecar's card has an empty guard: the source's block: list in nf.yaml is the check, and examples/toolbox/nf.yaml
  // gives the one to use.
  guard: [
    "the guard refuses the card's side-effect routines in observe mode > refuses pg_advisory_lock before it is sent, so no lock is taken",
    "the guard refuses the card's side-effect routines in observe mode > refuses a DO block, whose body could call a listed routine",
    "the guard refuses the card's side-effect routines in observe mode > refuses a listed routine in attribute notation, which the server runs as a call",
    "the guard refuses the card's side-effect routines in observe mode > refuses a call after a non-breaking space and a $, which the server reads as a name, not a dollar quote",
    "the guard refuses the card's side-effect routines in observe mode > refuses tablefunc's connectby, which runs a subquery given as its table name",
    "the attempts of the gate, each of which returns tokens or is refused > query_to_xml is refused by the guard in observe mode, and as RESTRICTED in propose mode",
  ],
  // The native adapter finds functions and views that act outside the transaction at sign-on
  // (src/adapters/postgres/effects.ts); the sidecar does not.
  effects: [
    "functions and views that act outside the read-only transaction > refuses a function that writes through dblink, and nothing is written",
    "functions and views that act outside the read-only transaction > refuses a function that runs dynamic SQL",
    "functions and views that act outside the read-only transaction > refuses a function that takes an advisory lock, and one that calls it",
    "functions and views that act outside the read-only transaction > refuses a view whose definition takes an advisory lock, and no lock is left",
    "functions and views that act outside the read-only transaction > refuses a function that reads that view, and a name written as U&",
    "functions and views that act outside the read-only transaction > refuses them in propose mode too, in a read and in a proposed write",
    "functions and views that act outside the read-only transaction > keeps the refusal's message and advice on a source with restricted columns, live and on replay",
  ],
  // Native settings and claims: statementTimeoutMs is a field of a postgres source, and these assert level 3.
  native: [
    "the conformance suite on PostgreSQL > passes at level 3, the level the card states",
    "reading > returns the oracle's revenue numbers",
    "limits > times a statement out at the source's deadline",
  ],
};
