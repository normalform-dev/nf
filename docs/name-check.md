# Name check: `normalform` and `nf`

This page is the name check that the phase 5 gate in [ROADMAP.md](ROADMAP.md#phase-5-standard) asks to be recorded. Every check on it was run on 5 December 2026, from public registries, APIs and web searches, without contacting anyone.

## Short answer

The project name **Normal Form** is usable with caveats, but the npm scope `@normalform` is not available, and the command name **`nf`** is crowded enough that Adam should decide whether to keep it.

- **No registered trademark blocks Normal Form in the United States.** The USPTO has no live mark for NORMAL FORM or NORMALFORM. Trademarks in the EU, the UK and other countries were not checked reliably, so the name is not cleared there.
- **The npm scope `@normalform` belongs to an unrelated npm user**, so the package that this repository already names `@normalform/adapter-kit` must be renamed before anything is published, unless that user hands the scope over. The unscoped npm name `normalform` is free, and so are several replacement scopes.
- **The name is not free on every registry.** PyPI will refuse `normalform` because an existing project, `normal-form`, counts as the same name there. On crates.io, `normalform` is free but `normal-form` is taken.
- **Another group uses the name in AI developer tools.** A GitHub organization named `normalform-ai`, active since May 2026 with AI-agent tooling, was found while the research was being checked, and `normalform.ai` was registered in October 2026, plausibly by the same group. That is the closest overlap found, and it bears more on the project's identity than on any registry.
- **The command `nf` would clash on some machines.** The npm package `foreman`, with about 70,000 downloads a week, installs a command named `nf`, and so do the npm package `nf` and two new npm packages. A building-automation company, Normal Software, calls its product NF and ships an MCP server, and 18 live US trademarks in classes 9 and 42, which cover software among other goods and services, contain NF. Homebrew's core formulas and the conda channels have no `nf`.
- **The obvious domains are taken.** `normalform.dev`, `.com`, `.ai`, `.org` and `.net` are all registered by owners who could not be identified. `normalform.io` appears to be free.

## Package registries

| Registry | What was checked | Result | Date | Source |
|---|---|---|---|---|
| npm | Owner of the scope `@normalform` | Owned by the npm user `normalform`, who is unrelated to this project. That user published one unscoped package, `dsh-agentsmd-manager` 0.1.1, created on 19 November 2026 with its repository at `github.com/normalform3/dsh-agentsmd-manager`, which had 145 downloads in the week ending 4 December 2026. npm gives each user the scope that matches the username, so this project cannot publish under `@normalform/*` unless that user transfers the scope | 2026-12-05 | `https://registry.npmjs.org/-/org/normalform/package` returned `{"dsh-agentsmd-manager":"write"}`, where unowned scopes return 404 `Scope not found`; the registry search `maintainer:normalform`; `npm view dsh-agentsmd-manager`; the npm downloads API |
| npm | Names that this repository already uses | `packages/adapter-kit/package.json` is named `@normalform/adapter-kit`, and `examples/connectors/sqlite` depends on it. The package was built in phase 1 (see [V1-LOG.md](V1-LOG.md), PR #8), and phase 1 of [ROADMAP.md](ROADMAP.md#custom-connectors) plans to publish it for connector authors. Nothing has been published, so `npm view @normalform/adapter-kit` returns E404. The root package is named `normalform`, is marked `private: true`, and installs the command `nf` | 2026-12-05 | Local `package.json` files; `npm view @normalform/adapter-kit` |
| npm | Unscoped `normalform`, `normal-form`, `normal_form`, `normal.form`, `normalform-cli`, `normalform-dev` | None exists. The nearest names are `ts-turnbased-normalform`, a game-theory package from 2017, and `@tdajs/normal-form`, a Smith normal form library. Neither is a punctuation variant of `normalform`, so npm's rule against near-identical names should not block it, although only publishing would prove that | 2026-12-05 | `npm view` returned E404 for each name; `npm search normalform` and `npm search normal-form` |
| npm | Replacement scopes | `@normal-form`, `@normalform-dev`, `@normalformdev`, `@nform` and `@nfdb` belong to no user or organization. `@nf` is taken and holds `@nf/core`, `@nf/lazy`, `@nf/create-project`, `@nf/create-screen` and `@nf/create-element` | 2026-12-05 | `https://registry.npmjs.org/-/org/<scope>/package` returned 404 `Scope not found` for the five free scopes and 200 for `nf` |
| npm | Unscoped `nf` | Taken by tjfontaine's "Node CLI Filter", version 0.0.3, last changed on 21 June 2022, which installs a command named `nf` and had 53 downloads in the week ending 4 December 2026 | 2026-12-05 | `npm view nf`; the npm downloads API |
| PyPI | `normalform`, `normal-form`, `normal_form`, `normal.form` | `normalform` does not exist, but it cannot be registered. PyPI's Warehouse strips `.`, `_` and `-` before it compares names and refuses a match with `ProjectNameUnavailableSimilarError`, and the existing project `normal-form` (version 0.1.7, a library for conjunctive normal form and SAT, last uploaded on 25 September 2022) matches. `normal_form` and `normal.form` already resolve to `normal-form` | 2026-12-05 | `https://pypi.org/pypi/normalform/json` returned 404; `https://pypi.org/pypi/normal-form/json`; Warehouse's `ultranormalize_name` migration (`d18d443f89f0`) and `warehouse/packaging/services.py` lines 606 to 611 |
| PyPI | `nf` | Taken by a command-line notification tool by NIC-MichalLabedzki, version 1.4.0, last uploaded on 21 March 2020, which installs a console script named `nf`. It had 12 downloads in the past week | 2026-12-05 | `https://pypi.org/pypi/nf/json`; its `setup.cfg` on GitHub; pypistats |
| crates.io | `normalform`, `normal-form`, `nf` | `normalform` does not exist. `normal-form` is taken by a library for canonical forms of graph structures (version 0.1.1, updated on 13 June 2023, 2,812 downloads), and crates.io treats `normal_form` as the same crate. `nf` is taken by a netfilter port (version 0.1.0, 4 August 2025). Neither taken crate installs a binary | 2026-12-05 | `https://crates.io/api/v1/crates/<name>` and each crate's `/versions` |
| Homebrew core | Formulas and casks named `nf`, `normalform`, `normal-form`, and any formula that installs `nf`, `NF` or `normalform` | None. As a control, the same lookup maps `byobu-tmux` to `byobu`, and Homebrew's full list of executables has no `nf` | 2026-12-05 | `https://formulae.brew.sh/api/formula/<name>.json` and `/api/cask/<name>.json` returned 404; `brew info`; `brew which-formula` |
| conda | `nf` and `normalform` in bioconda and conda-forge | Not packages in either channel | 2026-12-05 | `https://api.anaconda.org/package/<channel>/<name>` returned 404 |

## Code hosts

| Host | What was checked | Result | Date | Source |
|---|---|---|---|---|
| GitHub | `normalform-dev` | This project's own organization, created on 5 December 2026, with no public repositories. It is not a conflict | 2026-12-05 | `gh api users/normalform-dev`; the repository's `origin` remote |
| GitHub | `normalform` | An unrelated personal account created in 2013, with four public repositories (CAN bus and GPS capture, dotfiles, a FreeCAD fork and a profile). The npm user `normalform` links to a different GitHub account, `normalform3` | 2026-12-05 | `gh api users/normalform`, `users/normalform/repos` and `users/normalform3` |
| GitHub | `normal-form` and `Normal-Form` | The same organization, because GitHub logins ignore case. It is named "Normal Form", was created on 8 June 2024, links to `normalform.substack.com`, and has two small repositories (a gRPC and REST load test, and one named MemDB) with no activity since June 2024. The name sits close to the database space | 2026-12-05 | `gh api orgs/Normal-Form` and its repositories |
| GitHub | `normalform-ai` | An organization created on 25 May 2026 with five repositories of AI-agent tooling, among them `clauz3` (7 stars), `sigil` and `orca`, which describes itself as a way to run a fleet of bots with your own subscription such as Claude Code. It added a repository on 21 October 2026, two days before `normalform.ai` was registered, so the domain is plausibly theirs. One verifier found this organization while checking the research, and nobody else rechecked it | 2026-12-05 | GitHub API, as reported in the verification of the GitHub findings |
| GitHub | `nf`, `normalformdev` | The login `nf` belongs to a user created in 2009 with 72 public repositories. `normalformdev` is free | 2026-12-05 | `gh api users/nf` and `users/normalformdev` (404) |
| GitHub | Repositories named `normalform` | 78 repositories match, and the top 15 were inspected. Most are student projects and mathematics tools, such as `Peter-Collins/NormalForm`, `brainandforce/NormalForms.jl` and `giorgostheo/DB-Normalization`. The one in an adjacent space is `louisquissetlabs/normalform`, an MIT-licensed wrapper for LLM cost control over the OpenAI SDK, created on 16 December 2025 with no stars, whose Python package is imported as `normalform` | 2026-12-05 | `gh search repos normalform`; `gh api search/repositories` with `normalform in:name` |
| GitLab | `normalform`, `normal-form`, `normalform-dev` | The username `normalform` is an active personal account. The other two names return no user and no public group. The lookup was made without signing in, so it cannot see a private group | 2026-12-05 | `https://gitlab.com/api/v4/users?username=<name>` and `/api/v4/groups/<name>` |

## The command name `nf`

| Where | What was checked | Result | Date | Source |
|---|---|---|---|---|
| npm, `foreman` | Packages that install a command named `nf` | `foreman` (strongloop/node-foreman, version 3.0.1) installs its command as `nf` and had 70,414 downloads in the week ending 4 December 2026. On a machine where someone ran `npm i -g foreman`, a global install of Normal Form would clash with it. This is the most widely used `nf` command found | 2026-12-05 | `npm view foreman`; the npm downloads API; `gh api repos/strongloop/node-foreman` (1,270 stars, last push 19 August 2024) |
| npm, new packages | The same | `@ninefish/cli` (version 0.16.0, created on 19 November 2026, a sign-in tool for passkeys, OIDC and SAML) had 1,854 downloads in the week ending 4 December 2026. `@p.otero/nf-stack` (version 0.2.0, created on 29 November 2026), which calls itself "the nf CLI" for agent task state, had 440. Both install `nf` | 2026-12-05 | `npm view`; the npm downloads API |
| npm, `nf` and PyPI, `nf` | The same | Both install a command named `nf`, as the registry table above says | 2026-12-05 | As above |
| Debian and Ubuntu | Files named `bin/nf` | In Debian stable and Ubuntu noble, the `byobu` package installs `/usr/bin/NF`. Linux file systems tell `NF` from `nf`, so this is no clash there. It would matter only on macOS, whose default volumes ignore case, and Homebrew's `byobu` 7.24 does not install `NF`, so in practice it is not a clash | 2026-12-05 | packages.debian.org and packages.ubuntu.com contents search; byobu's `usr/bin/Makefile.am` at tag 7.24; Homebrew's `byobu` formula |
| Nextflow and Nerd Fonts tools | Whether tools with "nf" in their names install `nf` | None does. Nextflow installs `nextflow`, nf-core/tools installs `nf-core`, nf-test installs `nf-test`, and the Nerd Fonts installers checked use longer names (`getnf`, `nerd-fonts-installer`, `nerdfonts-installer`, `nfdl`, `nf-cli`). `nefoin` is a one-time install script that installs no command | 2026-12-05 | Nextflow's install docs; nf-core/tools `pyproject.toml`; `get.nf-test.com`; `npm view nerd-fonts-installer`; the projects' READMEs |
| This Mac | `which -a nf` | No `nf` is installed | 2026-12-05 | Local shell |

## Trademarks and products

| Where | What was checked | Result | Date | Source |
|---|---|---|---|---|
| USPTO | NORMAL FORM and NORMALFORM | No live mark. A wildcard query for `normalform` returned nothing. The query `normal AND form` returned two abandoned applications for FIFTH NORMAL FORM by Michael W. Crooke (serials 78709429 in class 41 and 78709399 in class 16, both abandoned with no statement of use), and one unrelated record that matched on stray words | 2026-12-05 | The JSON endpoint behind tmsearch.uspto.gov, queried on word-mark text |
| USPTO | NF in classes 9 and 42 | 18 live marks contain NF, not all of them for software. Among them are Zulu Actual LLC's NF (99819489, downloadable AI software for cybersecurity, published for opposition) and NetFire, LLC's NF (98275399, registered in classes 9, 35, 37, 38, 41 and 42) | 2026-12-05 | The same endpoint, with `wordmark:"NF"`, live marks only, classes 9 or 42 |
| USPTO | NORMAL in classes 9 and 42 | Normal Computing Corporation has several pending or contested applications for NORMAL and NORMAL COMPUTING (for example 99565357, 99565336, 99925116 and 99925113), covering thermodynamic processors, related research and AI software | 2026-12-05 | The same endpoint, with `wordmark:normal`, live marks only, classes 9 or 42 |
| Products | Software named NF | Normal Software, Inc. (`normal.dev`, Leetsdale, Pennsylvania) sells a building-automation product called Normal Framework, which it shortens to NF. It publishes `nf-sdk` under `github.com/normalframework` and ships an MCP server for AI agents. It is the closest software neighbour found, and it bears on the command `nf` more than on the name Normal Form | 2026-12-05 | `normal.dev`; `docs.normal.dev`; `github.com/normalframework`; the company's LinkedIn page |
| Web search | Companies, products or newsletters named Normal Form or NormalForm | None in databases, data modelling, AI or developer tools. The phrase otherwise names the database-normalization concept and mathematics packages, and the similar names found were Normal Software, Normal Computing, Normify and FormForm. Web search did not surface the `normalform-ai` organization above, which shows the limit of this check | 2026-12-05 | Web searches for "NormalForm" software company; "Normal Form" startup AI SQL database tool; "Normal Form" company LinkedIn software data; "Normal Form" newsletter or podcast or blog data engineering AI; NormalForm startup; Normal Form company software; normalform.ai; NormalForm data modeling tool; "Normal Form" studio; normalform.dev; and "Normal Form Inc" |

## Domains

| Domain | Result | Date | Source |
|---|---|---|---|
| `normalform.dev` | Registered on 27 July 2023 through Squarespace Domains, expiring on 27 July 2027, with Google Cloud DNS. It redirects to `www.normalform.dev`, a Google Sites page titled "Normal Form" with nothing else on it. The owner is not shown | 2026-12-05 | RDAP through rdap.org and Google's registry; `dig`; the page itself |
| `normalform.com` | Registered on 18 January 2001 through Bluehost, expiring on 18 January 2029. It serves Bluehost's placeholder page | 2026-12-05 | Verisign RDAP; the page itself |
| `normalform.ai` | Registered on 23 October 2026 through Amazon Registrar, with AWS name servers and no web address | 2026-12-05 | WHOIS at whois.nic.ai; `dig` |
| `normalform.org` | Registered on 14 February 2022 through NameSilo | 2026-12-05 | RDAP |
| `normalform.net` | Registered on 21 April 2012 and parked at Loopia | 2026-12-05 | RDAP; the page itself |
| `normalform.io` | Appears to be free: the `.io` registry's WHOIS answered "Domain not found". There is no RDAP service for `.io`, so this rests on WHOIS alone | 2026-12-05 | `whois -h whois.nic.io normalform.io` |
| `normal-form.com` | RDAP returned no record | 2026-12-05 | rdap.org |
| `nf.dev` | No registration record: Google's registry answered "nf.dev not found" and DNS has no delegation. Whether it can be bought was not checked, because two-letter names are often reserved or sold at a premium | 2026-12-05 | Google registry RDAP; `dig nf.dev SOA` |

## What was not checked

- **Trademarks outside the United States.** A search of TMview, which gathers EUIPO and many national offices, was attempted, but its result could not be reproduced because TMview and the UK office blocked automated access, so it is not used here. EUIPO's own search returned zero results even for the word "normal" and cannot be trusted. EU, UK and other national marks, and the WIPO Global Brand Database, are therefore unchecked.
- **The USPTO search covered word-mark text only.** It did not cover design marks, phonetic variants, or state and common-law use, and it used the endpoint behind the search page rather than the page itself.
- **Company registries**, such as Companies House and US state registries, were not searched.
- **Who owns the taken domains.** RDAP and WHOIS show only registrars and dates, so nothing shows whether any of them could be bought or belongs to someone related to this project.
- **npm, beyond the public registry.** npmjs.com's web pages returned HTTP 403 to automated requests, so the scope owner's page was not viewed. Without a signed-in `npm whoami`, a 404 cannot tell a missing package from a private one. Whether unscoped `normalform` can really be published would only be known by publishing, and npm's typosquatting checks may compare against names the public search does not show. Nobody asked the npm user `normalform` about the scope, because this check contacts no one.
- **Other places an `nf` command can come from.** Homebrew's third-party taps, Fedora, Arch, Alpine, nixpkgs, Go modules and binaries installed with `cargo install` were not searched, and npm cannot be searched by the commands a package installs, so less-used npm packages may also install `nf`. Where Debian's `/usr/bin/NF` comes from was not traced.
- **This repository's own plans.** `ROADMAP.md`, `V1-LOG.md` and `docs/design/guide.md` were searched for naming and publishing plans but not read in full. Apart from `@normalform/adapter-kit`, no other planned published name turned up.
- **GitHub, beyond the top results.** Only 15 of the 78 repositories named `normalform` were inspected, and the `normalform-ai` organization was seen by one verifier only.

## What this is not, and what Adam should decide

This page is a factual record of what public sources showed on one day. It is not legal advice or a trademark clearance opinion, and anything it does not list was not checked. A trademark lawyer would be needed before the name is relied on commercially.

Adam should decide these things:

1. **Whether to keep the name Normal Form**, given that `normalform-ai` works in AI developer tools under the same name and that no non-US trademark search was done.
2. **Which npm scope to publish under.** The choices are to ask the npm user `normalform` for the scope, or to rename `@normalform/adapter-kit` to a free scope such as `@normalform-dev` or `@normal-form`. Creating an npm organization is an account action that Adam would take himself.
3. **Whether to keep `nf` as the only command name.** The project could keep `nf`, accept the clash with `foreman` on some machines, and also install a longer command such as `normalform`, or it could choose another name.
4. **Whether to register a domain**, such as `normalform.io`, which appears to be free, given that `normalform.dev` and `.com` are taken.
5. **Whether a PyPI package will ever be needed.** If a Python binding is published, it needs a name other than `normalform`.
