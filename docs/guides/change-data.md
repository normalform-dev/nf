# Change data

A script changes data in two runs with a person's decision between them. The first run, in `propose` mode, tries the change and rolls it back, and reports how many rows it would touch and a token that stands for exactly that change. A person reads the report, and only if they approve does a second run, in `apply` mode with the token, commit the change. This page takes one change on the sample shop through both runs: marking customer 5's open orders from 2024 as shipped.

It assumes that you have built `nf` and seeded the shop as the [quickstart](../quickstart.md) shows. A source can change data only when its entry in `nf.yaml` has a `writer`, the second identity that `nf` signs on as only to propose or apply a change. The shop's entry in `examples/nf.yaml` has this one:

```yaml
    writer:
      user: nf_writer
      password: ${NF_WRITER_PASSWORD:-nf-writer-dev}
```

A source without a writer is read-only, and a proposal on it stops with `REFUSED`.

> [!WARNING]
> The apply run commits the change to the database. Run it only after a person has read the proposal and approved its token. An agent stops after the propose run and hands the token, the row count and the sample to that person.

## The script

[examples/scripts/propose-change.ts](../../examples/scripts/propose-change.ts) proposes the `UPDATE`, and applies it only in a run that holds the approved token:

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

`propose()` takes one `INSERT`, `UPDATE` or `DELETE` and returns the change: its `token`, the number of rows it `affected`, and a `sample` of up to three rows before and after it. The change runs on the source whose tag built the statement, so in a run with several sources, ``propose(source("archive").sql`...`)`` proposes on the archive. `change.approved` is `true` only in a run started with that token in `--approve`, so the same script proposes in one run and applies in the next.

## Run it in observe mode first

A run starts in `observe` mode unless you say otherwise, and observe mode only reads:

```bash
npx nf run examples/scripts/propose-change.ts --config examples/nf.yaml --args '{"customer":5}'
```

The run exits with code 4, and its error says which mode to use:

```json
  "error": {
    "code": "REFUSED",
    "message": "this run is in observe mode: propose needs a run started in propose or apply mode",
    "ref": "q1",
    "next": "Run the script again with --mode propose to see what the change would do; a proposal writes nothing.",
    "see": "nf guide REFUSED"
  },
```

A write sent through `sql` instead of `propose()` is refused in every mode with `READ_ONLY`, because every `sql` call reads only.

## Propose the change

Run the script in propose mode:

```bash
npx nf run examples/scripts/propose-change.ts --config examples/nf.yaml --mode propose --args '{"customer":5}'
```

On stderr, `nf` reports that the writer ran the `UPDATE` and rolled it back:

```text
  q1 · propose UPDATE orders · 1 rows · rolled back · chg_1f469f4c45d9be3c
```

The envelope's `result` holds the token, the row count and the order as the change would leave it:

```json
  "result": {
    "token": "chg_1f469f4c45d9be3c",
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
```

The envelope also lists the change in `changes`, whatever the script returns:

```json
  "changes": [
    {
      "token": "chg_1f469f4c45d9be3c",
      "source": "shop",
      "verb": "UPDATE",
      "table": "orders",
      "affected": 1,
      "applied": false
    }
  ],
```

Nothing in the database has changed. The token is bound to the statement, its parameters and the rows it touches, so it stands for one change to one state of the data: on a freshly seeded shop it is the same as above, and it changes as soon as those rows do.

## Review and approve

A person reads the row count and the sample in `result`, and the statement and its parameters in the `evidence` entry of kind `propose`. Running the apply step with the token is the approval, so only the person, or someone they hand the token to, runs it.

## Apply the change

Run the same script in apply mode, with the token from your own propose run:

```bash
npx nf run examples/scripts/propose-change.ts --config examples/nf.yaml --mode apply --approve <your-token> --args '{"customer":5}'
```

The script proposes the change again, finds that its token is approved, and applies it. On stderr, `nf` reports both steps:

```text
  q1 · propose UPDATE orders · 1 rows · rolled back · chg_1f469f4c45d9be3c
  q2 · apply chg_1f469f4c45d9be3c · 1 rows · committed
```

The envelope's `result` confirms the commit, and its `changes` entry now says `"applied": true`:

```json
  "result": {
    "committed": true,
    "affected": 1
  },
```

`apply` runs the change again in a transaction and commits it only when it touches the same rows as the proposal. If the rows changed between the two runs, it rolls back and stops with `CHANGE_DRIFTED`, and the person proposes again. A token that does not match the proposal, such as a mistyped one, approves nothing: the run proposes again, exits 0 and commits nothing, and the envelope's `warnings` names the token and says that this run did not propose it, so nothing was applied for it. Check that `changes` says `"applied": true`.

## Run apply a second time

Run the apply command again with the same token. It exits with code 0 and changes nothing, because order 14070 is no longer open:

```text
  q1 · propose UPDATE orders · 0 rows · rolled back · chg_ed2460b67c72b04a
```

The `UPDATE` now touches no rows, so its token is different, the script returns the new proposal with `"affected": 0`, and the envelope's `warnings` says that the approved token was not proposed in this run. An approved token applies its change once: `nf` records each applied token in a [ledger](../reference.md#the-ledger-of-applied-tokens), the file `ledger.jsonl` in the runs folder, and a later `apply()` of that token stops with `APPROVAL_REQUIRED` and exit code 7.

## Put the shop back

The change is committed, so reseed the shop to get the sample data back:

```bash
npm run db:seed
```

It prints the same counts as in the quickstart. The seed restores the rows but not the ledger, so if you repeat this page, the propose run gives the same token again and the apply run refuses it with exit code 7:

```json
  "error": {
    "code": "APPROVAL_REQUIRED",
    "message": "change chg_1f469f4c45d9be3c was already applied in run run_409e825c695e",
    "ref": "q2",
    "next": "Stop and tell the person what the message says: only the person approves a change's token, and nf applies each token at most once.",
    "see": "nf guide APPROVAL_REQUIRED"
  },
```

That refusal is the ledger at work. To repeat the page on the sample shop, delete the token's two lines from the ledger, which for the examples is in `.nf/runs` at the top of the repository:

```bash
grep -v chg_1f469f4c45d9be3c .nf/runs/ledger.jsonl > .nf/runs/ledger.tmp; mv .nf/runs/ledger.tmp .nf/runs/ledger.jsonl
```

The next apply run commits the change again. Edit the ledger only for the sample shop, because without its lines nothing stops a token from being applied twice.

## Next steps

- [Propose and apply](../reference.md#propose-and-apply) in the reference gives every rule for statements, tokens and samples.
- [Security](../security.md) explains how to set up the writer identity with only the privileges that changes need.
- [Read the envelope](read-the-envelope.md) explains the rest of the envelope.
