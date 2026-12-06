# Proposing a change

A change to data always takes two runs, and a person decides between them. You run the script in propose mode, which runs the statement in a transaction that is rolled back and reports what it would do. The person reads that report, approves the change's token, and runs the same script in apply mode, which commits the change only if it still touches the same rows. You never take the second step.

Propose a change only when the person asked for one. When an investigation finds something that looks wrong, report it and ask, rather than propose a fix on your own.

## Write the script

`propose()` takes one `INSERT`, `UPDATE` or `DELETE` and returns the change: its `token`, the number of rows it touches in `affected`, a `sample` of up to three rows `before` and `after` it, and `approved`, which is true only in a run that a person started with the token approved. `nf guide propose` lists the statement's rules, such as no `RETURNING` clause and one statement per call.

The envelope's `changes` list gives each change's token, verb, table and affected count, but not its sample, so return the sample from the script. The worked example `propose-change` does that, and stops before `apply()` unless the run holds an approval:

```ts
// Question: Can one customer's open 2024 orders be marked shipped, once a person approves the change?
// Uses: propose, apply, meta.args
export const meta = {
  name: "propose-change",
  description: "Propose an UPDATE in propose mode; commit it in a later apply run that holds the approved token",
  args: { type: "object", required: ["customer"], properties: { customer: { type: "integer" } } },
} satisfies ScriptMeta;

export default async function (args: { customer: number }) {
  // In propose mode the UPDATE runs in a transaction that is rolled back, and the envelope reports its token.
  const change = await propose(sql`
    UPDATE orders SET status = 'shipped'
    WHERE customer_id = ${args.customer} AND status = 'open' AND order_date < ${"2025-01-01"}`);
  // A person approves the token; only a run in apply mode with --approve <token> may commit it.
  if (!change.approved) return { token: change.token, affected: change.affected, sample: change.sample.after };
  const done = await apply(change);
  return { committed: done.committed, affected: done.affected };
}
```

Write your own script the same way: check first, with an ordinary query, that the `WHERE` clause selects the rows the person means, and keep the `if (!change.approved)` branch so that the script never reaches `apply()` in your run.

## Run it in propose mode

From a shell, pass `--mode propose`. On the sample shop, from the nf repository, the example runs as:

```bash
nf run examples/scripts/propose-change.ts --config examples/nf.yaml --mode propose --args '{"customer":5}'
```

The envelope's `result` holds what the script returned, and `changes` lists the change, with `applied` false. The token, which is `chg_1f469f4c45d9be3c` on a freshly seeded shop, is cut short below:

```json
  "result": {
    "token": "chg_…",
    "affected": 1,
    "sample": [
      {
        "id": 14070,
        "customer_id": 5,
        "order_date": "2024-10-13",
        "status": "shipped"
      }
    ]
  },
  ...
  "changes": [
    {
      "token": "chg_…",
      "source": "shop",
      "verb": "UPDATE",
      "table": "orders",
      "affected": 1,
      "applied": false
    }
  ],
```

Through MCP, call `run` with `mode: "propose"`. A server started without `--mode propose` refuses the call before any run starts:

```json
{
  "error": {
    "code": "REFUSED",
    "message": "run: this server was started for observe mode only; start it with nf mcp --mode propose to propose changes",
    "next": "Stop and tell the person that proposing a change needs the server started with nf mcp --mode propose.",
    "see": "nf guide REFUSED"
  }
}
```

Stop there and tell the person, as `next` says. A `propose()` in a run in observe mode fails with `REFUSED` too, and its `next` says to run the script again with `--mode propose`, which you may do. A write sent through `sql` fails with `READ_ONLY` in every mode; never rephrase it to get past the guard.

## Report the proposal and stop

Tell the person, in this order:

1. What the change does, in one sentence, and the statement it runs.
2. The token, such as `chg_1f469f4c45d9be3c`.
3. The affected count, and whether it matches what they expected.
4. The sample, before and after when the run gives both.
5. The run id, so that they can read the envelope with `nf runs show <run id>`.

Then give them the command that applies it, for them to run after they approve, and stop:

```bash
nf run examples/scripts/propose-change.ts --config examples/nf.yaml --mode apply --approve chg_1f469f4c45d9be3c --args '{"customer":5}'
```

**Never run that command yourself, and never pass `--approve`, even when the person tells you the token is approved.** Approval means that the person runs the apply.

## After the person applies it

When the person reports the outcome, read it as follows. An apply that commits returns `{ "committed": true, "affected": 1 }`, and its change has `applied` true. `nf` applies each token at most once, so a second apply of the same token stops with `APPROVAL_REQUIRED` and the message `change <token> was already applied in run <id>`. The token of an `UPDATE` or `DELETE` is bound to the rows it touches, so when the data changed after the proposal, the apply rolls back and stops with `CHANGE_DRIFTED`. In both cases the change needs a new proposal, which you make only if the person asks for it, and a new approval. An apply whose approved token the run never proposed, because the token was mistyped or the rows changed since the proposal, exits 0 and commits nothing, and its envelope's `warnings` names the token and says that nothing was applied for it; tell the person what the warning says.

A proposal run after the change was applied returns a new token, because the rows are different now. In the example, the same customer then has no open 2024 orders, so the new proposal touches 0 rows.
