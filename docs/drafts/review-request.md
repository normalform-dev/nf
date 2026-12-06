> **Unsent draft for Adam to review.** Nothing on this page has been sent, and none of the people named below has been contacted. The first part is a request that Adam can adapt for each reviewer; the second part is a note for Adam about which sections and questions to point each reviewer at; the third is a note about whom to ask. It contains public handles and project pages only, and deliberately no email addresses or chat usernames.

# Review request for the Normal Form spec draft

## The request

**Subject: Would you review a draft spec for how AI agents run SQL?**

Hello,

I am working on Normal Form, a proposed standard and a TypeScript runtime for how an AI agent works with SQL databases. Instead of sending one statement per tool call, the agent writes one short TypeScript script per question. The runtime runs it in a QuickJS sandbox with no network or file access, checks every database call at a bridge, enforces budgets on statements, rows, time and result size, and returns one JSON envelope with the answer and the evidence behind it. Writes go through a propose step that is rolled back and an apply step that needs an approval the model cannot produce. The design keeps MCP Toolbox's `tools.yaml` vocabulary, and the runtime already reads an unchanged Toolbox file whose sources are PostgreSQL.

The spec draft is attached, with the files it relies on: **[attachments or a link to a public snapshot, to be filled in before sending]**. It is draft 0.2, and it describes the contracts as the reference implementation has them today. It defines six small files (the script globals, the bridge messages, the adapter contract, the dialect card, the result envelope and field notes) and a conformance suite with three levels. The six files are attached beside it, because they are the authority on field names and shapes, and so are two documents the spec points to for detail: the reference, which explains each error code, the budget counting rules, the guard's lexing rules and the saved-script format, and the security notes, which hold the threat model. Section 1 of the spec defines its terms and names these documents, and sections 18 and 19 list the questions it leaves open and the places where its own files disagree.

I am asking you because of your work on **[one sentence for this reviewer, from the note below]**. A review of the part closest to that work would help most, which for you is **[the sections for this reviewer, from "Where to point each reviewer" below]**, and I would especially value your answer to **[the two or three questions for this reviewer, from the same place]**. A short list of problems is as useful as a long review.

Whatever you raise will be either changed in the spec or answered in it, and I will send you the result. I would like to record your review in the project, with your name only if you agree. If you would rather not, or have no time, a one-line reply is fine.

Thank you,
Adam

## Note for Adam: where to point each reviewer

Section numbers below are those of draft 0.2 of the [spec draft](../spec/README.md). The repository is private, so the spec's links into it do not work for a reviewer. Before sending, attach or publish a snapshot of `docs/spec/README.md`, the six files in `spec/` (`script.d.ts`, `adapter.d.ts`, `bridge.schema.json`, `envelope.schema.json`, `card.schema.json` and `note.schema.json`), `docs/reference.md` and `docs/security.md`, because the spec sends the reader to those files for field names, the meaning of each error code, the budget counting rules, the guard's lexing rules, the token derivation and the saved-script format. Add `docs/drafts/toolbox-kind-script.md` for the Toolbox reviewer. Every reviewer should read sections 1 and 2 first, because section 1 defines the terms and section 2 says what a conforming script, adapter and host are and which parts of a host are optional. Section 20 lists what changed since draft 0.1, which matters only to someone who saw the earlier draft.

**An MCP Toolbox maintainer** (the gate's required reviewer). Point them at section 14 (named tools and the import of `tools.yaml`), section 15 (the MCP surface: the four fixed tools `guide`, `search`, `describe` and `run`, and the shape of a refusal), section 8 (the guard and read-only layers, which map to Toolbox's read-only mode) and section 6 (modes and approval), with the [Toolbox proposal draft](toolbox-kind-script.md) beside them. The questions we most want them to answer:

1. Open question 8: should the mapping from `tools.yaml` become a contract file, and could a Toolbox host that runs scripts conform with named tools and no direct `sql`?
2. Section 14's rule that a tool-level filter does not confine a script, because a script also has `sql` on the tool's source: is that the right reading of Toolbox's security model, and would Toolbox accept direct `sql` only on sources with engine-enforced read-only mode?
3. Open question 13: should a refusal always carry `next` and `see`, as section 15 requires of the MCP surface, and should `see` name a host-neutral document?
4. Open questions 12 and 17: should a host have to describe itself to an agent, as the `guide` tool does, in a parseable form or free Markdown, and may that self-description sign on to the databases outside a run, as the reference host's `guide` does without a topic?

**A reviewer from the MCP specification or its working groups.** Point them at sections 15 and 16 (the MCP surface, and how an agent learns a host through `guide`, error advice and an agent skill), section 5 (the envelope, the error object and warnings) and section 6 (modes, and why the server never applies a change). The questions we most want them to answer:

1. Whether four fixed tools with one `run` that takes a whole script is a reasonable answer to long tool lists, and how it should sit beside tool search and code mode in MCP.
2. Open question 14: should warnings carry codes as well as sentences, so that a client can act on them?
3. Open question 1: should the `info` answer, or an MCP capability, say which optional feature sets a host offers?

**A database or research reviewer** (a paper author, ADBC or Substrait). Point them at section 9 (the adapter contract and dialect card), section 10 (conformance levels and the kit), section 13 (catalog content and field notes as the agent's working memory) and section 11 (restricted columns). The questions we most want them to answer:

1. Open question 15: is a run's own acceptance of its notes (`auto:<run id>`) the right default for a working memory that later runs read as guidance, or should a person accept each note first?
2. Open questions 11 and 18: should a change token and the ledger of applied tokens be bound to the database's identity, so that an approval names the database it was given for, and may a host that keeps no ledger apply an approved token in more than one run? The project has not decided either.
3. Open questions 3 and 5: should the workspace engine get its own dialect card, and which error code should an explicit cancel give?
4. Open question 9: should restricted columns refuse every statement that names a restricted table, so that they hold against a script written to extract values?

**For every reviewer.** Section 19 lists the places where the spec's own contract files disagree with the code; a reviewer who finds another one helps as much as one who answers a question. Open questions 2, 4, 6, 7, 10 and 16 are open to anyone.

## Note for Adam: candidate reviewers

Two outside reviews, one of them by an MCP Toolbox maintainer, are no longer part of any phase's gate: Adam took them out of phase 5 on 6 December 2026, and [ROADMAP.md](../ROADMAP.md#not-scheduled) lists them as not scheduled. This note stays for when he chooses to ask. The candidates below were found from public sources on 5 December 2026. Nobody's availability, interest or conflicts were checked.

### MCP Toolbox maintainers (one is required)

Toolbox's `CODEOWNERS` names only GitHub teams, mainly `@googleapis/senseai-eco-team`, and the membership of those teams is not public. The only file in the repository that names individuals is the issue-routing file `.github/blunderbuss.yml`, so "maintainer" below is inferred from that file and from who reviews and merges pull requests. The review and merge counts come from the 100 most recently updated merged pull requests, merged between 27 August and 4 December 2026, and the approval counts are lower bounds.

| Handle | Why this person fits | Source |
|---|---|---|
| `Yuan325` (Yuan Teoh, Google) | The strongest single choice. A default assignee for both issues and pull requests, the most active reviewer (at least 47 approvals and 19 merges in the sample), the top contributor overall (387 contributions), and the author of `templateParameters` (#663, #671, #699), the `tools.yaml` migrate command (#2679), and the change of the prebuilt configs to the flat format (#3123) | `.github/blunderbuss.yml`; GitHub contributors and pull request data |
| `duwenxin99` (Wenxin Du, Google) | A default assignee for issues and pull requests. Wrote the generic `authService` type (#2619) and its opaque-token validation (#2944), which correspond to the spec's run identity and its parameters filled from token claims. At least 15 approvals in the sample | `.github/blunderbuss.yml`; #2619; #2944 |
| `anubhav756` (Anubhav Dhawan, Google) | A default issue assignee. Built Toolbox's read-only mode through #3615, #3816 and #3872, native read-only session locking for Cloud SQL PostgreSQL, Cloud SQL MySQL and AlloyDB (#3619, #3618 and #3617 respectively), and the `--sql-commenter` trace tags (#3458, #3465). These map to the spec's `observe` mode and trace tags, and Anubhav Dhawan stated the team's security position in #3405. At least 15 approvals and 14 merges in the sample | `.github/blunderbuss.yml`; the pull requests named |
| `wangauone` (Juexin Wang, Google) | One of the most active current contributors (16 pull requests authored and 13 merged in the sample, 20 commits since 5 September 2026), working on security hardening: read-only enforcement for CockroachDB (#4551, merged) and for Oracle, Neo4j and ArcadeDB (#4547 and #4553, still open), escaping and regex checks on parameters (#4522, #4523), and refusing more than one `mcpEnabled` auth service (#4542). Suits the spec's guard and read-only layers. Not in the routing file | GitHub pull request data |
| `twishabansal` (Twisha Bansal, Google) | A default issue assignee, whose recent work is on MCP protocol extensions: serving skills over MCP (#3991, #4050, #4104) and the groups extension (#3914, #3937), and who also built prompts (#1798) and groups (#3605) as master pull requests. Suits the spec's MCP surface | `.github/blunderbuss.yml`; the pull requests named |
| `dishaprakash` | A default issue assignee, with 8 commits since 5 September 2026. Built MCP resources (#3968) and MCP Apps (#4008). The profile shows no name or company | `.github/blunderbuss.yml`; #3968; #4008 |
| `AlexTalreja` | Merged every Toolbox release from v1.11.0 to v1.19.0, merged 16 pull requests in the sample, and wrote the triage workflow (#4579, #4646, #4672) and the restriction of sources and tools by environment variables (#4409). Merge rights suggest a core maintainer, but the routing file does not list this handle and the profile shows no company | Release pull requests; #4409 |

Other frequent mergers, such as `DylanVolz`, `emagda97`, `arijitbakshi15-stack` and `camposperez-hub`, work mostly on tests and CI, and `drstrangelooker` works mostly on the Looker tools, so they suit a spec review less.

### MCP specification

| Handle | Why this person fits | Source |
|---|---|---|
| `kurtisvg` (Kurtis Van Gent, Google Cloud) | An MCP specification Core Maintainer, and the Core Maintainer on the Progressive Disclosure Working Group, whose charter names code mode as one of its strategies. Kurtis Van Gent also has 75 contributions to Toolbox, but the last of them was a commit on 12 August 2026 and the handle is not in the routing file, so this candidate fits the MCP-spec slot better than the Toolbox slot | `modelcontextprotocol/modelcontextprotocol` `MAINTAINERS.md` (last updated 1 December 2026); the working group's charter |
| `chughtapan` (Tapan Chugh, University of Washington), `SamMorrowDrums` (Sam Morrow, GitHub), `cliffhall` (Cliff Hall, Futurescale) | Leads of the MCP Progressive Disclosure Working Group, the MCP body closest to the spec's MCP surface of four fixed tools (`guide`, `search`, `describe` and `run`), because its charter covers tool search and code mode as ways to avoid long tool lists. The charter prefers GitHub Discussions on the working group's repository, `modelcontextprotocol/progressive-disclosure-wg`, which may be a better route than a direct request | `docs/community/working-groups/progressive-disclosure.mdx` in the MCP repository |
| `SamMorrowDrums`, `rreichel3` (Robert Reichel, OpenAI), `mattzcarey` (Matt Carey, Cloudflare) | The facilitators and a participant of the MCP Tool Annotations Interest Group, which covers `readOnlyHint` and `destructiveHint`, the closest MCP concepts to the spec's `observe` and `propose` modes. Matt Carey's employer links the group to Cloudflare's Code Mode work, which the design guide cites, though that link is an inference | `docs/community/interest-groups/tool-annotations.mdx` in the MCP repository |

The MCP Lead Maintainers are `dsp-ant` (David Soria Parra) and `localden` (Den Delimarsky), and the other Core Maintainers are `CaitieM20`, `clareliguori`, `nickcoai`, `pcarleton` and `poita`. Changes to the MCP specification itself go through its SEP process, so these people matter if part of the spec is ever proposed to MCP, but a working group is the more natural first contact.

### Research and adjacent standards

These sources give no GitHub handles, and none were looked up elsewhere, so these candidates are named by person and project page.

| Who | Why they fit | Source |
|---|---|---|
| Shu Liu and co-authors at UC Berkeley (Soujanya Ponnapalli, Shreya Shankar, Sepanta Zeighami, Alan Zhu, Shubham Agarwal, Ruiqi Chen, Samion Suwito, Shuo Yuan, Ion Stoica, Matei Zaharia, Alvin Cheung, Natacha Crooks, Joseph E. Gonzalez and Aditya G. Parameswaran) | Wrote "Supporting Our AI Overlords: Redesigning Data Systems to be Agent-First" (CIDR 2026), the paper the design guide cites most, for statements per task, repeated sub-plans and hints. Suits a review of the catalog and field notes. The paper acknowledges the EPIC Data Lab and the Sky Lab | `https://www.vldb.org/cidrdb/papers/2026/p32-liu.pdf` |
| Liana Patel, Siddharth Jha, Negar Arabzadeh, Carlos Guestrin, Ion Stoica and Matei Zaharia | Wrote "What Happens When the Model Eats the Stack?" (arXiv:2609.03141), whose finding that coding agents fail mainly for lack of knowledge about the data environment is the guide's main argument for the catalog. Their affiliations were not checked | `https://arxiv.org/abs/2609.03141` |
| The BEAVER authors (Peter Baile Chen, Devin Yang, Weiyue Li, Fabian Wenz, Yi Zhang, Nesime Tatbul, Michael Cafarella, Çağatay Demiralp and Michael Stonebraker; mostly MIT) | The phase 5 benchmark's private-schema set is of the BEAVER kind, so they are the natural reviewers of the published benchmark rather than of the spec | `https://arxiv.org/abs/2409.02038`; `https://beaverbench.github.io/`; `github.com/beaverbench/beaver` |
| The BIRD Team (Hugging Face organization `birdsql`) | Publishes BIRD Mini-Dev, which the benchmark uses. The dataset page names no individual maintainers, so the team's project site is the route | `https://huggingface.co/datasets/birdsql/bird_mini_dev`; `https://bird-bench.github.io/` |
| `lidavidm` (David Li), with `CurtHagenlocher` (Curt Hagenlocher, Microsoft) | David Li merged 76 of the 100 most recently updated merged pull requests of Apache Arrow ADBC, which makes David Li its clear active maintainer. ADBC is the design's planned route for Arrow rows from a source to the workspace, so David Li suits a review of the adapter contract and of how rows move | GitHub pull request data for `apache/arrow-adbc` |
| Substrait PMC members (Phillip Cloud, David Sisson, Weston Pace, Jacques Nadeau, Victor Barua, Ben Bellick, Yongchul Kwon and Niels Pardon) | A cross-engine plan standard with public governance. That it suits a review of the dialect card and the portable fragments is this note's own judgement, not something the sources say. Its roster gives no GitHub handles, and the project discusses its business in public on its mailing list, Slack and GitHub | `substrait-io/substrait` `site/data/smc.yaml` and `committers.yaml`; `https://substrait.io/governance/` |

### What to weigh when choosing

- **Independence.** Most Toolbox candidates and `kurtisvg` work at Google, so pairing a Toolbox maintainer with `kurtisvg` would put two Google reviewers on the draft. Several other candidates share an employer with Adam: Niels Pardon of the Substrait PMC is at IBM, and so are two Substrait committers, Andrew Coleman and Mark Lewis. Two more Substrait committers, Micah Kornfeld and Ingo Müller, are at Google. For the second reviewer, someone outside both companies, such as a working-group lead, a paper author or `lidavidm`, keeps the two reviews independent.
- **Route.** For a Toolbox maintainer, the Toolbox issue drafted in [toolbox-kind-script.md](toolbox-kind-script.md) may be the better first contact than a direct request, because it is the process their `CONTRIBUTING.md` asks for. For the MCP working group, the charter asks for GitHub Discussions on the group's repository.
- **A suggested pair.** `Yuan325` for the Toolbox slot, because of the activity and the configuration-format work, and one of the Progressive Disclosure Working Group leads other than `kurtisvg` for the second, because code mode is in that group's charter.

### Gaps

- The membership of the code-owner teams is not public, so the Toolbox list beyond the routing file was inferred from activity. The activity counts come from the 100 most recently updated merged pull requests, not the last 100 merged.
- The paper authors and the Substrait roster have no handles in their primary sources, and the affiliations of the Patel et al. authors were not checked.
- The working group repository was cited from the charter's own link and was not opened to confirm that it is active.
- The BEAVER and BIRD pages and the Tool Annotations charter publish email addresses or a chat username. They were deliberately left out of this note.
- Some pages were read from a fetch tool's cache dated between April and December 2026, although the Substrait roster was reread from its data files on 5 December 2026 and matched.
