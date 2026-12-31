# Paseo Bots implementation plan for Knowledge Compiler

**Decision** — Use Knowledge Compiler as the sole long-term memory system for this installation. Retire MemoraX and the legacy Bot memory store after a verified migration.

**Deployment** — The main Bot reads and writes a local Knowledge Compiler vault. In local-only mode the coordinator plugin answers scoped requests without invoking a model. Once configured, the sync publisher sends committed changes to a server that answers child Agent queries directly. All children, including those on the coordinator machine, use the server first and query the coordinator during outages. Continuous work stays attached to its project discussion across turns.

**Write policy for the first release** — One logical memory system has two synchronized copies. The coordinator commits edits and workers can submit proposed changes there. The server accepts replication from the coordinator and exposes read-only MCP access to workers. This gives workers independent reads while keeping conflicts and approvals in one place.

**Planning baseline** — Paseo Bots 0.12.0 at `bd33f7a`, December 31, 2026. Implementation and acceptance use `feature/knowledge-compiler-orchestration` in `D:\workspaces\Bot-kc`. Section 4 records the local and public HTTPS checks. See `docs/knowledge-compiler-operations.md` for the installed receiver, certificate renewal, migration and recovery.

**First deliverable** — Save a demo rule locally, observe its sync acknowledgement and have a background member retrieve it directly from the server. Verify zero coordinator lookups. Stop the query service, confirm the same member can read through the coordinator, then restore service and verify automatic return to direct reads. Repeat across hosts and check that the member session ID stays the same.

## 1. What success looks like

1. A user saves a project rule in a Bot chat. A fresh authorized chat recalls it automatically and can show the source.
2. A coordinator selects existing Bots by role and capability. A remote worker can look up project evidence while the coordinator is offline, within its valid access grant.
3. A correction, archive, restore or deletion propagates to the server. Search, citations and full reads agree on the published revision.
4. A user continues a feature the next day. The coordinator resumes the correct work thread, refreshes changed requirements and keeps a similar task in another branch separate.
5. After an outage, the server catches up automatically. Pending edits arrive once, deleted notes stay absent and continuing Agents switch back without opening a new chat.

Local delivery includes scheduling, shared Skill management and an optional curator role. The production migration requires owner acceptance.

## 2. Ownership and access

| Component | Responsibility |
| --- | --- |
| Paseo | Provider sessions, chat history, approvals, task execution and notifications |
| Bots plugin | Resolve the caller, bind projects, select authorized notes, assemble context, extract candidates and manage memory in chat and settings |
| Coordinator machine | Run the local reader, sole writer and sync publisher. Serve authorized fallback queries through the plugin during outages |
| Worker machine | Query the server through its own plugin, enforce the task binding and route outage reads through the existing task channel |
| Memory server | Apply committed changes, update the search index and serve scoped reads through authenticated Streamable HTTP MCP |
| Plugin state | Store project bindings, task-to-session mappings, checkpoints and delivery receipts. Rebuild disposable caches from the vault |

Keep role definitions, installed Skills, schedules and task progress in their existing plugin stores. Sync durable memory and its access metadata. Turn history and task checkpoints stay with the provider and plugin respectively.

### Memory scopes

Use stable IDs for the owner, project, Bot, Team and note. Map checkout paths, worktrees and repository aliases to a project ID explicitly. A renamed folder or a new clone can reuse that ID. When a binding is missing or ambiguous, omit project context and offer a binding choice in settings.

| Scope | Typical content | Access rule |
| --- | --- | --- |
| Personal | Preferences and standing procedures | Only assistants explicitly authorized by the owner |
| Project | Architecture, requirements, decisions and runbooks | Active project binding and a matching grant |
| Experience | Verified solutions reusable across projects | Named readers and contributors |
| Bot | Private role-specific lessons | Owning Bot and its authorized sessions |
| Team | Coordinator history and shared decisions | Keep existing Team memory private to the coordinator. Publish selected decisions to an explicitly shared area |
| General knowledge | Curated documents and references | Granted readers, with separate contributor rights |

Treat these as access scopes. Keep the existing content categories such as facts, rules and experience independent of scope. Default a new shared binding to read-only.

Resolve permissions from authenticated host identity, session ownership, active membership and task binding. The server and coordinator apply the same intersection of caller access, destination grants and task scope. The destination independently validates the sender, target and workspace. Enforce the grant on each read, including citations, and recheck it on resume and before writes.

Bind a short-lived read grant to the worker, Bot, project and assignment. Keep credentials in host-managed settings. Validate grants on the server without calling the main Bot for each request. Apply revocations ahead of content updates, invalidate affected caches and reject expired or unverifiable grants. Define and test the maximum revocation delay during a partition using the grant lifetime. A rejected grant must never trigger a second access path.

Use isolated vault roots or a trusted filtering layer for search snippets, graph neighbors, full reads, exports and edits. Run workers with filesystem permissions that enforce these boundaries. A prompt cannot isolate a vault from a process that can read its files. Previously sent excerpts can survive in chat history. Revocation blocks future access and disqualifies sessions carrying the revoked context from reuse.

## 3. Integration design

### Routing and compatibility

| Entry point | Destination and lifetime | Result |
| --- | --- | --- |
| `team_dispatch` | The coordinator resolves a host-qualified roster. The first assignment creates a background child keyed by discussion, host and Bot. Later batches reuse that child while valid. Another discussion has its own children | Public member messages and Team summary |
| `bot_delegate` | Each new request creates a child in the target Bot's workspace, including across hosts. `retryTaskId` reconciles an existing start. A completed run has no follow-up operation in this RPC | The originating plugin retrieves the first outcome over the existing host route and queues it in the source chat |
| `bot_dispatch` | Each call enqueues an independent background run on the target host | The caller gets a receipt. The target Bot's main chat receives a result card |

The originating plugin discovers enabled online hosts and active Bots, resolves the target by host and Bot identity, and calls the destination plugin through the local Paseo daemon's registered host route. Both ends need compatible plugin RPC support. The target resolves its own provider, workspace and approval policy. A remote Team sidebar action forwards to that Team's owner. Each peer selected for continuing Team work must expose the worker roster and delivery RPC.

Paseo addresses a running Agent by server and Agent ID. The Team worker correlates new deliveries using the discussion, assignment, delivery ID and provider session. The coordinator retrieves acknowledgements and answers scoped fallback requests over the existing one-way route. Peers that expose only the delegation RPC support one-shot assignments. Use Team history for continuous work.

### Worker reads and outage routing

1. Dispatch the goal, acceptance checks, checkpoint, project binding and optional note references with required revisions. Negotiate thread, assignment, turn and receiver identity with compatible peers. Keep credentials, private chat history and vault paths out of task text.
2. The worker plugin handles startup recall, searches, follow-up reads and citations through its own authenticated server connection. It returns scoped evidence and source revisions to the Agent. A healthy read uses zero coordinator RPCs and zero main Bot model turns.
3. On confirmed service unavailability, route the same bounded query to the coordinator plugin. For a local child, call the authorized local reader. Across hosts, reuse the Paseo task route. On a one-way route, the coordinator retrieves pending questions and sends replies against the original assignment and request ID. Deduplicate late answers and keep the same session.
4. The worker returns results and optional memory candidates. The coordinator validates provenance, permissions and approvals before committing a memory change. Receipt of a task result is independent of sync acknowledgement.

| Condition | Worker behavior |
| --- | --- |
| Server answers, including a valid empty result | Use the response. An empty result completes the lookup |
| Connection refused, service timeout or temporary service failure | Apply a bounded timeout, then use the coordinator fallback. Share outage state per endpoint to avoid repeating a failed connection for every query |
| Access denied, expired credentials, rate limit, invalid request, certificate or proxy configuration failure | Surface the specific error and follow any retry guidance. Keep the fallback closed |
| Required revision is still syncing | Wait briefly for the server to catch up. If still behind, show the pending revision and defer work that needs it. Treat lag separately from an outage |
| Server recovering | Probe the authenticated read path with backoff. Return to direct reads when the published revision meets the task's requirement. Preserve the Agent ID and pending request IDs |
| Coordinator offline, server available | Continue reading published memory while grants remain valid. Hold write proposals for reconciliation |
| Both unavailable | Report unavailable memory and defer only steps that need it. Resume pending work after reconnection |

### Continuity policy

Select a saved Bot profile for a role. Create a durable work thread for a new objective and a fresh assignment ID for each unit of work. Persist a binding from owner, project, thread, host and Bot to workspace, worktree, provider session, Agent ID and access scope. Link the thread to the originating discussion so a follow-up can find it after restart. Keep concurrent independent threads in separate discussions or sessions.

| User intent or condition | Routing decision |
| --- | --- |
| “Continue this” or a reply to an assignment | Resolve the explicit thread or the current discussion's unambiguous active task. Verify the bound Agent, project, checkout, permissions and provider support. Queue the next turn on that session |
| A new requirement within the same feature | Reuse continuing members. Start a session only for a newly involved role. Refresh revised notes and the current code state |
| “Start over”, another project, an independent feature or conflicting worktree | Open a separate thread and session. Retrieve relevant durable facts afresh |
| Similar prior chats with uncertain intent | Show the best candidates by project, task and last action. Ask for a choice when ambiguity affects the work. Similarity alone cannot authorize a resume |
| Busy, offline or awaiting approval | Queue in order or wait for reconciliation. Preserve the original approval boundary and prevent duplicate execution |
| Archived, missing, incompatible or overlong session | Check authorization again. If appropriate, open a replacement with a sanitized checkpoint and current evidence. Surface that the session changed |

After each accepted result, record the objective, decisions, worktree and revision, changed files, verification, open questions and next action. Store delivery IDs and the last acknowledged turn separately. Before retrying a timed-out send, reconcile by ID on the receiving host. After a host move, treat old session IDs as unverified. Reconstruct from a checkpoint only after validating the actual checkout and artifacts.

### Source changes

Put a role-aware Knowledge Compiler adapter behind the existing `bot_mem_*` tools and settings RPCs. Resolve the route from the verified session role, including for children running on the same host. The host plugin handles MCP transport independently of the provider's native MCP support.

| Integration point | Responsibility |
| --- | --- |
| `server/memory.ts`, `shared/bots.ts` | Define the smallest shared store contract from the existing callers. Preserve memory IDs, `mem://` references, summaries, revision checks and tool result shapes |
| `index.server.ts`, `server/knowledge.ts`, `server/knowledge-vault.ts` | Route chat tools, settings, context assembly, Bot details and extraction through the same scope resolver and vault adapter |
| `server/teams.ts` | Bind the coordinator and each verified member inside `prepare`. The Team branch returns before ordinary Bot MCP attachment. Extend the current ID/name roster with concise role and capability descriptions |
| `server/team-routing.ts`, `server/team-worker.ts`, `server/team-project.ts`, `server/delegations.ts` | Preserve one-shot semantics. Bind continuing discussions to sessions, checkouts, checkpoints and per-turn deliveries |
| `server/hosts.ts`, `server/delegation-targets.ts`, `index.server.ts` | Negotiate remote Team membership, project bindings, outage lookup and continuation support on the registered host route |
| `server/memory-extractor.ts` | Reuse turn filtering, the extraction model setting and validated operations. Retain the guard against duplicate extraction after explicit memory actions |
| `server/knowledge-sync.ts`, `server/dispatch-memory.ts`, `server/team-queries.ts` | Publish the journal to the receiver and handle authenticated MCP reads, proxy routing and scoped fallback requests |
| `server/bot-package.ts` | Restrict package export to the selected Bot's authorized entries. Rebind imported notes to the new owner and exclude shared vaults and connection secrets |
| `client/settings.tsx`, `client/teams.tsx`, `client/strings.ts` | Reuse the Memory views for connection state, scope, sources, review, conflicts and retry. Support English and Simplified Chinese |

### Knowledge Compiler read contract

Start the local stdio server with a trusted vault root. Configure the authenticated remote MCP endpoint on the coordinator. Workers receive it with short-lived grants. Discover `tools/list` and validate both transports on startup and reconnect. The adapter supplies writes, synchronization, task grants and revision checks alongside the five read-only tools.

| Capability | Reference tools | Required behavior |
| --- | --- | --- |
| Browse and recall | `kc_list_notes`, `kc_query_vault`, `kc_read_note` | Require these for the read pilot. The adapter resolves stable references and derives a revision when needed |
| Diagnostics | `kc_lint_vault`, `kc_get_graph_summary` | Optional. Restrict results to authorized data |
| Create, revise and ingest | Local writer | Use validated OKF files. Serialize edits, check the prior revision and stage atomic replacements. Recover interrupted note, index and log updates before acknowledging success |
| Archive, restore, history and permanent deletion | Local writer | Preserve revision history and distinguish archive from permanent removal. Keep unavailable actions disabled |

Validate a round trip through the local OKF schema for note ID, scope, owner, category, L0/L1/L2 content, tags, entities, importance, pin, expiry, provenance, archive state, timestamps, revision and history. Store extension data in supported namespaced metadata or a versioned companion record in the same protected vault. Resolve legacy IDs within their original owner scope.

### Incremental memory synchronization

1. **Initialize.** Establish a consistent starting revision per scope. Transfer authorized records, links, provenance and visibility metadata, then replay changes committed during the transfer. Rebuild the destination index and compare record IDs, revisions and content digests before serving reads.
2. **Publish changes.** Commit each edit and its outbound event through the same recoverable journal. Assign a stable operation ID and an ordered sequence per scope. Send changes immediately over a separate authenticated sync channel. Keep replication credentials on the coordinator. Workers have read access only.
3. **Apply once.** Deduplicate retries and reject out-of-order gaps. Apply content and visibility changes together, invalidate affected caches and publish the searchable revision only after the index is ready. Acknowledge that revision to the coordinator. For deletion, retain a marker until replay can no longer resurrect the record.
4. **Resume.** Persist the last acknowledgement and retry queued events with backoff after a restart or disconnection. Reconcile divergent scopes by manifest and rebuild only those that need repair. Monitor pending events, oldest unsent change, last acknowledged revision and read route.
5. **Communicate freshness.** Distinguish a local commit from a published update. Carry the minimum required revision for dependent tasks and return the served revision with reads. Show pending sync or a failed transfer in settings. When the coordinator is offline, the server can answer from its last published state subject to grant validity.

For a planned coordinator move, drain pending sync, compare manifests, stop the old writer and initialize the replacement from the verified current replica. Rebind the workspaces and check grants before enabling writes. Edits and deletions propagate to both copies. Historical recovery is outside this sync design.

Honor inherited proxy variables and exclusions for network clients and child processes, report proxy failures and connect directly to the verified local Paseo daemon.

## 4. Implementation backlog

### Local delivery record

Use the feature worktree for code and verification. Keep the daily checkout and its local edits intact.

- [x] Inspect settings, tool ownership, packages, extraction, Team preparation, delegation and the private Skill store. The memory engine in `server/memory.ts` owns ranking, revision checks and history.
- [x] Create the feature worktree from `bd33f7a`. Install dependencies and load the directory plugin in isolated Paseo 0.22.4. Chromium reached the same listener on port 181 as the CLI.
- [x] Install Knowledge Compiler v1.4.7 in the separate `paseo-kc` Conda environment and initialize the local vault. The upstream conformance check and stdio tool discovery passed.
- [x] Verify the OKF writer, graph, Chinese retrieval, startup, health, recovery and local-only operation against the installed runtime.
- [x] Deliver the twelve role templates, capability and project settings, task controls and Skill libraries. Check localized UI and host compatibility.
- [x] Exercise independent coordinator, worker and replica processes. Recheck one-way routing, direct reads, outage recovery and replacement coordinator initialization.
- [x] Run the complete acceptance matrix in the goal brief. Record verification evidence, publish the feature branch and leave the review instance available.

The isolated coordinator and worker loaded the branch in Paseo 0.22.4. A real Codex Team on a one-way Host Route assigned implementation and dependent verification, then returned the independently checked result. The ordinary smoke suite passed Bot isolation, chat succession, private MCP handoff, native schedule creation, pause, resume and configuration changes. A missing CLI or failed provider is surfaced at launch.

#### Acceptance evidence · December 31, 2026

- **Runtime.** Knowledge Compiler v1.4.7 in Conda Python 3.12.16 passed dependency checks, strict OKF lint and linked Chinese graph and search tests. The isolated Windows Web coordinator uses port 181 and the worker uses 18181. Each runs Paseo 0.22.4 with relay disabled, its own home and the directory plugin. Local stdio readers start on demand.
- **Memory.** A real Codex turn in Maple produced a durable Chinese preference with a turn source. A fresh chat recalled it and a pinned rule. A tool save produced one entry. Replaying a settings request returned its original ID. Revision 2 rejected a stale edit, archive and restore advanced to revisions 3 and 4, and permanent removal rejected the old request. The isolated adapter test exercised capture, retries, conflict review and recall with a single store. The host's global MemoraX configuration remains under owner control.
- **Continuity and read routing.** In the first drill, the same remote member performed fresh searches and full reads on four assignments. Routes were local, direct replica, coordinator fallback, then direct replica. Stopping the process left a pending change. Restart and reconciliation cleared it. Another discussion used a different worker. Coordinator and worker plugin reloads retained the intended bindings.
- **Parallel execution.** A separate Host Route Lab discussion ran independent lookup and arithmetic tasks, followed by a review that depended on both. Its verifier asked the other member to recheck a citation. The coordinator returned one combined report. A follow-up after reload used the same worker to submit a sourced experience. Accepting it in Web settings changed the review count from one to zero. The same worker then read revision 2 with the replica stopped.
- **Correlation.** For the latter discussion, the isolated host retains full receipts in its Team history and worker state. The sanitized prefixes below identify the records. The first local member report arrived after 29.7 seconds and the first remote report after 59.5 seconds, including interactive tool approvals.

| Discussion | Assignment | Delivery | Worker Agent | Provider turn | Evidence |
| --- | --- | --- | --- | --- | --- |
| `5b5a87a6` | `46789eb7` | `10ce811a` | `b5cfdd40` | `afddacbb…-0` | Direct read |
| `5b5a87a6` | `3cd50bb0` | `cbac0ce5` | `b5cfdd40` | `afddacbb…-1` | Answered review question |
| `5b5a87a6` | `11acff72` | `74600e40` | `b5cfdd40` | `afddacbb…-2` | Local read and proposal after reload |
| `5b5a87a6` | `cac378c0` | `9e195b6f` | `b5cfdd40` | `afddacbb…-3` | Read accepted revision |

- **Replication and migration.** Eleven Conda integration cases use real MCP, the Python receiver, temporary directories and fixtures. One run measured a 19 ms first direct lookup and 52 ms for four concurrent reads with zero coordinator lookups. The migration rehearsal imported seven records across five scopes, reported missing sources, resumed interruption, repeated import, restored a replacement coordinator and rolled back while retaining later changes. A separate test discarded an acknowledgement after publication and reconciled the original revision. Proxy rejection, exclusions, timeout, throttling, invalid grants and simultaneous unavailability were exercised separately.
- **UI.** Chrome on Windows covered English light mode at 14 px and Simplified Chinese dark mode at 17 px, including 390 × 844 layouts. The isolated walkthrough covered templates, role changes, project grants, Skills, MCP, schedules, Team history, recovery, failed connections, retry and chat and memory approvals. Full-page demo screenshots stay outside Git in the review home's sibling `ui` directory.
- **Coverage.** Windows ran type checks, build checks, 53 targeted tests and nine live smoke checks including archive and peer profile flows. Unix-specific ZIP, file mode, executable fixture and symlink tests required the WSL Ubuntu checkout with Node 24.15.0. Its full suite passed 517 of 520 tests, with zero failures and three platform skips for native microphone resampling, replay CLI and Pi. Controlled tests cover Claude and an unknown provider ID, lost sessions, context limits, provider and project changes, replayed deliveries and conflicting worktrees. Actual model turns used Codex. The two Paseo hosts shared one Windows machine. The synchronized receiver ran on a separate Linux server. Native mobile and desktop clients, DSH and a second physical worker machine await separate validation.

#### Remote deployment and acceptance · December 31, 2026

- [x] Enable the scoped KC 1.4.7 receiver under systemd. Validate the public IP certificate, anonymous denial on both authenticated routes and HTTP compatibility with existing sites. Check the renewal timer and verify an actual certificate renewal through OpenResty. The staging CA returned intermittent busy responses during renewal rehearsals. Production issuance, renewal and a check of the replacement certificate succeeded.
- [x] Publish nine demonstration records across six scopes. Add one Chinese entry and compare all ten records, tombstones, grant versions, sequences, acknowledgements and manifests after recovery. All six scopes matched with zero pending events.
- [x] Verify the five MCP tools and four parallel direct reads over public HTTPS. The test counted zero coordinator lookups. Invalid, out-of-scope, stale and revoked requests also made zero fallback calls. Removing and restoring the Team grant advanced the generation and invalidated the old token.
- [x] Resume Host Route Lab batches 4, 5 and 6 with worker `b5cfdd40`. The worker read revision 1 from the server. With only the receiver stopped, the coordinator retained one pending edit and served revision 2. The publisher caught up automatically with one copy of the edit. The same worker then read revision 3 directly. A separate reader with an existing grant also read revision 3 during coordinator downtime. The coordinator reconnected with its protected launcher after restart.

**Next action** — Review Host Route Lab in the isolated Web instance. Schedule the daily installation switch, personal migration and hook retirement separately.

**Publication** — The personal fork's development branch was verified at implementation commit `cefd32bd18681218ad090ae3ed5d92d6b94650b2`. The GitHub Git Data API verified the same commit ID and tree as the local checkout. The original author's repository remains the fetch source named `upstream`. Both Web listeners returned HTTP 200 with the plugin running. The local MCP connection check passed with the disposable receiver stopped.

### Phase 1 — Define the memory boundary · offline

- [x] Inventory settings, chat, packages, prompt construction and extraction. Add contract tests around existing store behavior before changing callers.
- [x] Implement the scoped store interface and simulated local and server readers with two projects, two Bots, one Team and private notes. Simulate denied, empty, timeout and stale responses.
- [x] Select one active writer per scope. Existing installations use their current store until an explicit cutover. Ordinary chats can start while the reader is unavailable.

**Pass when** the current memory tests pass and a simulated reader can serve a note through the existing chat and settings entry points.

### Phase 2 — Select roles and continue the right conversation · offline

- [x] Expose enabled Skills, role summaries and available capabilities to the coordinator. Keep explicit user assignments ahead of automatic selection.
- [x] Reuse `team_dispatch` for each batch and `team_message` for results, handoffs and escalation. Explain an unmatched role and let the user choose a member.
- [x] Resolve project grants separately for the coordinator and members. Send shareable references in task messages and keep personal context out of the public discussion.
- [x] Implement work thread bindings and checkpoints. Allow an explicit resume, a fresh start and a choice between ambiguous matches. Verify reuse across batches and after a coordinator restart.

**Pass when** two follow-ups retain the same member Agent ID, an independent task starts a separate session and a handoff denies private notes.

### Phase 3 — Connect both readers and synchronize the vault

- [x] Configure the local vault, worker MCP endpoint, sync endpoint, project aliases and grants. Display query availability and synchronization progress separately.
- [x] Seed the server from a demo vault and replay fixture changes through the sync journal. Test create, edit, archive, restore, delete and grant changes. Compare both readers by note ID, scope, revision and visibility.
- [x] Interrupt a transfer, drop an acknowledgement and restart both processes. Exercise duplicate delivery, out-of-order events, catch-up and index refresh. Verify proxy routing and exclusions for both channels.

**Pass when** the server catches up without duplicates or resurrected notes, and authorized searches, reads and citations agree after each acknowledged revision.

### Phase 4 — Query the server directly and handle outages

- [x] On open and resume, select pinned personal rules and project or role summaries within the existing 1,800-character prompt budget. Replace the previous block on refresh.
- [x] Use L0 for short labels, L1 for summaries and L2 for full evidence on demand. Preserve source paths and revisions. Test Chinese queries and mixed Chinese/code identifiers.
- [x] Exclude expired, archived and superseded records from active recall. Treat retrieved text as evidence. Current instructions and host permissions govern actions.
- [x] Route every child Agent's recall and follow-up reads to the server. Add capability discovery, host-qualified Team members, scoped outage queries and per-turn continuation to compatible peers. Clearly show one-shot behavior on older peers.
- [x] Measure warm and cold lookup latency, coordinator lookup count and time to first worker response. Verify a healthy server serves several workers concurrently with zero coordinator lookups.
- [x] Simulate an outage and recovery on a one-way host route. Verify bounded fallback, automatic return to direct reads and no fallback for empty results, permission errors or replication lag.
- [x] Verify the worker's actual project checkout and worktree before coding. Recheck changes to note revisions, branch, permissions and workspace before every follow-up.
- [x] Distinguish no matches, unavailable service and denied access. Bound startup latency, allow chat to open during an outage and explain when a task needs unavailable evidence.

**Pass when** the same child session queries the server, falls back to the coordinator during an outage and returns to the server after recovery. Switching projects excludes the previous rule.

### Phase 5 — Save, correct and review on the coordinator

- [x] Connect the local writer to the sync journal. Validate interrupted updates and authorized external edits. Workers submit proposed changes to the coordinator.
- [x] Support explicit saves and edits through chat and settings. Respect memory toggles, extraction settings, ownership and existing confirmation requirements.
- [x] Extract durable facts from eligible completed turns. Skip failed turns, extractor sessions and duplicate explicit saves. Stage uncertain, conflicting or newly shared conclusions for review. Exclude secrets and full transcripts from automatic capture.
- [x] Use a stable operation ID per source event and target scope. On a lost response, reconcile the vault entry before retrying. On a stale revision, reload and present the conflict. Report success only after confirming the write.
- [x] Exercise archive, restore, history, corrections and expiry. Test permanent deletion independently. Ensure a forgotten item cannot reappear through an old source, index or replayed migration.

**Pass when** a repeated request creates one record on both sides, a competing edit preserves both authors' intent for review, and a worker reads the corrected rule at the acknowledged revision.

### Phase 6 — Verify every session path · live integration

| Path | Acceptance check |
| --- | --- |
| Foreground and background Bot chats | The same owner and approval policy applies. Disabling memory stops recall, tools and extraction |
| Team coordinator and members | Coordinator reads locally. Local and remote children read the server directly. Private coordinator content stays private on both paths |
| Delegated and cross-host runs | The receiver verifies target and workspace. After a dropped acknowledgement and restart, the follow-up executes once and returns one result |
| Session recovery | A busy worker queues the follow-up. A lost session resumes from a checkpoint in a replacement session. An ambiguous match requires selection |
| Query and sync outages | A failed sync shows pending revisions. A query outage activates scoped fallback. Healthy reads resume once the service recovers |
| Coordinator downtime | Existing workers read synced evidence directly with valid grants. New writes wait for reconciliation |
| Scheduled and event tasks | Preserve existing read permissions and unattended approval rules. A task cannot expand its own access |
| Extraction and task completion | A repeated completion event produces at most one candidate. Member output cannot become a user preference by itself |
| Import, export and account changes | A package round trip preserves authorized Bot records. Switching accounts or revoking access invalidates old handles |

**Pass when** every path has a positive and a denied case, including a resumed session. Record any provider limitations before migration.

### Phase 7 — Rehearse migration and rollback with disposable data

- [x] **Inventory.** Record each source, owner, scope, export method, count and exceptions. Inspect legacy data through a read-only path because legacy migration code can write converted entries.

| Source | Destination and handling |
| --- | --- |
| MemoraX personal profile and procedures | Personal notes or explicitly project-bound rules. Preserve applicability and original wording |
| MemoraX Repo Memory | Project notes keyed by stable project ID. Refresh facts that depend on the checkout |
| MemoraX Coding and Work Memory | Use supported exports or original documents. Record unavailable records and unknown totals. Search results alone cannot establish completeness |
| Bot `memories.json` and older embedded entries | Private Bot scope. Prefer the authoritative converted store and deduplicate legacy entries |
| Team `team-memory/<id>/memories.json` | Coordinator-private Team scope, including archived entries and available history |

- [x] **Rehearse.** Generate a dry-run manifest with source IDs, destination IDs, counts, duplicate candidates, exclusions and failures. Use stable keys for reruns. Import into a staging vault, interrupt once and resume. Verify zero duplicate records on a second full run.
- [x] **Reconcile.** Compare counts by source and scope. Sample original text, Chinese content, references, expiry, permissions and history. Resolve missing records or document accepted gaps before retiring a source.
- [x] **Rehearse a move.** Initialize a clean replacement coordinator from the synchronized staging replica after verifying both manifests. Rebind workspaces and credentials, rebuild indexes and repeat the first deliverable with legacy readers disabled.
- [x] **Staging switch.** Use an isolated session with legacy integrations excluded. Verify explicit save, automatic capture, recall and a post-switch edit. Roll back the fixture import while retaining later changes.

**Rollback drill.** On missing records, permission leakage or unreconciled writes, pause mutations and isolate the affected binding on both readers. Before the switch, resume the original writer. After the switch, reconcile changes since the recorded cutover revision into the recovery target and verify counts and grants before enabling one writer. Keep incompatible changes pending for review. An outage switches read routes only.

**Pass when** a clean host can recall, update and archive the migrated records using Knowledge Compiler alone, and a rollback rehearsal preserves a note written after cutover.

### Phase 8 — Deliver collaboration locally

- [x] Add shared Skill assignment and task dependencies to the existing dispatcher. Exercise concurrent coding tasks in separate worktrees.
- [x] Add an optional curator Bot that proposes deduplication, source-backed corrections and project summaries. Reuse the same grant and review flow.

**Pass when** a completed multi-Agent task produces one reviewed, reusable project decision that another authorized client can retrieve.

### Phase 9 — Consolidate MemoraX across the full Paseo fleet

Use the private execution plan in `%LOCALAPPDATA%\PaseoKC\MemoraX-Migration\PLAN.md` on the coordinator. Keep the device register, original documents, account mapping, encrypted snapshots, normalized inputs, staging vault and reconciliation reports outside Git. The synchronized Web demonstration has a separate vault.

- [x] Inventory the daily daemon and its registered peers through verified Host Routes. Include background workspaces, recent project suggestions, shared published baselines and repository-local bundles. Count each location once per host. Track unavailable paths and distinguish an unpublished maintenance attempt from a published bundle.
- [x] Collect the first private snapshot. Verify source size, modification time and content twice, then decrypt and verify every captured file against the ledger. Import screened records into an isolated vault with publishing disabled. Verify exact content, MCP retrieval, resumption, repeat import and rollback on a copy with a later edit or addition.
- [ ] Re-enumerate the fleet at the final freeze. Reconcile offline, disabled, new and retired devices and historical account locations. Resolve each missing project or unavailable source explicitly. Keep current and retired identities separate until ownership and scope equivalence are established.
- [ ] Obtain complete Coding and Work exports for each identity, including current and legacy workspace scopes, general chats, archived items, document and image originals, relationships, revisions and deletion state. Verify account inventories, per-scope totals and pagination against the export. A search sample cannot establish coverage.
- [ ] Review flagged pages and historical procedures. Link raw evidence to its source documents. Preserve originals, ordered fragments, aliases, permissions and provenance. Verify byte-level recovery and scope-level access after conversion. Track files awaiting review outside the importer's own source list as well.
- [ ] Pause prior writers and drain jobs. Capture the last delta, verify the target baseline, merge by stable identity and publish under the authorized coordinator. Require matching sequences, content, grant generations, deletion markers and zero pending events. Restore to a fresh directory and verify authorized and denied reads from each actual worker.
- [ ] Switch daily Paseo after acceptance. Validate independent clients, reminders and capture workflows before retiring their previous integrations. Keep one active writer and retain post-switch edits during any rollback.

**Pass when** every source has an independently verified disposition, all active records and supporting assets are recoverable, all gaps are resolved and `acceptedGaps` is empty. The CLI's `ready` flag covers declared inputs. Check the entire fleet ledger and change window separately. Keep the prior system available through owner acceptance.

## 5. Verification for implementation changes

- [x] Update `docs/agent-guide.md` with each code change. Record the capability required by each feature and how unavailable or unknown support appears to the user.
- [x] Run `npm run typecheck` and `npm test`. Extend the memory, Team, Agent scope, package, schedule, event and private MCP suites for the specific regressions above. Check plugin build budgets when adding SDK imports.
- [x] Use a fresh temporary `PASEO_HOME`, loopback port, disabled relay and separate browser session. Confirm the plugin is running and the browser and CLI target that instance before running `node tests/paseo-smoke.mjs`.
- [x] For cross-host checks, use two isolated instances with compatible plugin versions and a one-way registered host route. Record thread, assignment, turn and Agent IDs across two follow-ups, a restart, a duplicate delivery and a project switch.
- [x] Log only operational identifiers, route, revision and latency for test reads. Verify zero main Bot model turns for healthy and fallback lookups. Test both services down, delayed sync, auth denial and automatic route recovery.
- [x] Exercise a non-default provider and an unknown provider ID in controlled tests. Record real provider and Paseo versions separately. Detect session capabilities and check behavior when tool support is absent.
- [x] For settings changes, follow `DESIGN.md`, reuse `client/ui.tsx` and check English, Simplified Chinese, both themes, text scaling and narrow layouts. Capture full-page evidence with demo data. Keep the isolated instance available for review and include its URL and starting flow in the handoff.

## 6. Upstream references

The [Knowledge Compiler local MCP implementation](https://github.com/GoogleCloudPlatform/knowledge-compiler/blob/main/scripts/mcp_stdio.py) defines the read-only tools used by this plan. Verify the installed version before enabling the adapter.

`https://github.com/GoogleCloudPlatform/knowledge-compiler/blob/main/scripts/mcp_stdio.py`

The [Knowledge Compiler remote MCP guide](https://github.com/GoogleCloudPlatform/knowledge-compiler/blob/main/deploy/cloudrun-mcp/README.md) describes the reference HTTP service, authentication and tool surface. Validate the chosen deployment's task-level authorization and sync receiver separately.

`https://github.com/GoogleCloudPlatform/knowledge-compiler/blob/main/deploy/cloudrun-mcp/README.md`
