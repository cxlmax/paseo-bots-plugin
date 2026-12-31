# Goal — Complete Paseo Bots and synchronize Knowledge Compiler with the remote server

Use this document as the execution brief for a single development goal in `D:\workspaces\Bot`. Implement, integrate, run and verify the system. Continue through all locally achievable deliverables, including the multi-host rehearsal and the final handoff.

The development checkout is `D:\workspaces\Bot-kc` on `feature/knowledge-compiler-orchestration`. Resume from the acceptance record in section 4 of `docs/knowledge-compiler-plan.md`. Keep the checkout containing the user's daily edits separate.

## 1. Start here

1. Read `AGENTS.md`, `DESIGN.md`, `README.md`, `docs/agent-guide.md`, `docs/common-mistakes.md` and `docs/knowledge-compiler-plan.md` in full. Inspect the current source, installed host capabilities, Git state and existing work before editing.
2. Use `docs/knowledge-compiler-plan.md` as the implementation checklist. Its nine phases cover memory, routing, continuity, synchronization and migration across Paseo hosts. This brief defines the full product scope and the boundary between local work and later production operations.
3. Reconcile the checklist with the checkout. Add missing tasks from this brief. Split staging exercises from production actions wherever a checkbox combines both. Mark a task complete only when verified. Record the evidence, limitations and next action at each milestone so a new session can resume.
4. Work in dependency order. Test each increment, repair recoverable failures and continue through the next phase. If a dependency is blocked, advance independent work. Keep the coordinator responsible for integration, code review, testing and the final report. Independent modules may be developed in parallel by local development Agents with distinct file ownership.

## 2. Scope and deployment boundary

**Local delivery.** Build the complete plugin, install a real local Knowledge Compiler, run real local memory operations, and deliver a working isolated Paseo Web instance. Rehearse the server and worker paths with independent local processes, separate state directories and real protocol calls.

**Until a server is configured**, provide a usable local-only mode. The main Bot reads the local vault. Authorized child Agents use the coordinator plugin's scoped reader. This mode must work with the simulated server stopped and without a main Bot model turn for each lookup.

**Authorized remote deployment.** Use the Linux server selected by the owner on December 31, 2026. Connect the isolated coordinator and verify direct child reads over public HTTPS. Test scoped fallback, automatic catch-up and continued use of the same worker. Verify certificate renewal and service restart. Keep the server address and credentials in private deployment settings.

**Fleet migration.** The owner requested all MemoraX memory across connected Paseo machines. Follow phase 9 and the coordinator's private execution plan. Reconcile all machines and account scopes before the daily switch. Keep the existing clients available through owner acceptance of the migration and rollback results. Disabling global hooks and uninstalling MemoraX remain separate owner decisions.

## 3. Product outcome

From a phone, desktop or Web chat, the user can give one natural-language objective to a main Bot. It identifies the relevant project and existing work, recalls applicable knowledge, selects qualified members, plans dependencies, assigns work across available machines, handles questions and failures, verifies outcomes and returns a consolidated result. It records reusable decisions and lessons with their sources.

Preserve the host's existing chat, tool, approval, scheduling and delegation workflows. Build on the current plugin and keep new modules easy to merge with upstream updates.

## 4. Install Knowledge Compiler on this machine

Inspect the upstream repository, dependencies, current supported interfaces and installation instructions. Select a compatible stable revision and record it. Use the local Conda procedure for Python work. Suggested locations are `D:\workspaces\KnowledgeCompiler` for source and `D:\data\KnowledgeCompiler` for the vault. Inspect existing directories before use and record the actual locations.

Upstream source — [Knowledge Compiler](https://github.com/GoogleCloudPlatform/knowledge-compiler)

`https://github.com/GoogleCloudPlatform/knowledge-compiler`

- Install an isolated runtime and initialize a real persistent vault. Separate program files, environment, user data and plugin code.
- Connect the local MCP reader and CLI. Discover tool capabilities, validate schemas and implement missing operations through a maintainable adapter. Verify actual write, search, read, edit, archive, restore, delete, indexing, knowledge links, graph and Chinese retrieval behavior.
- Provide start, stop, restart and health checks. Support automatic recovery on reboot or on-demand startup by the plugin. Verify persistence after a restart.
- When compilation requires a model, use available authorized provider configuration with a selectable model. Keep credentials in the appropriate protected settings.
- Document installation, operation, upgrades, migration, troubleshooting and the deployed server.

## 5. Use one long-term memory system

Knowledge Compiler is the target authority for personal preferences, project knowledge, reusable experience, Bot-private memory, Team memory and general references. Preserve stable IDs, ownership, scope, source, timestamps, revision, priority, expiry, state and history. Map paths, clones, branches and worktrees to explicit project identities.

- Load relevant standing rules and short project or role summaries at session open. Recall additional evidence on demand using L0 labels, L1 summaries and L2 details. Bound prompt size and cite the original source.
- Support explicit memory requests, verified lessons from completed work, conflict review, deduplication, correction, archive, restore and deliberate forgetting. Apply the same policy to chat tools and settings.
- Separate facts, preferences, temporary work and uncertain model inferences. Review conflicting claims and changes that expand sharing. Exclude credentials, private keys, tokens, cookies and unrelated transcripts from capture.
- Enforce project, user, Bot and Team permissions on every route, including background work, citations, exports and resumed sessions. Keep private coordinator memory out of shared discussions.

## 6. Synchronize memory and route child queries

Use one local writer. Persist each accepted change and its outbound event together. The server receives replication under a dedicated identity and provides scoped read-only MCP queries to child Agents. Workers submit memory candidates to the coordinator for validation.

- Implement initial transfer, incremental updates, archive and restore, deletion markers, permissions, ordered revisions, index refresh, persistent acknowledgements, deduplication, retries, interrupted-transfer recovery and reconciliation.
- Show sync state, pending revisions, last success, errors and active read route. Report local commit and server publication separately. A task depending on a recent change must wait for its required revision.
- In synchronized mode, all child Agents query the server first. Healthy reads require zero coordinator lookup RPCs. During a confirmed outage, the coordinator plugin answers authorized queries programmatically. Restore direct reads after recovery and catch-up. Preserve the task thread and Agent ID.
- Distinguish empty results, denied requests, invalid credentials, rate limits, proxy errors and sync lag from an outage. Apply the same grants on both paths. While the coordinator is offline, existing workers can use published memory within valid grants.
- Honor inherited proxies and exclusions for network clients and child processes. Use verified direct local Paseo daemon connections. Exercise proxy routing and exclusions in tests.

## 7. Roles, Teams and distributed work

Provide persistent Bot roles and editable templates for a main assistant, product manager, architect, frontend and backend developers, database engineer, UI designer, tester, code reviewer, operations engineer, knowledge curator and documentation assistant.

Support avatar, name, instructions, capability tags, host preference, provider and model, workspace and project, enabled Skills, MCP servers, memory grants, permissions and concurrency policy. Offer explicit assignment, automatic role matching and coordinated Team work. Respect explicit choices and verify actual capability and host availability before selection.

Reuse Paseo Host Route, plugin RPCs, `bot_delegate`, `bot_dispatch`, `team_dispatch` and `team_message`. Preserve one-shot semantics. Extend discovery, Team membership, progress, approvals, handoff, follow-up delivery and result correlation across hosts. Support foreground and background sessions. Handle reconnects, late acknowledgements, duplicate messages and retries.

Use provider capability detection. Exercise Codex, Claude Code, DSH and other providers where available. Include a non-default provider and an unknown provider ID in controlled tests. Document the actual host versions, real providers, simulated cases and any unavailable capabilities.

## 8. Preserve continuity

Keep persistent roles, provider sessions, individual task executions, long-running task threads and durable memory distinct. Persist the relationship between project, thread, assignment, host, Bot, workspace, worktree, branch, Agent ID, provider session and access grant.

- Follow explicit continuations and unambiguous replies back to the authorized session. Reuse existing members for new requirements on the same feature. Create sessions for newly added roles.
- Start separate threads for independent work, another project, an incompatible checkout or an explicit fresh start. Use similarity to suggest candidates. Ask the user to select when several plausible histories would lead to different work.
- Queue follow-ups for busy sessions. Keep disconnected work pending until reconciliation or explicit reassignment. Preserve approval boundaries.
- After each milestone, save the objective, decisions, changes, files, branch, commits, checks, unresolved questions and next action. Verify actual code and permissions before resuming.
- Recover task bindings after a restart. For missing, archived, incompatible or overlong sessions, start a replacement using a sanitized checkpoint and current evidence. Identify the transition to the user.

## 9. Scheduling, Skills and knowledge curation

Implement task decomposition, dependencies, concurrency limits, parallel execution, pause, resume, cancellation, retry, reassignment, member questions, handoffs, result verification, history and scheduled-task integration. Use isolated Git worktrees for concurrent edits to a repository. Reconcile changes and surface unresolved conflicts before declaring completion.

Support shared, project and Bot-private Skills, import and export, enablement, version management, role binding and capability discovery. Provide an optional knowledge curator that consolidates verified lessons, sources and project decisions, identifies duplicates and contradictions, flags outdated knowledge and prepares periodic review summaries.

## 10. UI and product integration

Use `DESIGN.md`, existing Paseo controls, `client/ui.tsx` and localized strings. Cover Bot and role settings, Teams, scheduling, work hosts, task status and details, history and recovery, Knowledge Compiler connections, memory, synchronization, MCP and Skills. Reuse Pulse Sidebar capabilities through explicit integration boundaries where available.

Walk through real interactions in English and Simplified Chinese, light and dark themes, different font sizes and narrow layouts. Cover loading, empty, error, retry and approval states. Follow the repository's design review and screenshot requirements. Keep evidence free of private chats, credentials and identifying host details.

## 11. Rehearse migration and consolidate the fleet

Inventory supported export mechanisms for MemoraX Personal, Procedure, Coding, Repo and Work Memory, plus Bot and Team memory. Implement preview, stable source mapping, deduplication, provenance and version preservation, resumable import, reconciliation and rollback.

Use fixtures and disposable vaults for the rehearsal. Run it twice, interrupt and resume once, then verify counts, permissions, Chinese text, history and missing-source reporting. Demonstrate independent capture, retrieval, edits and automatic recall in an isolated session with MemoraX excluded. Document export gaps and leave production cutover pending owner acceptance.

For actual consolidation, maintain a private source ledger per host, identity and scope. Collect a first snapshot and all subsequent changes, verify cloud totals independently and account for historical sources and attachments. Use the same scoped access rules on the coordinator and receiver. A complete migration requires zero unexplained omissions and a successful clean restore.

## 12. Git and delivery workflow

- Check `git status`, remotes and branch state. Preserve pre-existing edits and untracked files. Create or safely resume `feature/knowledge-compiler-orchestration` from the personal fork. Keep the brief and checklist available in the development checkout.
- Commit verified increments and push the development branch to `origin`, the personal fork `cxlmax/paseo-bots-plugin`. Keep `upstream` pointing to `zwmmm/paseo-bots-plugin` for fetching updates. Verify the remote branch and commit at handoff.
- Keep private configuration, secrets, actual vault content, personal memories and runtime data outside commits. Follow project conventions for English repository documentation and bilingual UI. Update `docs/agent-guide.md` with code changes and `docs/common-mistakes.md` for bug fixes.

## 13. Verification and completion

Local and remote acceptance evidence and test limitations are recorded in section 4 of `docs/knowledge-compiler-plan.md`. The isolated Web instances run the feature checkout. The deferred actions listed in section 2 remain owner-controlled.

Use a fresh temporary `PASEO_HOME`, an available loopback port, relay disabled, the current development checkout and a separate browser session. Confirm the browser and CLI point to the same isolated instance and the plugin is running. For distributed tests, add a second isolated host with a one-way registered route and a separate local memory server.

Collect repeatable evidence for each acceptance group.

- [x] Type checking, existing automated tests, targeted regressions, plugin build, loading and isolated smoke tests pass.
- [x] Real local Knowledge Compiler operations persist across restart. Chinese search, source citations, automatic extraction, correction, permission isolation and recall work.
- [x] A natural-language objective selects roles, executes parallel and dependent work, verifies results and produces one consolidated reply. Exercise cancellation, handoff, retries, scheduling and worktree isolation.
- [x] Two follow-ups reuse the intended member session. A new task gets its own session. A restart, a lost session and a provider change exercise safe recovery.
- [x] Local-only mode works without a server. Multi-host tests demonstrate direct server reads, concurrent queries, denied access, delayed sync, interrupted transfer, deduplication, coordinator downtime, server fallback and automatic return to normal.
- [x] The authorized remote receiver serves the isolated coordinator and worker over public HTTPS. Certificate replacement, access revocation, restart, outage fallback and automatic recovery pass with demonstration data.
- [x] Migration rehearsal and rollback pass using test data. The feature works independently of MemoraX in the isolated environment.
- [x] UI walkthroughs and screenshots cover the affected flows. Record actual provider and platform coverage separately from simulations.
- [x] The plan, Agent guide, installation and maintenance instructions, remote deployment templates and scripts are current. Verified commits are on the personal fork's development branch.
- [x] Keep the isolated Web instance and demo data available for review. Recheck the URL and plugin status immediately before delivery.

Deliver a final report in Chinese with the working URL and starting flow, installed paths and versions, startup and recovery commands, branch and commit, test evidence and remaining limitations. Provide clickable links and their raw addresses. Distinguish the deployed server, isolated Paseo instances and deferred production actions. Report any unverified in-scope deliverable explicitly.
