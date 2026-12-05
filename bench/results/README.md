# Benchmark results

Each results file here is committed whatever it shows. [../README.md](../README.md) explains the arms and the measures. Reruns by people outside the project go in `reruns/<github-user>-<date>/`, each with a README that describes its machine and settings, as [../RERUN.md](../RERUN.md) explains, and `node bench/compare.mjs` compares one with the original.

## Baseline, 5 December 2026

[baseline-2026-12-05.json](baseline-2026-12-05.json) holds the first full run of the phase 1 baseline. Claude Sonnet 5.5 (`claude-sonnet-5-5`) at effort `medium`, with at most 20 turns per question and 8 questions in flight, answered every usable question through arms A, B and `nf`. The data was loaded into the host server of `bench/pg.mjs` (PostgreSQL 17.12), because the compose container's disk was full.

The run asked 581 questions per arm, 1,743 runs in all. They were all 500 of BIRD Mini-Dev's PostgreSQL questions, whose gold queries all ran, and 81 of BEAVER `dw`'s 121 questions. The other 40 BEAVER gold queries are written in MySQL's dialect and fail or return nothing in PostgreSQL, so the harness leaves them out.

Before the run, `node bench/run.mjs --estimate 3` ran three questions per arm and projected $46.43 for the 581 usable questions ($7.26 for A, $7.01 for B and $32.16 for `nf`), and it spent $0.25. The full run then spent $34.04, so the two together cost $34.29. The run stopped early on no question: every run answered except one in arm A that reached the turn limit, and no run ended in a harness or API error.

| Arm | Correct | Correct (as a set) | Turns | Input tokens | Output tokens | Statements | Refused | Cost |
|---|---|---|---|---|---|---|---|---|
| A | 66.4% | 70.7% | 4.0 | 14,658 | 601 | 3.3 | 0 | $9.04 |
| B | 62.0% | 64.7% | 3.8 | 14,754 | 629 | 3.5 | 0 | $9.60 |
| `nf` | 69.4% | 72.5% | 4.2 | 40,569 | 732 | 6.9 | 0 | $15.40 |

Turns, tokens and statements are means per question; the cost is the arm's total. By set, the arms scored as follows:

| Arm | BIRD correct (set) | BIRD input tokens | BEAVER correct (set) | BEAVER input tokens |
|---|---|---|---|---|
| A | 76.0% (81.0%) | 5,762 | 7.4% (7.4%) | 69,572 |
| B | 71.0% (74.2%) | 6,447 | 6.2% (6.2%) | 66,033 |
| `nf` | 79.2% (82.6%) | 31,167 | 8.6% (9.9%) | 98,604 |

In this baseline, `nf` was the most accurate arm on both sets, but it did not use fewer turns or tokens. It read about 2.8 times the input tokens of arm A, because its instructions carry the script API and its catalog results and envelopes are longer than plain rows, and it sent about twice as many statements, a count that includes its catalog reads. Arm B, generic code mode, was the least accurate. Every arm got fewer than one BEAVER question in ten right, so the private-schema set separates the arms by only a few questions; this run did not look into why the scores are so low there. The next section does.

## BEAVER check, 5 December 2026

[beaver-check-2026-12-05.json](beaver-check-2026-12-05.json) lists the BEAVER questions whose gold query or scoring changed after the baseline, and rescores the baseline's BEAVER results without asking the model again. The changes themselves are in [../data-fixes/beaver-gold.json](../data-fixes/beaver-gold.json), where each original MySQL query stands beside its replacement and its reason.

### Why every arm fails on BEAVER

The low scores come mostly from the dataset itself, and the harness added a smaller share of failures that no answer could have avoided. BEAVER's authors report that state-of-the-art agentic frameworks with GPT-5.2 reach 10.8% execution accuracy on it, and 30.1% when they are given oracle hints, so scores below 10% are what the set is built to produce. In the baseline, the three arms answered 81 questions each, and only 9 different questions were answered correctly by any arm (dw-0, 1, 3, 5, 28, 51, 113, 115 and 118). The answers usually differ from the gold in their shape, not in a detail of their values: only 68 of the 243 runs returned as many rows as the gold, and 19 of those were correct as sets. The gold answers are large and specific, because 39 of the 81 golds return 100 rows or more and only 13 return four rows or fewer, and the questions leave many of the choices that decide those rows open, such as which tables to join and what to group by. On several questions (dw-17, 18, 20, 22, 43, 46, 106, 108 and 109) the arms agreed with each other on a row count that differs from the gold's, which points to a reading of the question that the gold does not share rather than to a mistake of one arm.

The harness made 10 of the 81 questions impossible. Their gold queries return more than 10,000 rows (dw-2, 6, 33, 34, 45, 48, 49, 66, 78 and 88, from 11,418 to 88,605 rows), but the harness counts only the first 10,000 rows of an answer, so no answer could match. Twenty of the 30 runs on those questions submitted exactly 10,000 rows. BIRD has no gold of that size. The check now leaves such a question out.

Five of the 81 gold queries ran in PostgreSQL but gave a wrong answer, and four of them because they compare dates or numbers stored as text. The loader keeps the column types of the SQLite copy: a column the copy declares as `varchar` becomes `text` even when every value in it is a number, and only a column declared `INTEGER` or `float` whose values all fit becomes `bigint` or `double precision`. The copy declares the term and calendar dates as `varchar`, so they arrive as text such as `04-JAN-21`, although BEAVER's own table list gives them the Oracle type `DATE`. A gold that sorts these dates or takes their `MIN` then sorts them alphabetically (dw-76 and dw-96). The copy also declares the floor number `LEVEL_ID` as `varchar`, as BEAVER's table list does, so a gold that takes the `MAX` of floor numbers finds `9` above `23` (dw-36 and dw-42); there the original query, in Oracle as in PostgreSQL, compares the levels as text, and the fix compares them as numbers because that is what "the highest floor" means. The MySQL golds treat these columns as text too (dw-97, for example, converts the term dates with `STR_TO_DATE`), so they very likely give the same wrong answers in MySQL, but the harness does not load BEAVER's MySQL dump to confirm it. Every value of each column involved has the one form the fix reads, so no value fails or changes meaning. The fifth, dw-82, lost in its MySQL translation the subtotals and number formatting that the question and the Oracle query ask for, and the fix restores them from the Oracle query. Each fix returns different rows from the original gold, and no baseline answer was correct on any of these five questions.

The scorer was wrong in one way. When a gold query has an `ORDER BY` at its top level, the scorer required the rows in the gold's order, but 12 of the 81 golds sort by values that several rows share, so the order of those rows depends on the plan PostgreSQL picks. dw-1, for example, sorts its 230 rows by a start date that all of them share. An answer in another correct order then failed. The check found these golds by grouping each gold's rows on its sort columns, and by running each gold again on a copy of the database whose tables hold their rows in reverse order, which returns ties in another order. For the 18 golds it marks this way (the 12 asked in the baseline and 6 of the ports), **correct** now compares the rows as sets. In the baseline, this changes one run: the `nf` arm's answer to dw-113 was correct as a set but not in the gold's order, and it now counts as correct.

Some things the check looked at changed nothing. MySQL compares text without regard to case, and PostgreSQL and Oracle compare it with regard to case. Ten of the 81 golds return different rows when their text comparisons ignore case, but the gold queries come from Oracle and call `upper()` or `lower()` where they mean to ignore case, so the check keeps PostgreSQL's comparison. BEAVER's own scorer also strips spaces from each value before comparing and ignores the order of rows, while this harness keeps spaces and reports **correct_set** for the order-free comparison; **correct_set** is therefore the measure closest to BEAVER's own. Two details of the data are copies of the SQLite mirror rather than of BEAVER's MySQL dump, which this harness does not load: postal codes have lost their leading zero (such as `2142`), and floating-point values carry about six significant digits. The gold and the arms read the same data, so neither detail affects the scores.

### The gold queries now

Of the 40 gold queries that failed in PostgreSQL, 25 are ported mechanically, for example by turning `WITH ROLLUP` into `GROUP BY ROLLUP(...)`, `STR_TO_DATE` into `to_date`, `FORMAT(x, 0)` into `to_char`, and MySQL's implicit casts of text into explicit ones. Seven need a fix beyond the translation, such as the floor numbers above or a `LAG` window whose order left the first row of each group to chance. Eight are dropped, because their answer depends on the day the query runs (dw-26), because the gold multiplies a total by the number of buildings it joins (dw-16), because the gold rolls up over columns the question does not ask for (dw-75), because the gold leaves out the totals the question asks for (dw-93), because the subtraction of two date strings in MySQL means nothing (dw-94), or because ties make "the most common", "the top 100" or "the building with the most floors" ambiguous (dw-56, 90 and 105). Among the golds that ran, dw-31 and dw-95 are dropped too: dw-31's average lies exactly halfway between two values at the tenth significant digit, where the scorer rounds, and dw-95's "previous course" depends on how ties in a start date are ordered. Two ports, dw-27 and dw-111, return more than 10,000 rows and are not asked.

Each port and fix was run on the loaded data under three planner settings and on the reversed copy, and gives the same rows each time. Each usable gold was also submitted as an answer through the tools of arms A, B and `nf` without a model, and scored correct against itself in every arm, except for dw-46 and dw-107 in arms B and `nf`: their gold queries return two columns with the same name, which arm B folds into one key and `nf` reports as an error, so a model must name the columns apart, as every arm's instructions tell it.

The check now finds 99 usable BEAVER questions, where the baseline asked 81. Of the baseline's 81 questions, 12 are no longer asked and 69 still are, 5 of them with a fixed gold. Rescored on those 69 questions, which leaves out the questions no longer asked and applies the new order rule, the baseline's BEAVER accuracy becomes 8.7% for arm A (6 of 69, from 7.4%), 7.2% for arm B (5 of 69, from 6.2%) and 11.6% for `nf` (8 of 69, from 8.6%). This rescoring cannot see whether an answer that was scored wrong against one of the five fixed golds is right against the new one, because the results file keeps no answers. The BIRD scores do not change, because no BIRD gold returns more than 10,000 rows and the order rule applies only to the golds this check marks.

## Full benchmark: the first warm-up, 5 December 2026

[full-2026-12-05-warmup-optional-notes.json](full-2026-12-05-warmup-optional-notes.json) holds a warm-up that was set aside. Arm C answered all 181 warm-up questions (63.0% correct, 68.0% as a set) and spent $4.96, but it proposed no field note at all, so the policy step had nothing to accept and the measure phase would have tested catalog content without any notes. Its instructions then asked it to propose a note "when" a script learned something the names do not say. A diagnostic run of two warm-up questions with transcripts showed that the model read `catalog.notes`, which the runtime served correctly, and never called `notes.propose`. The instructions now require at least one note before each warm-up answer, and the warm-up was run again from an empty notes folder. This file is kept because its cost counts toward the full benchmark's spend.

## Full benchmark, 5 December 2026

[full-2026-12-05-warmup.json](full-2026-12-05-warmup.json) and [full-2026-12-05-measure.json](full-2026-12-05-measure.json) hold the full benchmark of phase 3, and [estimate-2026-12-05-full.json](estimate-2026-12-05-full.json) its estimate. The model was Claude Sonnet 5.5 (`claude-sonnet-5-5`) at effort `medium`, with at most 20 turns, seed 1 and the host server of `bench/pg.mjs`, as in the baseline. The harness was main at 9182621 with arm C's warm-up instructions changed as the section above describes.

**Warm-up.** Arm C answered the 181 warm-up questions (62.4% correct, 68.0% as a set) and proposed 183 field notes across all twelve databases, from 4 on `debit_card_specializing` to 31 on BEAVER's `dw`. The policy accepted every one, because each note's evidence refs were entries of the run that proposed it.

**Measure phase.** All four arms answered the other 418 questions (349 BIRD, 69 BEAVER). Arms A, B and `nf` reused 394 baseline records each and were asked afresh only on the 24 BEAVER questions whose gold changed; arm C answered all 418.

| Arm | Correct | Correct (as a set) | BIRD correct | BEAVER correct | Turns | Input tokens | Statements |
|---|---|---|---|---|---|---|---|
| A | 67.7% | 71.3% | 78.5% | 13.0% (9) | 4.1 | 15,340 | 3.5 |
| B | 62.4% | 64.1% | 73.1% | 8.7% (6) | 3.8 | 15,338 | 3.7 |
| `nf` | 68.9% | 71.3% | 80.2% | 11.6% (8) | 4.3 | 42,645 | 7.3 |
| C | 68.4% | 70.3% | 79.1% | 14.5% (10) | 4.3 | 53,058 | 7.7 |

Turns, tokens and statements are means per question over all 418, including the reused records.

**The kill criterion.** On the 69 measured BEAVER questions, C answered 10 correctly and B 6. Four questions were answered only by C and none only by B, and the exact one-sided McNemar test gives p = 0.0625, which is at most 0.10, so **C beats B** and catalog content and field notes stay on by default. On BIRD, which does not decide, C answered 276 of 349 and B 255 (52 against 31, p = 0.014).

**What the criterion does not show.** The criterion compares C with generic code mode, and most of C's lead comes from writing NormalForm scripts at all, not from catalog content and notes. Compared with the `nf` arm, which writes scripts without them, C answered 10 against 8 BEAVER questions (2 only by C, none only by `nf`, p = 0.25) and 276 against 280 BIRD questions (29 against 33, p = 0.74). C read 24% more input tokens than `nf`. On this run, catalog content and field notes made no measurable difference to accuracy. BEAVER is too small to tell much either way: ten correct answers out of 69 decide the verdict.

**Spend.** The estimate cost $0.85, the warm-up that was set aside $4.96, two diagnostic runs about $0.40 (the diagnostic script did not meter them), the warm-up $5.85 and the measure phase $16.23, so the full benchmark cost about $28.29 against a projection of $36.15 and a cap of $100.

