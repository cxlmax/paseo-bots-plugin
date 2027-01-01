# Common mistakes

## Treating a public credential reference as an editable note

An ordinary update, import, external Markdown edit or restore can change the meaning of an approved reference. Reserve the event identity in the KC backend, bind the project and operation, and require consecutive revisions from the owner service. A lost acknowledgment may repeat the exact same revision. A revoked reference must stay closed after restart. Run `tests/credentials.test.mjs` and `tests/kc-replica.mjs` to check conflicting revisions, purpose changes, imported replacements, revoked reads and retrieval through the replica.

## Reusing an approval after a destination changes

The assignment can also change while review is open. Re-read the host session, running task, delivery, workspace, turn and current project grant before consuming the approval. Reject a result from an earlier assignment even if the same Bot owns both. Use `tests/credentials.test.mjs` and `tests/team-continuity.test.mjs` to exercise changed and canceled assignments, forged schedule runs, concurrent approval reuse and local and remote Teams.

A target ID can outlive the URL, SSH host key or database certificate stored under it. Sign the exact registered destination and fixed operation. Reconstruct both at execution time and reject a changed registration before opening the connection. Check the service identity during the handshake and discard server output. In `deploy/credential-vault`, run `TestApprovedHealthDestination`, `TestControlledSSHStatus` and the isolated `TestPostgreSQLReadOnly` from the Agent guide. Change the destination under the same ID, replay the permit and substitute a certificate. Only the original approved operation may reach the service.

## Counting a network error as a successful revocation

An unavailable receiver and a denied reader both stop an operation. A failed request alone cannot prove that the service revoked access. Record a refusal only after an authenticated response from the intended service. Classify connection failures, proxy failures and malformed replies independently and discard raw errors. In `deploy/credential-vault`, run `go test -run 'TestAuthenticatedRelay|TestRelayRejectingProxy'`. Check a rejected reader, a disconnected receiver and a proxy that returns 403 before TLS reaches the destination.

## Inferring the stored schema from a marker scan

A clean marker scan can miss an unexpected bucket, extra property or duplicate JSON key. Compare the stored representation against the exact writer schema and verify it against an independently retained inventory. Apply this check to frozen and replacement databases before accepting a handoff. Run `TestPersistentRoster` and `TestLostWriterRecovery` in `deploy/credential-vault` with unexpected metadata, queued events, duplicate keys and a stale inventory.

## Losing a publication receipt across a permission change

A relay acknowledgment and a KC subscription acknowledgment can arrive independently. Persist each attempted public sequence before sending it and keep its receipt with the private writer. Restore that cursor against the same recovery point before publishing from a replacement. Replaying an earlier confirmation must preserve a newer deletion. Run `TestLinkRecovery`, `TestIndependentLinkDelivery`, `TestLostWriterRecovery` and the opt-in `TestPluginHealth` to exercise lost replies, concurrent deletion, restart, blocked projects and stale companion files.

A writer can lose a successful acknowledgment just before it revokes a reader. Rejecting every retry that names the retired key can block the subsequent re-encryption. Compare the signature and exact committed head before acknowledging that retry. Keep the retired reader blocked throughout and reject any new publication for its keys. Apply the same check when recovering a queue after a restart. Run `go test -run TestPersistentRoster` in `deploy/credential-vault` and verify the old receipt, revoked read, rejected new write and replacement publication.

When a queued revision has never reached the receiver, an exact committed receipt cannot exist. Submit the retired revisions with the first safe successor in a single transaction. Check the writer identity, signature chain, entry identity and current recipient set before acknowledging the final head. Keep the source rotation task across a later grant. In `TestRemoveReadersAndVerifyRotation`, lose both a restriction reply and a batch reply, retry the queue, then verify the old service value fails and only the intended task closes.

## Copying recalled evidence into new memory

A read-only reply can repeat a note from another project or a Team. Running extraction on that reply can create a second private copy with its own lifetime. Before starting the KC helper, check the current turn's tools and their MCP origin. Skip turns whose tools only recall memory or Team history. Exercise the supported tool names, legacy capture and an external tool with the same name in `tests/memory-tools.test.mjs`. Ask for a stored reference in a new chat and verify the private record count stays flat.

## Confusing the coordinator configuration with the worker route

A remote worker can read a replica using a temporary assignment even when its local coordinator is disabled. Track the last remote read separately, scope it to the relevant Bot and clear the error on recovery. In `tests/kc-replica.mjs` check the worker, an unrelated Bot, a rejected grant, an outage and the recovered route.

## Losing new replies after a member publishes

A member can use its own public post sequence as the next history cursor. The durable read position may still point to the preceding message. Accept the newer cursor when every intervening post belongs to that member. Reject a cursor beyond the end or across another member's unread result. Commit read progress on successful turn completion. In `tests/teams.test.mjs`, verify a returning reviewer after two parallel replies and the existing interrupted-turn and pagination cases.

## Reusing a session after its access changes

A provider can retain excerpts from earlier assignments. Check the current project, host, assignment, workspace, provider and allowed scopes when resuming. Replace a worker whose earlier access exceeds its current grant. Clear dispatch grants at completion and restrict responses to the matching run key. Replace the previous prompt block on refresh so removed rules disappear. Verify with `tests/team-continuity.test.mjs`, `tests/memory-tools.test.mjs` and the dispatch rehearsal in `tests/kc-replica.mjs`.

## Losing validation across the MCP transport

A globally installed stdio tool can inherit a fixed directory unrelated to the active project. Use the client's actual canonical working directory and a unique owner-controlled binding. Recheck the directory and Bot permissions inside the daemon. Verify that unknown and duplicate directories return an empty catalog and cannot call tools by name in `tests/project-client.test.mjs`. Exercise live revocation in `tests/kc-replica.mjs`.

Budget for the entire proxied MCP exchange, including tunnel setup, TLS and tool discovery. A reachable server can exceed a direct loopback deadline on a distant worker. Keep the prompt deadline independent. A proxy failure must surface as a proxy error. Exercise the delayed CONNECT tunnel, rejected proxy, exclusion and actual outage cases in `tests/kc-replica.mjs`.

A JavaScript Unicode regular expression serialized into an input schema can lose its flags. Validate the project key and memory scope on the server and exercise the actual tool transport with both `knowledge:smoke` and `project:巡查`. Use the HTTP client and proxy dispatcher from the same bundled dependency. Mixing the Node runtime fetch with a dispatcher from another Undici release can make a reachable server appear offline. Verify authenticated reads and publication, a rejecting proxy, loopback exclusions, timeouts and denials using `tests/kc-replica.mjs` inside the KC environment.

## Assuming a configured storage path is always present

An unavailable volume can appear empty to a reader or be recreated by a recursive writer. Verify the root and existing scope components before traversing them. Reject redirected directories and mismatched scope identities. A delayed acknowledgement can arrive after an endpoint switch. Stop the old publisher and reconcile the new endpoint against the committed journal. Run the missing vault, redirected scope and dropped acknowledgement cases in `tests/kc-replica.mjs`.

## Relying on filesystem timing and native paths

Windows readers may briefly prevent atomic replacement. Retry only transient sharing errors for a bounded interval and propagate persistent failures. A fresh transcript's modification time can predate its start by a filesystem tick. Check the recording identity, file metadata and original text before replacing a transcript to preserve manual edits. Run `tests/minutes.test.mjs` and exercise concurrent settings writes in the isolated host. Convert resolved module paths to file URLs for dynamic ESM imports on Windows. Run `tests/sidebar.test.mjs` and verify two identically named Bots on different hosts remain distinguishable by host alias in narrow layouts.

## Assuming a desktop daemon can find its own CLI on PATH

The Windows desktop daemon can start without its CLI directory on PATH. A missing CLI blocks Bot discovery and schedules. Retry the bundled launcher on ENOENT and keep the same arguments and environment. Verify that Ally appears on a fresh local host with no global Paseo command and check the plugin log for spawn failures.

## Rebuilding large dependency graphs on every plugin load

Several daemons can read the same generated bundle during a refresh. An interrupted in-place write may leave a full-size file containing a truncated module. Build into memory, flush a unique sibling file and publish it by rename. Run two concurrent `npm run prepare` commands while repeatedly checking both bundles with `node --check`. Reload each isolated daemon and check its plugin status.

Paseo checks imports and bundles both entry points when loading a directory plugin. Direct runtime imports of a large SDK, mail client or parser can bring hundreds of files back into that work. Re-export the required values through the corresponding client or server dependency entry point. Keep type imports separate, keep host modules external and preserve the SDK's protocol validation.

Run `npm run prepare` and `node --test tests/plugin-build.test.mjs` to check both input budgets and the server size. For timing, run the installed host's `compileDirectoryPlugin` on clean production installs in fresh processes. Compare wall time and CPU time on the same machine. Measure preparation separately.

## Exposing a union at the root of a tool input schema

A provider can validate every tool before processing the first prompt. A single incompatible input schema can block the whole session, even when the user never calls that tool. Both Zod unions and discriminated unions can produce this problem when converted to JSON Schema.

For every new or changed tool, inspect the serialized input schema. Use an object at the root without top-level `oneOf`, `anyOf` or `allOf`. Keep action-specific requirements and mutually exclusive fields in the runtime parser. Check that valid inputs still work and invalid combinations fail before execution.

Run `node --experimental-strip-types --test tests/agent-scope.test.mjs tests/mail-review.test.mjs` to check built-in tool schemas and mailbox validation. [Issue #164](https://github.com/zwmmm/paseo-bots-plugin/issues/164) covers the Kiro ACP failure involving `mailbox_manage` and `mail_mark_read`.

## Blocking one audio source on another

A silent frame still advances the capture clock. Missing callbacks do not. A provisional word can disappear when the recognizer finalizes background noise. Retry an empty result after a draft and discard the draft if both successful passes return no text. Test uninterrupted quiet, recovered speech and real dropouts in [the speech tests](../tests/doubao.test.mjs). Track missing intervals independently of whether the retained original rows passed verification in [the meeting tests](../tests/minutes.test.mjs).

Waiting for another frame to finish a stalled source can hold up every later utterance on a shared recognizer. Flush partial PCM, release the pending sentence on the watchdog signal and measure the missing interval from capture timestamps when the source returns. Keep the other track running. Run `node --experimental-strip-types --test tests/doubao.test.mjs` to check overlap, stalled input, partial frames, queue limits and recovery.

Let each recovery attempt wait for its first frame or a deadline before rebuilding the same source. Replacing a pending stream at every poll can keep slow devices offline indefinitely.

## Losing the verified prefix after a transcript I/O failure

A partial write to a transcript or its index must not invalidate the earlier committed rows. Use explicit positions, advance the committed cursor only after both writes succeed and keep a bounded retry batch. Keep the original, index and corrections open after a read failure. A later write cannot verify earlier bytes. Report only cached live coverage and retry original reads from the same files. Never cite uncommitted display text. Run `node --experimental-strip-types --test tests/meeting-transcript.test.mjs` to exercise disk pressure and recovery.

## Dropping queued frames on stop

Immediately killing a producer can discard frames it has already captured. Close its input, stop capture, drain queued output and wait for exit with a bounded timeout before finalizing the recognizer. Keep revocation immediate. Sample process memory asynchronously so measurement does not block stream consumption. Verify with the synthetic replay in the Agent guide, ending during speech and comparing each last source timestamp against the stop time.

## Waiting for complete utterances before decoding

Fixed recording windows delay first text and can split a word. Stream frames into the recognizer as they arrive. Use sustained captured silence to finalize, keep enough replay capacity for incoming speech and reject clearly truncated final results. A short breath must leave the decoder open. Verify with speech on both sides of an 800 ms pause followed by a longer silence. Send change notifications when drafts change and when final rows are available. Keep drafts out of stable sequence numbers, Bot triggers and citations. Test speech crossing a five-second boundary, overlapping sources, a stalled input, replay and a pause with `node --experimental-strip-types --test tests/doubao.test.mjs`. Compare the same paced samples with Live and record time to first text, latency after speech ends and character errors separately.

## Mistaking a blocked worker for slow recognition

A native helper that repeatedly writes to an undrained pipe can stall after a predictable number of calls. Nonblocking mode on the read end does not protect the writer. Keep each pointer probe independent, bound its write to one byte and close both descriptors. Reproduce with full utterances without memory sampling and check where the worker waits. A signal sent by a deadline handler is distinct from a spontaneous exit. Track the initiating failure separately from the eventual exit code or signal. Never log protocol bodies, PCM or transcript text.

Run `node --experimental-strip-types --test tests/doubao-worker.test.mjs` for failure classification and the [Agent guide](agent-guide.md#local-doubao-meetings) soak for single-process acceptance. Count launches as well as sampled PIDs. Keep intentional fault injection out of the memory run.

## Treating converter buffering as lost audio

A capture tap can contain more frames than a converter requests. Passing the entire tap once can defer samples to a later timestamp. Both microphone and system audio can then show false gaps, trim valid overlap and force short recognition jobs. Feed each request its share of the original buffer, in order, before declaring the input exhausted. Preserve real device gaps and handoffs. Run `node --experimental-strip-types --test tests/doubao.test.mjs` on macOS and check that 100 ms taps at 48 kHz produce one continuous four-second utterance.

## Holding a chat turn open for background work

Awaiting new input inside a tool keeps the Agent turn occupied even when the host can collect the data independently. For recordings and other ongoing streams, separate viewer updates from Agent wake-ups. Elapsed time and row count cannot indicate that the user addressed a Bot. Match a finalized mention locally in When called mode and keep Listen mode silent until the recap. Bind reads to the verified message and owner, freeze each batch and finish its turn. Keep the original evidence available for the final pass. Show progress as soon as a stop request starts and defer to newer host state as it arrives. Distinguish pending reads and note generation from failure, empty text and publication. Check the meeting progress cases in `tests/sidebar.test.mjs`. Run `node --experimental-strip-types --test tests/minutes.test.mjs` to check idle periods, split names, queued batches, cancellation, mode switches and final publication.

## Pulling readers back to the end of a live list

A small upward scroll can still be inside a generous bottom threshold. Treat only rounding error as the bottom, update follow state promptly and keep the visible draft in place while the reader looks back. Removing a row can clamp the scroll offset and restart following. Check the small upward scroll case in `tests/sidebar.test.mjs` and repeat it during speech in the live transcript. Verify that a new line or layout change preserves the reading position and that returning to the end resumes updates.

Paging controls that appear after the first full page can shrink a live list. Keep them in the existing header and compare the list height on the latest and middle pages with [a transcript of over 200 lines](agent-guide.md#local-doubao-meetings).

An embedded frame can scroll its parent without delivering the wheel event that tells the chat to stop following. For cards built from escaped fields, keep scrolling in the chat and isolate styles with Shadow DOM when available. Never insert model-supplied HTML directly. On a long recap, compare scrolling over a paragraph with scrolling in the margin, then append a chat item. The paragraph should stay put in both cases. Verify text selection and a manual return to the latest message.

On compact Web layouts a parent gesture handler can capture the pointer on the shadow host. A click may then target the host even though the press reached a control inside it. Keep pointer-down events on interactive controls inside the shadow root. Leave wheel events and text selection alone. In an isolated chat, tap different recap markers at a narrow width, check the selected topic after release, swipe along the timeline and scroll over the report body. Repeat with a mouse and arrow keys.

## Hiding controls before a replacement mounts

Registration and subscription readiness do not guarantee that a composer control is visible. Keep the timeline fallback until a matching control mounts on that client. Scope the match to host, chat and item, and discard stale deliveries on disconnect. Run the [two-client meeting test](../tests/sidebar.test.mjs) with missing events, reconnection and unmounting.

## Hiding status behind a long composer label

The host truncates composer pills at the trailing edge. Put elapsed time before variable-length meeting titles and use a distinct pause icon. Keep the full title in the accessible label and panel. Mathematical digit characters can switch fallback fonts and look smaller beside the title. Style the timer separately with an actual monospace font. Inherit size, color and weight from the label. Measure all ten digits in the rendered font and compare the glyph height against the title at the same size. Verify with a long title, an hour of elapsed time and a compact viewport. Run the [composer and timeline tests](../tests/sidebar.test.mjs).

## Checking only a nested view

A matching transcript view does not verify the surrounding controls. Compare the actual parent panel and each opened view with the corresponding design at the same width. Inspect the title, action placement, dividers and status indicators in both themes. Test Close separately from End and verify the timer continues after reopening. Measure the content inside the panel and let the popover supply the background and border. Fixed heights leave empty space around short messages. Unbounded lists can hide the last rows below the sheet. Animate the anchored desktop panel and let the host animate compact sheets. Verify node identity, bottom alignment and internal scrolling with one line, a long transcript, large text and reduced motion. Use tabular digits and compare the left edges of text actions and body copy. Keep timecodes aligned across wrapped rows and hour boundaries. Audio routes are evidence metadata, not speaker names. Render replay excerpts with the same timestamp, source icon and text as transcripts. Carry source metadata with each selected excerpt instead of inferring it from translated words. Verify both icons with the [transcript and replay tests](../tests/sidebar.test.mjs). Use the replay flag to preserve ordinary topic labels and action owners. Check that routine recognition events do not insert progress rows above scrolling text. Run the [meeting layout tests](../tests/sidebar.test.mjs) and the [isolated meeting walkthrough](agent-guide.md#local-doubao-meetings).


## Ending a recording without visible delivery

Stopping capture and finishing the transcript read both precede delivery. Keep the owner’s meeting button available through writing and recoverable interruptions, including after reopening the chat. Mark the notes published only after the timeline append succeeds. A replay with Agent dispatch disabled must identify the excerpt-only result in its confirmation, action and posted message. Keep it separate from Agent publication, check ownership before posting, and deduplicate retries by meeting ID. Check the actual timeline and failure recovery in the [meeting tests](../tests/minutes.test.mjs) and the [isolated walkthrough](agent-guide.md#local-doubao-meetings).


## Rejecting independent operations as a single batch

When a helper returns independent actions, validating every item as part of the envelope can discard valid work. Check the batch shape and size first, then validate each action before applying it. Keep prompt constraints aligned with the schema and log only field names for rejected items. For [#170](https://github.com/zwmmm/paseo-bots-plugin/issues/170), run `node --experimental-strip-types --test tests/memory-tools.test.mjs` to verify mixed, invalid and oversized responses.

## Replacing full records from summaries

An automatic update or merge can lose details when the helper sees only a summary. Supply the complete replacement field from the same revision, instruct the helper to preserve unaffected details and reject replacements when the field was omitted. Apply this check to any summary-driven full-record write. The [#170 follow-up](https://github.com/zwmmm/paseo-bots-plugin/issues/170#issuecomment-8212632675) is covered by the automatic update and merge cases in `node --experimental-strip-types --test tests/memory-tools.test.mjs`.

## Treating a stored main chat ID as a live delivery target

An archived or deleted chat can remain bound until another chat takes over. Background results and launch failures can arrive before anyone opens the sidebar. Resolve the target inside the same queue as chat creation, check Bot ownership and private MCP eligibility, and use the normal creation and binding path when no eligible chat remains. Keep the run ID stable across retries and check the saved target's timeline before appending again.

Run `node --experimental-strip-types --test tests/schedule-main-chat.test.mjs` to verify concurrent results, unavailable targets, and failures before and after the host writes a card.

## Passing undefined fields to JSON settings

Clearing a model, thinking level, or mode can leave explicit `undefined` fields in a selection. Optional schema fields can retain those keys, which the host rejects when validating a JSON write. Omit unset fields at the settings boundary for both immediate and queued saves. Preserve explicit values such as `false` and `null`.

For [Issue #169](https://github.com/zwmmm/paseo-bots-plugin/issues/169), run `node --experimental-strip-types --test tests/memory-tools.test.mjs` to check the host write contract. Select a custom memory extraction model and reload settings to verify the provider and model persist.
