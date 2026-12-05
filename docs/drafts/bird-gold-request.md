> **Unsent draft for Adam to review.** Nothing on this page has been sent, and the BIRD team has not been contacted. The request goes to the address that the BIRD-Interact, LiveSQLBench and BIRD-CRITIC dataset cards on Hugging Face give for their withheld solutions and test cases, bird.bench25@gmail.com, as read on 5 December 2026. Each card asks for a subject tag of its own, so check the current cards for the exact tags before sending, and send one email per dataset if the cards ask for that. [docs/design/evals.md](../design/evals.md) explains why these sets matter to the project.

# Request for the BIRD-Interact, LiveSQLBench and BIRD-CRITIC solutions

**Subject: Request for ground truth and test cases: BIRD-Interact, LiveSQLBench and BIRD-CRITIC (PostgreSQL)**

Hello BIRD team,

I am building NormalForm, a runtime in which an AI agent answers a question about a database by writing one short TypeScript script. The runtime runs the script in a sandbox, checks every SQL statement it sends, and returns the answer with a record of every statement and its rows. We evaluate it today on the BIRD dev set and on BEAVER, both loaded into PostgreSQL, and we would like to extend the evaluation to your PostgreSQL sets, because they test what our harness cannot: ambiguous questions that need a clarifying turn, follow-up questions over the same database, and fixing a user's broken SQL.

The public rows of these datasets leave the solution SQL and the test cases empty, and the dataset cards ask researchers to request them by email. We would be grateful for:

- the solution SQL and test cases of **LiveSQLBench-Base-Lite** and **LiveSQLBench-Base-Full**;
- the solution SQL and test cases of **BIRD-Interact-Lite** and **BIRD-Interact-Full**;
- the solution SQL and test cases of the PostgreSQL part of **BIRD-CRITIC** (the 530 PostgreSQL tasks).

We will use them only to evaluate our own system, keep them in a private repository, and not publish or redistribute them or train any model on them. If we report results, we will cite the benchmarks as you ask and say which version of each set we used.

Thank you for building and maintaining these benchmarks.

Best regards,
Adam Shedivy
