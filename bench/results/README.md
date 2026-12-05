# Benchmark results

Each results file here is committed whatever it shows. [../README.md](../README.md) explains the arms and the measures.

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

In this baseline, `nf` was the most accurate arm on both sets, but it did not use fewer turns or tokens. It read about 2.8 times the input tokens of arm A, because its instructions carry the script API and its catalog results and envelopes are longer than plain rows, and it sent about twice as many statements, a count that includes its catalog reads. Arm B, generic code mode, was the least accurate. Every arm got fewer than one BEAVER question in ten right, so the private-schema set separates the arms by only a few questions; this run did not look into why the scores are so low there.
