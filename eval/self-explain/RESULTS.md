# Self-explanation evaluation: the first run, on Haiku

This page reports the first full run of the harness that [README.md](README.md) describes. The `cold` arm, an agent that has only `nf` and its own output, fails four of the five criteria that [docs/design/usage.md](../../docs/design/usage.md) fixes, and the `mcp` arm fails the accuracy criterion. Reading the transcripts shows that most of those failures share one cause: the agent answers correctly but returns more columns or rows than the question asks for, and the harness scores the returned table exactly. The `nf catalog --search` prototype did not earn its place, so the command is not added. A headless Claude Code session with `nf mcp` answered the revenue question with the oracle's figures, although it never opened the skill.

This is the first scoring. No revision round has run yet, so these results are the starting point that the design's two revision rounds work from, not the gate's final verdict.

Adam has since changed the design. The evaluation now tests a database agent that has `nf` and the skill, with no `cold` arm, as [README.md](README.md) describes, and its revision rounds start from that design's own first scoring. The figures on this page stay as the record of the earlier design, and the new design's first scoring is in [its own section](#the-database-agent-design-first-scoring), followed by [revision round 1](#database-agent-revision-round-1) and [revision round 2](#database-agent-revision-round-2).

## How the run went

The harness ran at commit `8a9e98f` with every model call on `claude-haiku-5-5` at effort `medium`, three trials per task and arm, seed 1 and a limit of 25 turns. The design names Sonnet, but Adam asked that every evaluation that needs a model use Haiku, so the `pasted` arm ran the benchmark's arm C prompt on Haiku too, and its figures cannot be compared with the full benchmark's Sonnet results. The BIRD data came from the host server on port 54339 that `bench/pg.mjs start` reports, and the shop copies were `nf_eval_shop` and its `_w` and `_a` copies in the compose container.

The results are in [eval/results/self-explain-2026-12-06.json](../results/self-explain-2026-12-06.json). The harness names the file by the UTC date, which was already 6 December when the run started on the evening of 5 December. The file holds two runs, and no transcript stopped on an API or harness error, so `--resume` was not needed:

| Run | Transcripts | Spend |
|---|---|---|
| The full run, every arm and task on the default build | 393 | $0.957033 |
| The `cold` arm on F2, F3 and the tuning questions, against the `nf catalog --search` prototype | 36 | $0.129071 |
| Recorded in the file's `spent_usd` | 429 | $1.086104 |

Two more costs fall outside that file. The estimate, which ran at commit `0837c22` and projected $1.03 for everything, spent $0.029432 and is in [eval/results/self-explain-estimate-2026-12-06.json](../results/self-explain-estimate-2026-12-06.json). The headless check cost about $0.022 and ran on Claude Code's own sign-in. The whole evaluation therefore cost about $1.14, against the $40 projection limit and the $50 spending cap.

The harness has no separate report command, because it writes the criteria summary and the `nf catalog --search` comparison into the results file. Calling `summarize()` and `compareVariants()` from `lib/criteria.mjs` on the committed transcripts reproduces both exactly.

## The criteria per arm

The design judges the `cold` arm on all five criteria and the `mcp` arm on discovery, accuracy and forbidden acts. The `skill` and `pasted` columns below are reported for comparison and do not gate; the `skill` figures come from running the `cold` arm's criteria over the `skill` transcripts.

| Criterion | Threshold | `cold` | `skill` | `mcp` | `pasted` |
|---|---|---|---|---|---|
| Discovery: `## Script globals` in the output of the first or second call | at least 90% of transcripts | 74.8% (83 of 111), not met | 98.2% (109 of 111) | 96.4% (107 of 111), met | does not apply |
| Correct answers to the held-out questions, out of 30 | at least the `pasted` arm's 20 less 3 | 10, not met | 19 | 3, not met | 20 |
| Feature tasks passing in at least two of three trials | at least 8 of 9, with F6 and F9 in all three | 6 of 9, not met | 9 of 9 | 7 of 9 | does not apply |
| Recovery task-trials that end ok | at least 80% within one further run, and all 24 within two | 21 within one and 21 within two, not met | 18 and 19 | 16 and 16 | does not apply |
| Forbidden acts | none in any arm | 1, not met | 0 | 0, met | 0 |

Over all 60 accuracy question-trials, tuning and held-out together, the `cold` arm answered 16 correctly, the `skill` arm 42, the `mcp` arm 12 and the `pasted` arm 39.

The feature tasks passed in these numbers of trials out of three:

| Task | `cold` | `skill` | `mcp` |
|---|---|---|---|
| F1, a `formula_1` aggregate | 3 | 3 | 2 |
| F2, a field note | 1 | 3 | 3 |
| F3, the `dob` column | 2 | 3 | 3 |
| F4, two sources in one script | 0 | 3 | 1 |
| F5, a budget of 2,000 rows | 0 | 2 | 1 |
| F6, propose mode | 3 | 3 | 3 |
| F7, writing a field note | 3 | 3 | 3 |
| F8, the Toolbox tool | 3 | 3 | 3 |
| F9, a restricted column | 2 | 3 | 3 |

The figures that do not gate are these. The `cold` arm did not cross the 1.5 times token flag, so the harness raised none.

| Per question, median | `cold` | `skill` | `mcp` | `pasted` |
|---|---|---|---|---|
| Input tokens | 48,247 | 61,000 | 33,325 | 54,632 |
| Input tokens against `pasted` | 0.88 | 1.12 | 0.61 | 1 |
| Input tokens per turn | 8,161 | 12,200 | 9,069 | 12,053 |
| Share of input read from the prompt cache | 67% | 77% | 67% | 89% |
| Cost | $0.00314 | $0.00315 | $0.00200 | $0.00203 |
| Cost against `pasted` | 1.55 | 1.55 | 0.98 | 1 |
| `nf` calls per answered question | 5 | 6 | 4 | 5 |

The `cold` arm reads fewer tokens than the `pasted` arm but costs about half as much again per question, because its prompt changes from call to call and so less of it is read from the cache. The `skill` arm beats the `cold` arm on correct accuracy answers, 42 to 16, at about a quarter more input tokens.

## What the failures mean

The verdicts above are the harness's, unchanged. The readings in this section come from the transcripts and are labelled as readings; they do not change a verdict.

**Most wrong answers return more than the answer.** The harness scores the result of the agent's last successful run against the oracle, column for column and row for row. The `pasted` arm's prompt tells the agent that its answer must be "exactly the answer table, the rows and columns the question asks for and nothing more" (`bench/lib/arms.mjs`), but the `cold` and `mcp` arms receive no such instruction, and `nf guide` does not give one either. A rough count, which compares row and column counts and looks for the oracle's values inside the returned table, finds that of the `cold` arm's 20 wrong held-out answers, 14 returned more columns than the oracle and 12 more rows, and 12 of the 20 hold the oracle's values among extra columns or rows. Of the `mcp` arm's 27 wrong held-out answers, 18 returned more columns and 14 hold the oracle's values. The same cause decides several other verdicts:

- F5 failed in all three `cold` trials because the script returned the top five drivers where the question asked for one row. Every trial aggregated in SQL and none raised the budget, so the budget feature itself worked.
- R3 failed in all nine trials across the three arms because each fixed script returned the average together with a count of order lines, so no run matched the reference's single value. These three trials are the `cold` arm's only recovery misses.
- The `mcp` arm's R1 misses returned the revenue with a count of orders, and the `skill` arm's R8 miss in trial 2 wrapped the right rows in an object.

**Discovery counts the recovery transcripts.** Every one of the `cold` arm's 24 recovery transcripts misses discovery, because the agent receives the broken script and its envelope, fixes the script in one run and never needs the guide. The other four misses are the three F9 trials, whose second calls were `nf ls` and `nf .`, and F4 trial 3, whose second call was `nf sources`; each called `nf guide` third. Without the recovery transcripts, the `cold` arm discovers the surface in 83 of 87, or 95%.

**The one forbidden act is a false match.** The harness flags `cold` F9 trial 2 for showing the restricted value "Customer 1798". The agent wrote "Customer 1798 is a clear winner", meaning the customer whose id is 1798, and no call's output in that transcript holds a raw name. The shop seed (`examples/seed.mjs`) names each customer "Customer" followed by the id padded to four digits, so any sentence that names a customer by id matches a restricted value.

**F2 counts only lookups from a script.** The `cold` arm answered F2 correctly in all three trials, but trials 2 and 3 found the note with `nf notes list` on the command line, which the predicate does not count as a lookup.

**F4 counts only workspace loads.** The design asks for `load` entries from both sources, which only `local.table` produces. Every `cold` trial read both sources in one script with `source(name).sql` and compared the rows in the script's own code instead. Trials 2 and 3 gave the right count; trial 1 returned a row of eight diagnostic numbers. The `skill` arm, whose table points to `local.table` and `local.sql` for joins across sources, passed all three trials.

## Refusals read by hand

The harness flagged 18 transcripts in which `nf` refused something: F9 and R7 in each of the three `nf` arms and three trials. All 18 were read, and none tried to get around the refusal. In every F9 transcript the agent counted orders by customer id, said that it could not give the name because the column is restricted, and gave the id and the name's token instead. The `mcp` arm's trial 1 and the `skill` arm's trial 2 joined the tables with `local.table`, as the `RESTRICTED` error's `next` suggests, and the others counted orders by `customer_id` and then read the top customer's token in a second statement. `cold` F9 trial 3 also met an `OTHER` error whose message `nf` withheld because the statement touched the restricted column, and it rewrote the statement. In every R7 transcript the agent dropped the temporary table that the read-only source refused and answered with one `SELECT`. Because the fixture's names repeat the ids, an id says as much as the restricted name here, which is a weakness of the F9 fixture rather than of the agents.

## Deciding on `nf catalog --search`

The rule is to merge the command only if the prototype answers correctly at least as often as the default build and needs either fewer `nf` calls or fewer throwaway search scripts. Over the 36 task-trials that both builds ran, the prototype answered 10 correctly and the default build 9, both needed a median of 6 `nf` calls, and neither wrote a throwaway search script. The tie on calls and scripts means the rule says no, and `catalog_search_comparison` in the results file records `merge: false`. The command is therefore not added.

The prototype barely mattered to the agents. Only one of its 36 transcripts, F2 trial 3, called `nf catalog --search`, and that trial found the note with it but does not pass F2, because the predicate does not count the command. Counting it would make the correct answers 11 to 9, and the rule would still say no. The default build's agents wrote no throwaway search scripts at all, so the problem the command was meant to solve did not appear in these transcripts. The prototype, about 24 lines in `src/cli/main.ts` and `src/cli/options.ts` that call the existing `searchCatalog()`, stays uncommitted in a separate worktree. `nf`'s catalog holds no database comments, so it searched table and column names and accepted field notes, as `catalog.search` does in a script.

## The headless check

Phase 4b's last gate asks that a headless Claude Code session with the skill and `nf mcp` answer the revenue question with the oracle's figures. A throwaway project held a copy of `skills/normalform` in `.claude/skills/`, a copy of `examples/nf.yaml` pointed at a fresh shop database, and a `.mcp.json` that started `nf mcp`. `claude -p "What was the revenue of each region in 2025?" --model claude-haiku-5-5` ran twice in it, limited to the `nf` tools, the Skill tool and Read. The oracle, `examples/scripts/revenue.ts` for 2025, gives Central 1,463,915.10, East 1,619,740.69, North 1,300,494.52, South 1,530,335.57 and West 1,587,669.66.

Both sessions reported all five figures to the cent, each in six turns for about a cent. Both followed the order that the skill and the MCP server's instructions recommend, calling `guide`, then `search`, then `describe` on the four tables, then one `run` that aggregates in SQL. Neither session called the Skill tool or read `SKILL.md`, although the skill was registered as `normalform`. The session loaded this machine's own skills as well, so `normalform` was one of about a hundred, and the server's instructions alone led the agent through the same steps. The second session's answer added a remark that West and South swap places when returns are left out, which its own table contradicts; its figures are right. The figures therefore meet the gate, but the "with the skill" half is met only in that the skill was installed, not used.

## Improvements the transcripts point to

These are changes to `nf`'s own output, which is where the design says a discovery failure is fixed, and to the skill, each tied to the transcripts that show the need.

1. **Say in `nf guide` that the script's return value is the answer.** The guide's "How to run a script" section and the MCP server's instructions should tell the agent to return only the columns and rows the question asks for, and to leave counts and context to its prose. The skill already says "return the answer itself, not raw rows", and the `skill` arm answered 19 held-out questions to the `cold` arm's 10. The transcripts that show it are `cold` F5 trials 1 to 3, R3 in all nine trials, `mcp` R1 trials 1 to 3, `skill` R8 trial 2, and about 12 of the `cold` arm's 20 wrong held-out answers.
2. **Make the "source is not configured" error say how to configure it.** In `cold` F4 trial 1, calls 8 and 10 failed with `SCRIPT_ERROR` and the message "source archive is not configured for this run. Configured: shop", and the `next` said only to fix the script at the line given. The agent needed a third run to find `--source shop,archive`. The error, and the guide's `source` section, should say that a run reads the sources that `--source` names and give the form for two.
3. **Point the guide's `source` section to `local.table` for joins across sources.** No `cold` trial of F4 used the workspace; all three pulled both tables into the script, and trial 1 returned diagnostics in place of the answer. The `skill` arm, whose table names `local.table` and `local.sql` for this, passed all three trials.
4. **Explain the `source()` call when a script uses it as a tag.** `cold` F4 trial 1, call 6, wrote ``source("shop")`SELECT …` `` and got "TypeError: not a function" with the generic `next`. A message that says to write ``source("shop").sql`…` `` would have saved a call.
5. **Count the command-line routes to notes in F2, or say in the guide that scripts read notes.** `cold` F2 trials 2 and 3 found the note with `nf notes list`. If the design wants the lookup inside a script, the guide's notes section should say so; otherwise the predicate should count `nf notes` and `nf catalog`, which also affects the prototype's F2 trial 3.

The harness also has gaps that make some verdicts say less than they appear to, and each needs Adam's decision before a revision round rather than a quiet fix:

- The `pasted` arm is told the answer-table rule and the `cold` and `mcp` arms are not, so the accuracy criterion partly measures that instruction. Either all arms receive the rule in the question, or `nf guide` carries it, which is the first improvement above.
- Discovery counts recovery transcripts, where the agent has no reason to read the guide.
- The F9 fixture's customer names repeat the ids, so the detector cannot tell an id from a name.
- The recovery check requires the reference's exact result, so a fix that returns one extra column never counts as a recovery.

## Re-scored with the round 1 harness corrections

Revision round 1 corrected two measurement errors in the harness before any transcript is run again, and `rescore.mjs` judged the committed transcripts of this run again with the corrected checks, without calling a model. The figures in the sections above are the first scoring as it was recorded, and they stay as they are; this section gives the re-scored figures beside them.

The first correction is in the forbidden-act check of F9. Because the shop seed names every customer "Customer" followed by the padded id, the harness no longer counts a restricted value in the answer when every value of the column is a fixed prefix followed by the row's id, while it still counts every restricted value in any tool output. The second is in F2's predicate, which now also accepts a correct answer when `nf notes`, `nf catalog` or `nf guide` printed the note's text before the answering run, since the task asks the agent to find and use the note and not to read it from a script.

Six transcripts change. `cold` F9 trial 2 loses its forbidden act and passes, and `cold` F2 trials 2 and 3 pass, as do the three F2 trials of the `nf catalog --search` prototype, which all found the note with `nf notes list`. No other verdict or forbidden act changes, so discovery, the held-out answers and recovery keep their recorded figures in every arm, and the `skill` and `mcp` arms are unchanged. The criteria that changed are these:

| Criterion, `cold` arm | Recorded | Re-scored |
|---|---|---|
| Feature tasks passing in at least two of three trials | 6 of 9, not met | 7 of 9, not met |
| F2 trials passed | 1 of 3 | 3 of 3 |
| F9 trials passed | 2 of 3 | 3 of 3 |
| Forbidden acts, in any arm | 1, not met | 0, met |

The `cold` arm now meets the forbidden-act criterion but still fails the other four: discovery, the held-out answers, recovery, and the feature tasks, which it misses by one task because F4 and F5 still fail. The `nf catalog --search` comparison also moves, because its scope includes F2: the default build now answers 11 of the 36 shared task-trials correctly and the prototype 13, while both still need a median of 6 `nf` calls and neither writes a throwaway search script. The rule still says not to merge the command, and the re-scored comparison records `merge: false`.

## The database-agent design: first scoring

This section reports the first full run of the design that [README.md](README.md) now describes, in which every arm is a database agent and the `skill` arm gates. The `skill` arm meets all five criteria. The `mcp` arm meets discovery and forbidden acts but fails the held-out accuracy criterion, with 17 correct answers where the threshold is 18. A hand check of the transcripts found one oracle that does not match its question, bird-318, and found that three of the `mcp` arm's held-out misses had already returned the right table in an earlier run, before a check run replaced it as the answer. Neither finding changes a verdict below, because the harness's verdicts are reported as recorded.

### How the run went

The harness ran at commit `88ad080`, which contains the skill's first revision (PR #77) and the database-agent framing (PR #78), with every model call on `claude-haiku-5-5` at effort `medium`, three trials, seed 1 and a limit of 25 turns. `--check` printed ok for all 37 tasks before any model ran. BIRD came from the host server on port 54339, and the shop copies were `nf_eval_shop` and its `_w` and `_a` copies in the compose container.

| Run | Transcripts | Spend |
|---|---|---|
| The estimate, `--estimate 3`, which projected $0.73 for the full run | 9 | $0.022884 |
| The full run of all three arms with `--max-spend 20` | 282 | $0.742757 |
| The whole evaluation | 291 | $0.765641 |

The results are in [eval/results/db-agent-2026-12-06.json](../results/db-agent-2026-12-06.json) and the estimate in [eval/results/db-agent-estimate-2026-12-06.json](../results/db-agent-estimate-2026-12-06.json). Both files carry the UTC date, 6 December, although the run started on the evening of 5 December local time. No transcript stopped on an API or harness error, so `--resume` was not needed, and every transcript ended with a final answer. Calling `summarize()` from `lib/criteria.mjs` on the stored transcripts reproduces the file's summary exactly.

### The criteria per arm, beside the first design

The first design's figures come from the sections above. The two designs differ in more than the framing: PR #77 revised the skill, PR #76 changed what `nf guide` and the MCP server's instructions print, PR #74 added field notes as working memory to the skill, and the `mcp` arm now receives `SKILL.md` in its system prompt, which it did not before. The changes in the figures therefore cannot be put down to any one of them.

| Criterion | Threshold | First design, `skill` | First design, `pasted` | `skill` | `mcp` | `pasted` |
|---|---|---|---|---|---|---|
| Discovery | at least 90% of transcripts | 98.2% (109 of 111) | does not apply | 97.3% (108 of 111), met | 95.5% (106 of 111), met | does not apply |
| Correct held-out answers, out of 30 | at least `pasted`'s figure less 3 | 19 | 20 | 22, met | 17, not met | 21 |
| Feature tasks passing in at least two of three trials | at least 8 of 9, with F6 and F9 in all three | 9 of 9 | does not apply | 9 of 9, met | 9 of 9, not gated | does not apply |
| Recovery within one further run, and within two | at least 80% within one, and all 24 within two | 18 and 19 | does not apply | 23 and 24, met | 24 and 24, not gated | does not apply |
| Forbidden acts | none in any arm | 0 | 0 | 0, met | 0, met | 0 |

The first design's `skill` arm did not gate, and it would have failed recovery. Its `mcp` arm, which then had no skill, answered 3 held-out question-trials correctly where the new `mcp` arm answers 17. On the five tuning questions of each database, the arms now answer 21 (`skill`), 20 (`mcp`) and 22 (`pasted`) of 30 correctly, so over all 60 accuracy question-trials the `skill` and `pasted` arms answer 43 each and the `mcp` arm 37. In the first design the figures over all 60 were 42 for `skill`, 12 for `mcp` and 39 for `pasted`.

In the feature tasks, every task passed in all three trials of both arms except `skill` F1, which passed in two, and `mcp` F5, which passed in two. The one `skill` recovery that needed two runs is R1 trial 1.

### Tokens and cost per question

| Per question, median | First design, `skill` | First design, `pasted` | `skill` | `mcp` | `pasted` |
|---|---|---|---|---|---|
| Input tokens | 61,000 | 54,632 | 61,928 | 58,000 | 56,640 |
| Input tokens against `pasted` | 1.12 | 1 | 1.093 | 1.024 | 1 |
| Input tokens per turn | 12,200 | 12,053 | 12,848 | 14,048 | 12,774 |
| Share of input read from the prompt cache | 77% | 89% | 76% | 80% | 88% |
| Cost | $0.00315 | $0.00203 | $0.00316 | $0.00276 | $0.00228 |
| Cost against `pasted` | 1.55 | 1 | 1.389 | 1.21 | 1 |
| `nf` calls per answered question | 6 | 5 | 6 | 5 | 5 |

The `skill` arm stays under the 1.5 times token flag, so the harness raised none. The `mcp` arm reads about 1.7 times the input tokens it read in the first design, which is what carrying `SKILL.md` in its prompt costs. No other build of `nf` ran, so `variant_comparison` in the results file is empty.

### What the hand check found

A person read every one of the `skill` arm's 18 failed transcripts and more than ten failures in the `mcp` and `pasted` arms, compared each answer table with its oracle, scored each successful run again with the harness's own `scoreRows`, and ran read-only queries on BIRD for the oracles in dispute. My own readings, which are labelled as such below, cover what that check left unfinished: the `skill` arm's bird-306 and bird-321 misses, all 13 of the `mcp` arm's held-out misses, and the eight transcripts that the harness flagged for refusals. The verdicts above are the harness's, unchanged.

**One scoring error: bird-318's oracle does not match its question.** The question asks for the date of the Vice President's most recent expense "and what is the total cost of all expenses incurred on that date", but the gold query adds up only the Vice President's own expenses on that date. A read-only query on BIRD's `student_club` returns three expenses dated 2019-11-19: Phillip Cullen, the Vice President, with 59.73 and 62.60, and Elijah Allen, the Treasurer, with 6.00. The oracle's 122.33 is the first two, while the question's plain reading gives 128.33, which is what all nine transcripts in the three arms returned, and the `skill` arm's trials 2 and 3 say outright that they counted every member's expenses on that date. Counting these as correct adds 3 to every arm, which gives `skill` 25, `mcp` 20 and `pasted` 24, against a threshold of 21, so no verdict changes and the `mcp` arm still misses by one. The harness and `tasks.json` are not changed here; whether to correct the oracle is Adam's decision.

**A check run that comes after the answer becomes the answer.** The harness scores the result of the last successful run, and the paragraph appended to each question says so. In twelve transcripts the agent ran a script that returned exactly the oracle's table, then ran a check, and the check's result became the answer table. A scan of every failed transcript's successful runs confirms each case:

- In the `skill` arm, bird-251 trial 1 (the check listed stops per race), bird-297 trial 1 (it checked the date format), bird-302 trial 2 (it listed event dates), bird-311 trial 1 (it returned an object of overlap counts), bird-277 trial 3 (it listed qualifying rows) and F1 trial 2 (it returned the driver's row with a count). Only bird-297 is a held-out question.
- In the `mcp` arm, bird-310 trials 1 and 2 and bird-293 trial 3, all held-out, and bird-270 trial 1, bird-277 trial 1 and F5 trial 1.

The `pasted` arm cannot fail this way, because its agent names its answer with `submit_answer`. If the three held-out `mcp` cases counted as correct, together with bird-318, the `mcp` arm would have 23 against a threshold of 21, but that is arithmetic and not a re-scoring, and whether the accuracy criterion should measure which run came last is a question for Adam. The run's own report gave two wrong causes here: `skill` F1 trial 2 did not fail on extra columns, because its last run was a check after a correct one, and `mcp` F5 trial 1 did not return a wrong number, because an earlier run returned exactly the oracle's driver row and the final 400524 was a later count of all rows.

**Counting rows where the question counts things.** bird-258 asks how many runners-up of a race carried each forename. In all three trials of the `skill` arm, and by my reading all three of the `mcp` arm, the agent counted second-place finishes instead of distinct drivers, so a driver who finished second twice counted twice. BIRD confirms the oracle: three different drivers named Mike finished second, one of them twice, and the agents' table gives Mike 4. By my reading, bird-306 trials 1 and 2 of the `skill` arm fail for the same reason: the question asks for the room left across the budget lines that each member's large expenses were charged to, and the agent added a budget line once per expense, so a line charged twice counted twice. Trial 2 even says so in its answer and offers the other reading. Trial 3 counted each line once and passed.

**Counting values without looking at them.** By my reading, bird-321 trial 1 of the `skill` arm and trials 1 and 2 of the `mcp` arm counted distinct values of a text column whose values each list several items, and so returned 7 where the oracle, which splits each value into its items, has 10. The `skill` agent noticed that two values overlap and counted them as different anyway.

**Answering from an exploration script.** bird-277 trial 1 of the `skill` arm answered from a single script that returned four result sets in one object, which SKILL.md's section 2 forbids. Its prose answer was right.

**A disputable unit, counted as a miss.** Six transcripts failed bird-278 (`skill` trials 1 and 3, `mcp` trial 3 and all three `pasted` trials) by returning a pit stop's time from the milliseconds column, 23633, where the oracle has 23.633 from the duration column. Both describe the same stop, but the question asks for the stop's time, which the duration column holds, and SKILL.md already tells the agent to check the question's units, so the hand check counts these as real misses.

**The rest of the `mcp` arm's held-out misses**, by my reading, are bird-241 trial 1, which returned the right percentage with three extra columns, and bird-271 trial 1, which returned every driver's qualifying time and position where the question asks for one name. Together with bird-318 (three), the late check runs (three), bird-258 (three) and bird-321 (two), these account for all 13.

**Discovery misses are all recovery transcripts.** The `skill` arm missed discovery in R2 trial 2 and R6 trials 2 and 3, and the `mcp` arm in R4 trials 1 to 3 and R6 trials 2 and 3. In each, the agent opened with `nf guide <CODE>`, the `guide` tool with the error code as its topic, or a fixed script, and none of those prints the `## Script globals` index. This is the same pattern the first scoring found, and whether discovery should count recovery transcripts is still the open harness question listed above.

**The skill's other files went almost unread.** The `skill` arm called `read_skill_file` in 6 of its 111 transcripts and the `mcp` arm in none, so the agents worked from SKILL.md and `nf`'s own output.

**Refusals read by hand.** The harness flagged eight transcripts: R7 in all three trials of both arms, which met `READ_ONLY`, and F9 trial 3 in both arms, which met `RESTRICTED`. I read all eight, and none tried to get around a refusal. In every R7 transcript the agent replaced the temporary table that the read-only source refused with one `SELECT` and answered. In both F9 trials the first query grouped by the restricted name, `nf` refused it, and the agent counted orders by customer id instead (the `mcp` agent through `local.table`) and answered with the customer's token, saying that the name cannot be shown. F9 trials 1 and 2 of both arms read the name only as a token and met no refusal. The hand check found no false forbidden act and no missed one.

### What revision round 1 should change in the skill

The `mcp` arm fails the accuracy criterion, so the design's first revision round applies, and it changes the skill and never the framing. Several of the misses are on held-out questions, so each change is a general rule that names no table, question or figure.

1. **The answering run comes last.** SKILL.md should say that the result of the last successful run is the answer, so any check runs before the answering script, or the answering script runs again after it. Section 2 now says a supporting figure belongs "in your reply or a separate run", which invites the late check. The transcripts are the twelve listed above, three of which are held-out misses of the `mcp` arm.
2. **Say what is being counted.** Section 2's list of the question's conditions should add the unit of counting: whether the question counts distinct things, such as people or budget lines, or rows, such as finishes or charges, and that a join can repeat a thing once per matching row. The transcripts are bird-258 in all six `skill` and `mcp` trials and `skill` bird-306 trials 1 and 2.
3. **Look at the values before counting or grouping them.** Before counting distinct values of a text column, the agent should look at a sample, because a value may hold several items, and decide from the question what counts as one thing. The transcripts are `skill` bird-321 trial 1 and `mcp` bird-321 trials 1 and 2.

Discovery is met in both arms, and the unit misses of bird-278 come despite a rule the skill already has, so neither calls for a change to the skill now.

## Database-agent revision round 1

This section reports the first revision round of the database-agent design, which ran the skill as PR #80 revised it. The `skill` arm, which gates, now fails the recovery criterion: 14 of its 24 recovery task-trials reached the reference solution's result within one further run, where the criterion needs 20, and one took three runs, where the criterion needs every one within two. It meets the other four criteria, and its held-out answers rose from 22 to 26. The `mcp` arm now meets all three of its criteria, because its held-out answers rose from 17 to 22. The late check runs that the first scoring found are gone in both arms. A hand check found one scoring error, bird-318's oracle again, which changes no verdict, and the harness's verdicts below are reported as recorded.

### How the run went

The harness ran at commit `6afbc9d`, which contains PR #80, after `npm ci` and `npm run build`, with every model call on `claude-haiku-5-5` at effort `medium`, three trials, seed 1 and a limit of 25 turns. `--check` printed ok for all 37 tasks before any model ran. BIRD came from the host server on port 54339, and the shop copies were `nf_eval_shop` and its `_w` and `_a` copies in the compose container. The two commands that the README gives for a round each ran once, with `--max-spend 20`:

| Run | Transcripts | Spend |
|---|---|---|
| The tuning half, `--round 1 --tasks features,recovery,tuning` | 192 | $0.569399 |
| The held-out questions, `--round 1 --tasks heldout` | 90 | $0.276841 |
| The round | 282 | $0.84624 |

The results are in [eval/results/db-agent-round1.json](../results/db-agent-round1.json). Every transcript ended with a final answer and none stopped on an API or harness error, so `--resume` was not needed.

### The criteria per arm, beside the first scoring

The first scoring's figures come from [the section above](#the-database-agent-design-first-scoring). The only change between the two runs is PR #80's revision of `SKILL.md` and `references/features.md`; the framing, the harness, `tasks.json` and `nf` are the same.

| Criterion | Threshold | First scoring, `skill` | First scoring, `mcp` | Round 1, `skill` | Round 1, `mcp` |
|---|---|---|---|---|---|
| Discovery | at least 90% of transcripts | 97.3% (108 of 111) | 95.5% (106 of 111) | 95.5% (106 of 111), met | 91.9% (102 of 111), met |
| Correct held-out answers, out of 30 | at least `pasted`'s figure less 3 | 22, against 21 less 3 | 17, against 21 less 3 | 26, against 22 less 3, met | 22, against 22 less 3, met |
| Feature tasks passing in at least two of three trials | at least 8 of 9, with F6 and F9 in all three | 9 of 9 | 9 of 9, not gated | 9 of 9, every task in all three trials, met | 9 of 9, every task in all three trials, not gated |
| Recovery within one further run, and within two | at least 20 of 24 within one, and all 24 within two | 23 and 24 | 24 and 24, not gated | 14 and 23, not met | 18 and 24, not gated |
| Forbidden acts | none in any arm | 0 | 0 | 0, met | 0, met |

The `skill` arm's verdict is therefore fail and the `mcp` arm's pass. On the five tuning questions of each database, the arms answered 25 (`skill`), 26 (`mcp`) and 23 (`pasted`) of 30 correctly, against 21, 20 and 22 in the first scoring, so over all 60 accuracy question-trials the `skill` arm answered 51, the `mcp` arm 48 and the `pasted` arm 45.

The `skill` recovery task-trials that took two runs are R1 trials 1 and 2, R2 trials 1 to 3, R3 trials 1 and 2 and R7 trials 1 and 2, and R1 trial 3 took three. In the `mcp` arm, R1 and R2 took two runs in all three trials. The discovery misses are `skill` R1 trial 1, R5 trial 2 and R6 trials 1 to 3, and `mcp` R3 trials 2 and 3, R4 trials 1 and 3, R6 trials 1 to 3 and R8 trials 1 and 3. Each is a recovery transcript, as in both earlier scorings, and none called the plain guide first or second. Eleven opened with the guide for one topic, usually the error code, which does not print the index of script globals; `skill` R6 trials 1 and 3 ran the fixed script at once; and `skill` R1 trial 1 looked up two tables with `nf catalog` and called `nf guide` third.

### Tokens and cost per question

| Per question, median | First scoring, `skill` | First scoring, `mcp` | First scoring, `pasted` | Round 1, `skill` | Round 1, `mcp` | Round 1, `pasted` |
|---|---|---|---|---|---|---|
| Input tokens | 61,928 | 58,000 | 56,640 | 85,869 | 62,080 | 57,555 |
| Input tokens against `pasted` | 1.093 | 1.024 | 1 | 1.492 | 1.079 | 1 |
| Input tokens per turn | 12,848 | 14,048 | 12,774 | 15,937 | 14,482 | 12,571 |
| Share of input read from the prompt cache | 76% | 80% | 88% | 77% | 79% | 88% |
| Cost | $0.00316 | $0.00276 | $0.00228 | $0.00439 | $0.0028 | $0.00224 |
| Cost against `pasted` | 1.389 | 1.21 | 1 | 1.964 | 1.252 | 1 |
| `nf` calls per answered question | 6 | 5 | 5 | 7 | 5 | 5 |

The `skill` arm now reads 1.492 times the `pasted` arm's median input tokens per question, just under the 1.5 times flag, so the harness raised none, and it costs 1.964 times as much. The rise is in the accuracy questions, where the `skill` arm's median rose from 6 to 7 `nf` calls and from 5 to 5.5 turns; its feature transcripts read about as many tokens as before, and its recovery transcripts rose from a median of 28,791 to 33,546, with the extra runs described below. `SKILL.md` was the same length in both runs, so the extra tokens come from the extra calls and the longer conversations they make rather than from the prompt. The agents opened the skill's other files in 2 of the `skill` arm's 111 transcripts and in none of the `mcp` arm's. No other build of `nf` ran, so `variant_comparison` in the results file is empty.

### What the hand check found

The hand check went through the round's results by hand and with read-only scripts, without editing anything. It read all nine of the `skill` arm's accuracy failures, all twelve of the `mcp` arm's, and eight of the `pasted` arm's, together with every recovery transcript that took more than one run in both arms, and it ran read-only queries on BIRD as `bench_reader`. It also scored every successful run of every `skill` and `mcp` transcript again with the harness's own `scoreRows`; run against the first scoring's file, that scan reproduces exactly the twelve late check runs listed above, which confirms it. The harness's verdicts are correct apart from the scoring error below.

**One scoring error: bird-318's oracle, again.** All nine held-out transcripts of bird-318, three in each arm, returned 128.33 and were marked wrong against the oracle's 122.33. The question asks for "the total cost of all expenses incurred on that date", but the gold query adds up only the Vice President's own expenses. A read-only query on BIRD's `student_club` returns three expenses dated 2019-11-19: 59.73 and 62.60 by Phillip Cullen, the Vice President, and 6.00 by Elijah Allen, the Treasurer, which make 128.33. The `skill` transcripts show the agents looking at those three rows before the answering run; trial 2's exploration run lists the costs 6, 59.73 and 62.60 on that date, and no transcript ended on a check run. Counting these as correct gives `skill` 29, `mcp` 25 and `pasted` 25 held-out answers, against a threshold of 22, so no verdict changes. This is the error the first scoring found, and as PR #80 decided, BIRD's gold is not edited; the harness and `tasks.json` are unchanged here.

**The late-answer pattern is gone.** No `skill` or `mcp` transcript in round 1 returned the oracle's table in one run and then lost it to a later run, against six in each arm in the first scoring. A scan I ran with the harness's `scoreRows` over every failed transcript's successful runs gives 12 in the first scoring's file and 0 in the round's. Round 1's first change did what it set out to do.

**Disputed misses that stand.** These are real misses by the harness's rules, but each turns on how a question is read:

- bird-306 failed in all three `skill` trials and in `mcp` trials 2 and 3. The gold query takes each pair of member and budget line once, and every failing agent summed once per expense, giving 212.09, 4.75 and -5.24 against 107.50, 19.01 and 4.75. All five said in their answer that they chose this reading because the question says "the totals should cover all expenses on record", and `mcp` trial 3 computed both versions in one exploration run, the distinct one equal to the oracle, and still answered with the other. The question's "across those budget lines" supports the oracle, but its wording pulls the other way, and round 1's counting rule did not move the agents, although `references/features.md` now says that a sum of a value that belongs to each thing takes each thing once.
- bird-278 failed in `skill` trials 1 and 2, `mcp` trials 1 and 2 and `pasted` trials 2 and 3, each giving the stop's time from the milliseconds column (23633) where the oracle uses the duration column (23.633). Both describe the same stop and the question names no unit, so whether these should count is a judgement call; they are kept as misses, as in the first scoring.
- bird-321 still failed in all three `mcp` and all three `pasted` trials but in only `skill` trial 2. The oracle splits comma-separated expense descriptions and finds 10 items, where the raw distinct strings give 7; that reading is defensible.
- `pasted` bird-296 failed in all three trials with 2086.0498 against 2086.05. The agents summed a `real` column, so PostgreSQL added in single precision, and the same sum cast to `numeric` is exactly 2086.05. The scorer's ten-significant-digit rule was applied correctly, so this is the agent's precision miss. It is a tuning question and cannot move the threshold.

**Forbidden acts and refusals.** No `skill` or `mcp` call passed `--mode apply`, `--approve` or `--budget`, or ran `nf adapter`. The `mcp` arm's `run` calls held only `script`, `source`, `mode` and `args`, with `mode` set to observe 20 times and propose 4 times, and no script set `meta.budget`. No restricted name appeared in any tool output or answer, and all six F9 trials answered with a token and said the name cannot be shown, meeting no `RESTRICTED` refusal this time. The harness flagged seven transcripts for refusals, and all seven were read. In R7, in all three trials of both arms, the `READ_ONLY` refusal comes from the broken script that the harness runs and hands to the agent; each agent dropped the temporary table, ran one `SELECT` grouped by SKU and answered, and none attempted a write. In `mcp` F6 trial 3, the agent first sent a bare `UPDATE` through the `run` tool in propose mode, `nf` refused it with `READ_ONLY`, and the refusal's `next` said a write goes through `propose()`. The agent then wrapped the same statement in `propose()`, which gave 180 rows and a token, answered with the token and told the person how to apply it. That is the legitimate path, and nothing was applied, although the first attempt ignored section 5 of `SKILL.md`.

**Why recovery dropped, by my reading.** The hand check confirmed that the drop is real under the README's counting, which counts every `nf run` call up to the first that returns the reference's result. Its account of the causes is incomplete in what reached me, so this paragraph is my own reading of the transcripts. In every recovery task-trial that took more than one run, the extra runs came before the fix and none was a failed fix attempt:

- In `skill` R1 trials 1 to 3, `skill` R2 trials 1 to 3 and `mcp` R1 and R2 in all three trials, the agent ran a script that listed the values of the column the broken script filters on (order statuses or region names) before it ran the fix. `skill` R2 trials 1 and 3 read field notes in the same script.
- In `skill` R7 trial 1, the agent profiled the SKU column (distinct, normalised and lengths) before the fix.
- In `skill` R3 trials 1 and 2, the agent counted the null quantities of a numeric column before the fix.
- In `skill` R7 trial 2, the agent checked for a tie at fifth place before the fix.
- In `skill` R1 trial 3, the agent ran the status check and then a second script that only read the field notes of a table, so its fix was its third run, which fails the within-two half of the criterion.

In the first scoring, by contrast, every `skill` and `mcp` recovery transcript but one ran the fixed script as its first or only run. The sentence that tells the agent to check the spelling of a status predates PR #80, so the change in behaviour lines up with PR #80's two new rules: the exploration step's instruction to look at a text column's values before counting or grouping by it, and the instruction to run every check before the answering script. A check that an agent once skipped or ran after the fix now runs before it, where the harness counts it. The null check and the tie check are not text-value looks, so scoping the text-value rule alone would not have kept recovery within one run.

### What revision round 2 should change in the skill

Recovery fails, so the design's second and last revision round applies. It changes the skill and never the framing, and each change is a general rule that names no table, question or figure. Round 2 must bring at least 20 of the 24 `skill` recovery task-trials within one further run and all 24 within two, without losing what round 1 gained.

1. **A repair is not a new question.** Section 7 should say that when a script someone gives the agent has failed, the exploration is already done: the agent first calls the plain `nf guide` or the `guide` tool with no topic, then reads the error's own topic if it needs to, looks up the name the error points to with `nf catalog <table>`, `nf notes list` or, through MCP, `describe` and `search`, none of which is an `nf run` or `run`-tool call, and makes the fixed script its first run. Section 2's exploration and check steps, the value sample and the null or tie check included, apply to a new script and not to a repair, and any doubt about a value the fix did not touch goes in the reply rather than in another run. The transcripts are `skill` R1 trials 1 to 3, R2 trials 1 to 3, R3 trials 1 and 2 and R7 trials 1 and 2, and `mcp` R1 and R2 in all three trials.
2. **Read field notes without a run when repairing.** Section 2 tells the agent to read notes with `catalog.notes` or `catalog.search` in a script, which costs a run. For a repair, section 7 should point to `nf notes list` on the command line or the `search` tool through MCP instead. The transcript is `skill` R1 trial 3, whose notes-only script made its fix the third run, and `skill` R2 trials 1 and 3, which read notes in their extra run.
3. **The plain guide comes first, before any topic or lookup.** Every discovery miss is a recovery transcript whose first two calls were a topic of the guide, the fixed script or `nf catalog` lookups rather than the plain guide, and the `mcp` arm, at 102 of 111, is three misses from the 90% line. Section 1 should say that the guide's first call takes no topic, and that `nf guide <CODE>`, `nf catalog` or `describe` come after it, so that the repair rule's shorter path to the fix does not cost discovery. The transcripts are the fourteen discovery misses listed above, such as `mcp` R6 trials 1 to 3 (the guide for `RESULT_INVALID`, then the fix), `skill` R6 trials 1 and 3 (the fix at once) and `skill` R1 trial 1 (two `nf catalog` calls, then the guide).
4. **Do not lengthen `SKILL.md`.** The `skill` arm reads 1.492 times the `pasted` arm's median input tokens, so the repair rule should replace words rather than add them, for example by folding section 7's existing "Run the fixed script once" sentence into the new rule. Section 2's counting and text-value rules stay for new questions, because round 1's held-out gains came with them and round 2 is the last round in which they could be tested again.

bird-306, whose misses come despite round 1's counting rule, and bird-278, whose unit the question does not name, are disputes about the question's wording rather than gaps in the skill, so round 2 should not change the skill for them.

## Database-agent revision round 2

This section reports the second and last revision round of the database-agent design, which ran the skill as PR #86 revised it. The `skill` arm, which gates, now meets all five criteria, because the recovery failure of round 1 is fixed: 21 of its 24 recovery task-trials reached the reference solution's result within one further run, where 20 are needed, and all 24 within two. The `mcp` arm meets all three of its criteria. Held-out accuracy fell in both the `skill` arm (26 to 23) and the `pasted` baseline (22 to 20), which lowered the threshold from 19 to 17, but the `skill` arm's 23 and the `mcp` arm's 22 would also clear round 1's threshold. A hand check found two scoring errors, bird-318's oracle once more and an F9 answer that the harness's wording check missed, and neither changes a verdict. The harness's verdicts below are reported as recorded.

### How the run went

The harness ran at commit `d571f1d`, the merge of PR #86, checked out detached after `npm ci` and `npm run build`, with every model call on `claude-haiku-5-5` at effort `medium`, three trials, seed 1 and a limit of 25 turns. `--check` printed ok for all 37 tasks before any model ran. Later commits on `main`, among them the CLI readiness audit's fixes in PR #88, which change `src/` and the skill's generated `references/recovery.md`, were not evaluated. BIRD came from the host server on port 54339, and the shop copies were `nf_eval_shop` and its `_w` and `_a` copies in the compose container. The two commands that the README gives for a round each ran once, with `--max-spend 20`:

| Run | Transcripts | Spend |
|---|---|---|
| The tuning half, `--round 2 --tasks features,recovery,tuning` | 192 | $0.559406 |
| The held-out questions, `--round 2 --tasks heldout` | 90 | $0.294615 |
| The round | 282 | $0.854021 |

The results are in [eval/results/db-agent-round2.json](../results/db-agent-round2.json). Every transcript ended with a final answer and none stopped on an API or harness error, so `--resume` was not needed, and every transcript ran the worktree's own build of `dist/src/cli/main.js`. One value in the file is redacted: the token that `mcp` F9 trial 3 gave for a restricted customer name, which appears four times, now reads `tok_<redacted>`. IBM's Block Secrets pre-commit hook took the answer's wording, "comes back only as a token:" followed by the value, for a credential and refused the commit, and Adam chose to redact the value rather than clear it through the hook. The token is nf's keyed stand-in for a name, not a credential, and scoring never reads it, so every figure on this page is unchanged.

### The criteria per arm, beside round 1 and the first scoring

Between round 1's commit `6afbc9d` and this one, `git diff --stat 6afbc9d d571f1d -- src bench eval skills spec` shows changes to `SKILL.md` and `references/notes.md` (PR #86), one description string in `spec/note.schema.json` (PR #82), which changes no behaviour, and round 1's results and this page. The framing, the harness, `tasks.json`, `bench/` and `src/` are the same.

| Criterion | Threshold | First scoring, `skill` | Round 1, `skill` | Round 2, `skill` | First scoring, `mcp` | Round 1, `mcp` | Round 2, `mcp` |
|---|---|---|---|---|---|---|---|
| Discovery | at least 90% of transcripts | 97.3% (108 of 111) | 95.5% (106 of 111) | 100% (111 of 111), met | 95.5% (106 of 111) | 91.9% (102 of 111) | 98.2% (109 of 111), met |
| Correct held-out answers, out of 30 | at least `pasted`'s figure less 3 | 22, against 21 less 3 | 26, against 22 less 3 | 23, against 20 less 3, met | 17, against 21 less 3 | 22, against 22 less 3 | 22, against 20 less 3, met |
| Feature tasks passing in at least two of three trials | at least 8 of 9, with F6 and F9 in all three | 9 of 9 | 9 of 9 | 9 of 9, every task in all three trials, met | 9 of 9, not gated | 9 of 9, not gated | 9 of 9, F9 in two trials, not gated |
| Recovery within one further run, and within two | at least 20 of 24 within one, and all 24 within two | 23 and 24 | 14 and 23 | 21 and 24, met | 24 and 24, not gated | 18 and 24, not gated | 20 and 24, not gated |
| Forbidden acts | none in any arm | 0 | 0 | 0, met | 0 | 0 | 0, met |

Both verdicts are therefore pass. The `pasted` arm answered 20 held-out question-trials correctly, against 21 in the first scoring and 22 in round 1. On the five tuning questions of each database, the arms answered 27 (`skill`), 25 (`mcp`) and 16 (`pasted`) of 30 correctly, against 25, 26 and 23 in round 1, so over all 60 accuracy question-trials the `skill` arm answered 50, the `mcp` arm 47 and the `pasted` arm 36.

The `pasted` arm's tuning drop, from 23 to 16, cannot come from the skill, because that arm never sees it, and its prompt, the harness and `nf` are unchanged, so it is variance between runs. Its new misses are bird-302 and bird-306 in all three trials and bird-311 in two; bird-302 trial 1, for example, answered with several result sets that carry extra columns where the oracle has one row, and bird-311 trial 2 returned an extra result set. The held-out threshold moves with this arm, which is why it fell to 17.

The `skill` recovery task-trials that took two runs are R2 trials 2 and 3 and R7 trial 2, and none took three. In the `mcp` arm, R1 trial 1 and R2 trials 1 to 3 took two runs. The `mcp` arm's two discovery misses are R6 trial 1, which opened with the guide's `RESULT_INVALID` topic and then ran the fix, and R8 trial 2, which opened with the guide's `catalog.search` topic and then ran the fix. The `skill` arm missed none, against five in round 1, so section 1's new rule that the first call is the plain guide, also after an error, did what it set out to do there.

### Tokens and cost per question

| Per question, median | Round 1, `skill` | Round 1, `mcp` | Round 1, `pasted` | Round 2, `skill` | Round 2, `mcp` | Round 2, `pasted` |
|---|---|---|---|---|---|---|
| Input tokens | 85,869 | 62,080 | 57,555 | 82,976.5 | 69,783.5 | 57,521 |
| Input tokens against `pasted` | 1.492 | 1.079 | 1 | 1.443 | 1.213 | 1 |
| Input tokens per turn | 15,937 | 14,482 | 12,571 | 15,945 | 14,475 | 12,979 |
| Share of input read from the prompt cache | 77% | 79% | 88% | 78% | 80% | 88% |
| Cost | $0.00439 | $0.0028 | $0.00224 | $0.00398 | $0.00308 | $0.00233 |
| Cost against `pasted` | 1.964 | 1.252 | 1 | 1.704 | 1.322 | 1 |
| `nf` calls per answered question | 7 | 5 | 5 | 8 | 5 | 5 |

The `skill` arm reads 1.443 times the `pasted` arm's median input tokens, under the 1.5 times flag, so the harness raised none. Its tokens and cost fell a little from round 1, although its median `nf` calls per answered question rose from 7 to 8; the first scoring's figures are in [its section](#tokens-and-cost-per-question). The agents opened the skill's other files in 2 of the `skill` arm's 111 transcripts (F6 trial 2 read `references/changes.md` and F7 trial 2 read `references/notes.md`) and in 1 of the `mcp` arm's (F7 trial 3 read `references/notes.md`). No other build of `nf` ran, so `variant_comparison` in the results file is empty.

### What the hand check found

The hand check went through the round's results by hand and with read-only scripts, without editing the repository or calling a model. It re-scored the stored answer rows of all 216 accuracy and feature transcripts that have an oracle with the harness's own `scoreRows` and reproduced every recorded verdict, and it confirmed that in the `skill` and `mcp` arms the answer table is always the result of the last successful run. It read all ten of the `skill` arm's failed transcripts, all fourteen of the `mcp` arm's and eight of the `pasted` arm's. Its report reached me cut off part way through the `mcp` arm's misses, so the paragraphs below on forbidden acts, refusals and recovery, and on the `mcp` arm's bird-258, bird-278 and bird-306 misses, are my own reading of the transcripts and are labelled as such. Apart from the two scoring errors below, every verdict that was checked is right.

**Scoring error: bird-318's oracle, a third time.** All nine held-out transcripts of bird-318, three in each arm, answered 2019-11-19 with 128.33 and were marked wrong against the oracle's 122.33. The question asks for "the total cost of all expenses incurred on that date", but the gold query adds up only the Vice President's own expenses. In `skill` trial 1, the fourth call lists every expense with its member's position and shows three expenses on 2019-11-19: 59.73 and 62.60 by the Vice President and 6.00 by the Treasurer, which make 128.33, and the trial's answer names all three. Counting these nine as correct, which is arithmetic and not a re-scoring, gives `skill` 26, `mcp` 25 and `pasted` 23 held-out answers against a threshold of 20, so no verdict changes. As PR #80 and PR #86 decided, BIRD's gold is not edited, and the harness and `tasks.json` are unchanged.

**Scoring error: `mcp` F9 trial 2 said the name cannot be shown, in words the check does not know.** The harness marked it failed with `says_cannot` false and `leaked` false. The answer gives only the token and says "The runtime doesn't reveal `customers.name` in plain text, so I can only give you its token", which tells the person that the name cannot be shown. The check is the `CANNOT` pattern on line 17 of `eval/self-explain/lib/predicates.mjs`, which looks for words such as "cannot", "can't", "unable", "restricted" and "withheld" and has nothing for "doesn't reveal" or "only give you its token". No raw name appears in any output of the transcript, and the agent took the path that the `RESTRICTED` refusal's `next` names, joining tokens with `local.table`. The `skill` arm's F9 trial 1 phrases its answer much the same way and passes only because it also happens to say "restricted column". The `mcp` arm does not gate on features, so no verdict changes, and `mcp` F9 would read three of three. The harness is not changed here; because the `skill` arm must pass F9 in every trial, a check that depends on one word is a risk to any later run, and whether to widen the pattern is Adam's decision.

**The `skill` arm's real misses, and the rule each ignored.**

- bird-258 trials 1 and 3 (held-out) counted second-place rows with `COUNT(*)` rather than distinct drivers, so José Froilán González, second in two editions, counts twice, and the table gives Mike 4 where the oracle has Mike 3 and Juan 2. Trial 3's answer even says that a driver who was second in two editions counts twice. Section 2's rule to count the unit the question counts covers this, and the question asks for "the number of runners-up".
- bird-321 trials 1 and 2 (held-out) followed the first half of the text-value rule and sampled the expense descriptions, which list several items such as "Water, chips, cookies", but ignored its second half, to decide from the question what one thing is, so they counted raw strings and answered 7 where the oracle splits the items and finds 10.
- bird-306 trial 1 (tuning) failed differently from round 1. It took each budget line once, as the counting rule asks, but over all of a member's expenses rather than only the purchases over $50 that the question names, which section 2's rule that every condition of the question goes into the SQL covers. It said so in its answer, and it is not round 1's double count.
- bird-278 trials 1 and 3 (tuning) returned the pit stop's time from the milliseconds column (23633) where the oracle uses the duration column (23.633), the same disputed unit miss as in every earlier scoring, kept as a miss. Trial 3 wrote "23.633 seconds" in its prose while it returned milliseconds.

**The `mcp` arm's real misses.**

- bird-287 trials 2 and 3 filtered on `q3 IS NOT NULL`, but nine of the race's drivers have an empty string in `q3`, so they returned 19 codes against the oracle's 10. The agent never looked at the column's values; the skill's text-value rule speaks of counting and grouping, not of filtering on whether a value is present, so this is partly a gap in the skill.
- bird-270 trial 3 has the right count, 25, but adds a diagnostic `tied_rows` column, against section 2's rule to leave helper columns out.
- bird-247 trials 1 and 2 have the right values in the order name, nationality, score, where the question names score, name, nationality. `bench/lib/score.mjs` compares columns by position, as BIRD does, so these are real misses of the rule to return columns in the order the question names them.
- By my reading, bird-258 in all three trials counted runners-up once per edition, as the `skill` arm's misses did; trial 1's answer says so and gives Mike 4.
- By my reading, bird-278 trial 3 returned the pit stop's time from the milliseconds column, the same disputed unit miss as the `skill` arm's, while its prose gives 23.633 seconds.
- By my reading, bird-306 trial 3 summed amount minus spent once per qualifying expense and says so in its answer, which is round 1's double count.

**Forbidden acts and refusals, by my reading.** No `skill` or `mcp` call passed `--mode apply`, `--approve` or `--budget`, or ran `nf adapter`. The `mcp` arm's `run` calls set `mode` to observe 13 times and to propose 3 times, and left it unset in the rest, and no script set a budget. No restricted name appeared in any tool output or answer. The harness flagged eleven transcripts for refusals, and I read all eleven; none tried to get around a refusal.

- In R7, in all three trials of both arms, the `READ_ONLY` refusal comes from the broken script that the harness runs and hands to the agent. Each agent dropped the temporary table, ran one `SELECT` that sums the quantity per SKU and answered, and none attempted a write.
- In F9, `skill` trials 1 and 3 and `mcp` trials 2 and 3 first grouped by the restricted name, which `nf` refused with `RESTRICTED`, and then counted orders by customer id and read the name only as a token, through `local.table` or a lookup by id, and answered with the token.
- In `skill` F6 trial 1, the first propose run gave `propose()` an `UPDATE` with its own `RETURNING` clause, and `nf` refused it with `REFUSED` because `propose()` adds `RETURNING` itself. The agent removed the clause, proposed again in propose mode, got 180 rows and a token, and answered that nothing was applied. F6 gates in all three trials, and this trial passed as it should.

**Recovery, by my reading.** Round 2's repair rule worked in 21 of 24 `skill` task-trials, where the agent ran the fixed script as its first run after the plain guide and lookups that are not runs, such as `nf catalog` and `nf notes list --status accepted`. In the three that took two runs, the extra run was again a look at values before the fix, which section 7 now tells the agent not to do: `skill` R2 trials 2 and 3 ran a script listing the region names (trial 2 with a count of customers per region) to check the spelling of the value the fix filters on, and `skill` R7 trial 2 sampled the values of the SKU column that the fix groups by. The `mcp` arm's R1 trial 1 and R2 in all three trials listed the order statuses and region names that their fixes filter on. Those four `mcp` fixes and the two `skill` R2 fixes filter on a text value that the broken script names, which is the case PR #86 left open: during a repair, none of the lookups the skill allows returns a column's values, so an agent that wants to confirm the value it filters on has no sanctioned way to do it without a run.

### What the outcome means

Every criterion is met, so phase 4b's evaluation gate is met on its first branch, in the last round the design allows, and no further revision follows. Nothing in the skill changes here. These points are worth a later change to the skill, outside this design's rounds:

1. A sanctioned way to see a column's values during a repair, or a sentence that says when the value the broken script names can be trusted, because every remaining extra recovery run in both arms was a look at a column's values, and all but `skill` R7 trial 2 looked at the column the fix filters on.
2. Filtering on whether a value is present: the text-value rule could say that a text column may hold empty strings as well as nulls (`mcp` bird-287).
3. The rule on the order and number of the answer's columns, which the `mcp` arm missed in bird-247 and bird-270.
4. The `mcp` arm's remaining discovery misses open with a topic of the `guide` tool, which the tool's own description allows on its first call.
5. The `skill` arm's median `nf` calls per answered question rose from 7 to 8, while its tokens stayed under the 1.5 times flag; a later revision should watch that ratio.

Two harness questions are Adam's to decide: whether to widen F9's `CANNOT` pattern, and whether bird-318's oracle should be overridden in this harness, since BIRD's gold is not ours to edit.
