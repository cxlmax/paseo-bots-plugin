# Knowledge Compiler operations

## Local coordinator

The verified Windows setup uses Knowledge Compiler v1.4.7 at commit `d79386923d6ada7de9c1deb3a5ae93e5a688bd59`, Python 3.12.16 in Conda environment `paseo-kc`, and an OKF 0.3 root. The integration rehearsal ran with Node 26.11.1. Keep source, dependency environments, data and the Bots checkout in separate directories.

[Upstream Knowledge Compiler revision](https://github.com/GoogleCloudPlatform/knowledge-compiler/tree/d79386923d6ada7de9c1deb3a5ae93e5a688bd59)

`https://github.com/GoogleCloudPlatform/knowledge-compiler/tree/d79386923d6ada7de9c1deb3a5ae93e5a688bd59`

| Setting | Value on the coordinator |
| --- | --- |
| Source | `D:\workspaces\KnowledgeCompiler` |
| Local vault | `D:\data\KnowledgeCompiler` |
| Python executable | `C:\Users\ASUS\miniconda3\envs\paseo-kc\python.exe` |
| Adapter script | `D:\workspaces\KnowledgeCompiler\scripts\mcp_stdio.py` |
| Sync server | Use the authorized HTTPS origin on the coordinator. A blank field selects local-only operation |

Run the following PowerShell commands from the Bots checkout. The installer creates the environment through conda-forge, installs the pinned checkout and document extraction dependencies, and initializes an empty target. Supply `-Source`, `-Environment` and `-Vault` to use different locations. It checks the existing checkout and vault before modifying them. Use the second invocation for a read-only health check of an existing installation.

```powershell
$kcConda = "C:\Users\ASUS\miniconda3\Scripts\conda.exe"
.\deploy\kc\install.ps1 -Conda $kcConda
.\deploy\kc\install.ps1 -Conda $kcConda -CheckOnly
```

In the isolated Paseo host's plugin settings, open **Knowledge Compiler**, enable **Use Knowledge Compiler**, expand **Local paths**, enter the three absolute paths and run **Check connection**. Save when the check succeeds. A successful check opens a real local stdio session. The coordinator calls the upstream reader on demand and closes its pipes when the request ends. The next lookup starts a fresh reader, including after a reboot. Stop new reads by stopping the isolated host. For a manual stdio session, verify the directory first, then use the following commands. Close stdin or press Ctrl+C to stop. Repeat the invocation to restart.

```powershell
$env:KC_VAULT_PATH = (Resolve-Path -LiteralPath "D:\data\KnowledgeCompiler").Path
& $kcConda run --no-capture-output -n paseo-kc python -X utf8 -m scripts.mcp_stdio
```

The upstream reader chooses a fallback vault for a missing directory. The plugin validates its paths first. Check the configured executable, script and vault whenever a query unexpectedly returns demonstration notes. Set an authorized extraction model in the host settings for model-assisted turn extraction. The local reader, synchronization, indexing, migration and graph tools run without a model.

### Reopen an isolated Web demonstration

The synchronized demonstration uses two isolated homes and the feature worktree. On the original Windows machine, the protected launcher in `%LOCALAPPDATA%\PaseoKC` selects the existing home and loopback port. For a stopped host, run the applicable command in its own PowerShell terminal under the account that set up synchronization.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\PaseoKC\Start-PaseoKC.ps1" -Side main
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\PaseoKC\Start-PaseoKC.ps1" -Side worker
```

Only the coordinator launcher decrypts the two random credentials in `replica.xml` using Windows account protection. The worker receives temporary grants with each assignment. A move to a new Windows account or machine requires provisioning fresh credentials. Keep the launch directory and the original review homes private. The review homes live in temporary storage. Preserve both homes before clearing temporary files.

To inspect an existing instance in PowerShell, use the review directory supplied at handoff. For the worker, set `$side = "worker"` and `$port = 18181`.

```powershell
$review = Read-Host "Existing demonstration directory containing main and worker"
$side = "main"
$port = 181
$cli = "$env:LOCALAPPDATA\Programs\Paseo\resources\bin\paseo.cmd"
$env:PASEO_HOME = (Resolve-Path -LiteralPath (Join-Path $review $side)).Path
$env:PASEO_LISTEN = "127.0.0.1:$port"
$env:PASEO_RELAY_ENABLED = "false"
$env:PASEO_WEB_UI_ENABLED = "true"
$env:PASEO_WEB_UI_DIST_DIR = "$env:LOCALAPPDATA\Programs\Paseo\resources\app-dist"
$env:NO_PROXY = (@($env:NO_PROXY, "localhost", "127.0.0.1", "::1") -join ",")
& $cli daemon status --home $env:PASEO_HOME
& $cli plugin ls --home $env:PASEO_HOME
```

Stop the selected instance with `& $cli daemon stop --home $env:PASEO_HOME`. Use the launcher above to restart it. Reload a running plugin with `& $cli plugin reload personal-assistants --home $env:PASEO_HOME`. Check that the source matches the feature checkout and the status is `running`. In Web, open Maple for private memory or Host Route Lab for the continuing discussion. Under Team settings, inspect **Task history** and select the authorized shared area under **Memory**.

### Data and access

On Windows the coordinator may keep a `knowledge-identity.dpapi` file alongside its plugin `knowledge.json`. Provision it as the desktop account using Windows ProtectedData with CurrentUser scope, no extra entropy and a UTF-8 JSON payload containing the existing `sync` and `grant` strings, the exact `server` origin and absolute `vault` path. Use a private directory. The running plugin reads it once per load. Reload after rotation. A missing file selects the launcher environment. An unreadable file, a mismatched origin or a different vault fails authentication. Keep this file off worker machines. Reprovision for a new Windows account.

An optional `knowledge-projects.json` in the same directory maps project scopes to short project names. The unbound primary Bot can select registered projects that also appear in its explicit grants. Only the names enter its initial prompt. An assigned worker requires a matching project and a current task grant.

Each scope lives under `scopes/<sha256(scope)>`. The coordinator commits records, revision numbers, outbound events, delivery acknowledgements, the grant generation and hashed deletion markers in `.paseo.json`. It renders currently visible notes as `wiki/memory/<sha256(id)>.md` with an OKF index and activity log. Both directory and file names use the lower-case hexadecimal SHA-256 of the original UTF-8 identifier. An interrupted render resumes on access. A note includes its original memory URI, stable ID and revision. Archive and expiry remove it from normal lookup. Permanent removal records a hash of the source event or ID to block replay.

Keep the vault, exports, reports and migration metadata private to the coordinator's OS identity. Assign each host a separate data directory. Grant workers access through the plugin. The coordinator checks scope assignment and project identity. Private Bot and Team records and personal notes stay outside worker grants. The server stores synchronized private records for coordinator moves, so its state directory and its publishing identity require the same access protection as the coordinator. Previously delivered excerpts can remain in provider sessions.

To inspect one authorized scope using the CLI, use its actual encoded directory. The example uses the private primary Bot on an isolated test host. Run each command only after the Bot has saved a note in that vault.

```powershell
$scopeKey = node -p "require('node:crypto').createHash('sha256').update('primary').digest('hex')"
$scopeDir = (Resolve-Path -LiteralPath (Join-Path $env:KC_VAULT_PATH "scopes\$scopeKey")).Path
& $kcConda run --no-capture-output -n paseo-kc python -X utf8 -m scripts.vault_query "巡查导出" --vault $scopeDir --json
& $kcConda run --no-capture-output -n paseo-kc python -X utf8 -m scripts.vault_graph $scopeDir --json
& $kcConda run --no-capture-output -n paseo-kc python -X utf8 -m scripts.vault_lint $scopeDir --strict --json
```

The MCP tools expose listing, BM25 search, single-note reads, graph summaries and lint. Query results identify notes by `rel_path`. Reads use `path`. The plugin owns writes, archive, restore, lifecycle and access checks. Editing Markdown outside the plugin requires reviewing the header, expected revision and body via `createVault(...).applyExternal(scope, id, revision)` before publication. Direct changes to the journal can invalidate recovery.

### Connect a standalone project client

Use a prepared, trusted checkout with Node's TypeScript stripping support, a local Paseo installation and a running KC coordinator. Run `npm ci` in the checkout. Keep the daemon home, client profile and binding table in owner-controlled directories outside the project. A binding identifies a local integration. Any process that can read the same account's configuration and invoke its daemon belongs to the same trust boundary. Use an isolated OS account for untrusted tools.

1. Enable the Bot's memory and grant the exact project. For an unbound primary Bot, register the project in `knowledge-projects.json`. Generate a separate UUID with `node -p "crypto.randomUUID()"` for each authorized directory. Resolve its path using `node -p "require('node:fs').realpathSync(process.cwd())"` from the approved project root.
2. In the plugin data directory, add a unique row to the JSON array in `knowledge-clients.json`. Each row contains `binding` (UUID), `directory` (absolute canonical project directory), `scope` (for example `project:orchard`), and `botId` (`primary` or the owning Bot UUID). Set `allowProposals` to true to allow proposed lessons. It defaults to false. Use atomic file replacement and restrict the file to the owner.
3. Create a private JSON profile containing exactly `home` (absolute local Paseo home), `host` (the server ID from that home's `server-id`) and `binding` (matching UUID). Register a stdio MCP server using an absolute Node executable and the arguments `--experimental-strip-types`, `--disable-warning=ExperimentalWarning`, the absolute path to `deploy/kc/client.mjs` and the absolute profile path. Launch it in the approved project. Keep registrations project-specific. A global registration with a fixed working directory could expose this project to unrelated conversations.
4. In a new session, discover the three `kc_project_*` tools, search for a known phrase, read its exact revision, and submit a synthetic candidate if allowed. Confirm it is initially absent from search. Open the owning Bot's **Memory** settings, choose the project, open **For review** and select **Accept and save**. Verify the next session reads the new revision. Replaying the same detail under this binding leaves a single candidate. The server instructions remind clients to check existing guidance and submit verified lessons. Tool invocation depends on the client.
5. To revoke access, remove the row and retry from the original session. Remove its MCP registration and restart that client. Use the owning Bot for review and as the alternate entry point. Prior excerpts can remain in session history. A missing or ambiguous binding, a redirected directory, or a disabled or archived Bot returns `denied`. An unavailable reader returns `offline`. An outdated revision returns `conflict`. Check the daemon, local reader and project grant before retrying.

For a shared launcher, replace the profile's single `binding` with a `projects` array of `{ "directory": "/canonical/project/root", "binding": "<uuid>" }` rows. Keep `home` and `host` at the top level. Omit any fixed working-directory override. The bridge uses the actual startup directory and advertises no tools or instructions in an unregistered or ambiguous directory. Subdirectories and sibling worktrees need their own binding. The daemon still validates the live Bot and exact directory. Check with `node --experimental-strip-types --test tests/project-client.test.mjs` and then invoke a real search in a fresh authorized session.

## Server rollout

The isolated coordinator publishes to the remote Linux receiver over HTTPS. A worker can leave its own sync server field blank. Each assignment carries its authorized HTTPS endpoint and short-lived grant. During an outage the coordinator's scoped reader handles requests without a model turn. The coordinator retains the sole publishing identity.

The receiver accepts authenticated publication and coordinator-only inventory/export on `/sync`, authenticated read-only tools on `/mcp` and a process readiness probe on `/healthz`. It binds to IPv4 loopback. Each scope has an ordered sequence number, grant generation, SQLite transaction receipts, deletion hashes and a current set of records. A reset transfers the complete scope. The request limit is 64 MiB, including JSON overhead. Check the size of a full scope before rollout. Reads filter expired and archived records at request time. Search, graph, lint and detail calls build a private temporary OKF projection for the requested scope. Listing serves the active records directly. Size and latency therefore depend on the largest authorized scope.

1. Choose a dedicated Linux host with Python 3.12, venv, Git, systemd, nginx, DNS and a valid TLS certificate. Supply the site's inherited proxy and exclusion variables to the installer. Copy `deploy/kc` from the verified branch and run `sh deploy/kc/install-replica.sh` as root. This provisions the service account, isolated Python environment and systemd unit. The unit stores data under `/var/lib/paseo-kc`.
2. Provision two independent random secrets, each at least 32 bytes, using the deployment secret manager. Use URL-safe text. Populate the root-only `/etc/paseo-kc/replica.env` using `replica.env.example` and supply identical `KC_SYNC_SECRET` and `KC_GRANT_SECRET` values to the coordinator daemon's protected launch environment. Workers receive only short-lived signed grants. Keep secrets out of URLs, terminal history, repositories, screenshots and logs.
3. Install the TLS certificate and adapt `nginx.conf.example` to the chosen host. Restrict `/sync` to the coordinator's network where possible. Validate the host's nginx configuration before reloading the proxy. The sample routes only the three service paths.
4. Start the service, then verify local readiness and the public TLS endpoint. Check an anonymous request to `/sync` returns 401. Use the plugin's authenticated connection check before committing a server URL. Accept an HTTPS origin or its `/mcp` route. Plain HTTP is limited to local loopback rehearsals.
5. Choose **Sync now** and wait for zero pending revisions. Verify one demo edit, its published revision, an authorized worker read, a denied worker read, a revoke and an outage drill. Recheck that the same assignment resumes direct reads after catch-up. Rotate both secrets together by pausing publication, replacing protected values, restarting the receiver and coordinator, then issuing fresh grants.

```sh
systemctl enable --now paseo-kc
systemctl status paseo-kc
curl --fail --silent --show-error http://127.0.0.1:8091/healthz
nginx -t
systemctl reload nginx
systemctl restart paseo-kc
systemctl stop paseo-kc
systemctl start paseo-kc
```

### Installed Linux receiver and certificate

The deployed host runs the pinned KC source archive with Python 3.12.16 and MCP 1.30.0 in `/opt/paseo-kc/venv`. The service user owns the private SQLite directory at `/var/lib/paseo-kc`. Root manages the mode-0600 environment file at `/etc/paseo-kc/replica.env`. The receiver listens on `127.0.0.1:8091`. The existing host-network OpenResty container terminates TLS through a dedicated `paseo-kc.conf` virtual host. On this installation use the container's configuration test and reload commands in place of the generic nginx commands above.

The short-lived IP certificate uses Certbot's HTTP-01 webroot. Keep TCP 80 reachable for challenges and TCP 443 reachable for clients in both the cloud security group and host firewall. Preserve the IP site's challenge webroot when updating the website. IP clients can omit SNI, so the default TLS listener must present the IP certificate. Verify ordinary HTTP sites and a public HTTPS request after proxy changes.

```sh
systemctl is-active paseo-kc paseo-kc-renew.timer
systemctl list-timers paseo-kc-renew.timer
systemctl start paseo-kc-renew.service
systemctl show -p Result -p ExecMainStatus paseo-kc-renew.service
openssl x509 -in /etc/letsencrypt/live/paseo-kc-ip/fullchain.pem -noout -dates -issuer
docker exec "$(docker ps --filter name=^/1Panel-openresty- --format '{{.Names}}')" nginx -t
```

The persistent timer checks every six hours with up to twenty minutes of jitter. Certbot uses the saved `shortlived` profile. After a successful check, `/opt/paseo-kc/deploy-certificate` compares the certificate and key, stages a changed pair in a private mounted directory, swaps the active link, tests OpenResty and reloads it. A failed configuration test restores the previous link. After renewal, compare the served certificate with the active lineage and confirm the public readiness endpoint. If renewal fails, inspect the timer, the service result and the HTTP-01 webroot, then rerun the service. Keep certificate material outside the public webroot.

### Disposable Windows receiver

For a disposable Windows rehearsal with a selected free port, provide the same two temporary environment variables to the test coordinator and receiver through a protected launcher. Stop with Ctrl+C and rerun with the same data directory to exercise persistence. The automated rehearsal below allocates its own credentials, local port and separate temporary directories.

```powershell
& $kcConda run --no-capture-output -n paseo-kc python -B -X utf8 deploy/kc/replica.py --port 8091 --data D:\data\KC-replica-demo
```

### Synchronization and recovery

A successful local save can precede server publication. Check **Last synced** and pending revisions separately. A worker's grant includes its scope and expiry. The task also carries the minimum sequence it requires. A stale server defers that read. A valid empty response completes it. A confirmed outage permits an authorized fallback through the task channel. The worker retries the direct route after recovery. Check credentials, scope grants, project binding, host clocks, network proxy and rate limits when the server rejects a request. A rejected request closes the fallback path.

The coordinator issues ten-minute grants. The receiver rejects a signed lifetime extending beyond fifteen minutes from its clock. A published grant-generation increment rejects old grants immediately, including reads still being prepared. During a partition, issued credentials can remain usable through their expiry. To contain a permission incident immediately, isolate the affected reader or stop the receiver while reconciling grants.

Pass inherited HTTP, HTTPS and all-proxy variables, including lowercase variants, to every launcher. Include loopback in the inherited `NO_PROXY` or `no_proxy` exclusions used by local test services. A proxy failure surfaces as `KC_PROXY`. Recheck proxy configuration before retrying. The local Paseo daemon uses its separately verified same-host transport.

A missing acknowledgement can be retried safely. For `KC_CONFLICT`, pause the writer, inspect the sequence, scope, grant generation and manifests on both sides, and identify the authoritative current state. A server ahead of the local coordinator requires a reviewed move or reconciliation. Synchronization propagates deletion and edits. It provides a current replica for movement between coordinators.

## Migration and rollback

Run this offline CLI from the Bots source checkout with Node, the plugin's dependencies and the local vault adapter. The staging and replacement directories must be separate from daily Paseo state. Stop writers to the affected vault while running administrative commands. Keep the legacy reader available until the owner accepts the production migration. The CLI never changes an installed plugin's active settings or MemoraX hooks.

### Inventory and export boundaries

Copy `deploy/kc/migration.example.json` to a protected working folder as `migration.json`. Specify each reviewed source individually, its stable source name, owner, destination scope, optional expected total and export file. Paths are relative to the configuration file unless absolute. Use opaque IDs for source labels. Retain the same labels on repeat runs. Define separate entries for multiple documents. Leave the file absent on unavailable sources.

| Kind | Supported source and mapping |
| --- | --- |
| `personal` | Approved `personal-memory/user-profile/preferences.md` or reviewed records into `personal:<owner>` |
| `procedure` | Approved `personal-memory/procedure-memory/*.md` files, individually mapped to the owner's personal or explicit project scope. Preserve applicability and original wording |
| `repo` | Selected `.repo_memory/PROFILE.md` and reviewed resources, mapped individually to a stable project scope. Verify repository facts against the active checkout |
| `coding`, `work` | Authorized JSON exports or original reviewed Markdown/text documents. The installed MemoraX CLI exposes status, search and add. Search cannot establish complete totals. Supply verified counts or record the gap. Convert other document formats through an authorized extraction process first |
| `bot` | Structured array in `bots/<id>/memories.json`. Use `primary` or the owning Bot UUID as both owner and scope |
| `legacy` | Read the specified owner's embedded entries from an `assistants.json` array without invoking the old store's converter. A declared converted source supersedes embedded rows for that Bot, even if the converted source is empty. Resolve missing declared conversions before using an embedded-only mapping |
| `team` | Structured array in `team-memory/<uuid>/memories.json`. Use the Team UUID as owner and `team:<uuid>` as scope |

Each JSON export is an array of memory objects or individual records with a stable `id` and `text`. A structured record retains its summaries, category, versions, original URI, timestamps, archive state, history, expiration, tags and access information. An unstructured document is one record. For missing source dates the importer uses the file timestamp. Review records larger than 32,000 characters separately. Explicitly split large documents into independently identified, reviewed records. Source ID, owner and original provenance travel with each accepted note. The CLI reports candidate duplicates, invalid entries, secret-like content, unavailable files, unknown totals and count mismatches. It reports identifiers and counts while keeping note bodies out of reports.

### Rehearsal

The following example uses a staging file outside the repository. The optional numeric argument limits the first import to two new records. End that process and run the command again to resume. Each source batch persists its receipts before committing atomically to the scoped vault. A repeated import recognizes existing records. An interrupted write can be retried after verifying the previous process has exited. If an abrupt termination left an empty `.migration.lock` directory at the vault root, remove that empty directory before retrying.

```powershell
$kcPlan = "D:\data\KC-rehearsal\migration.json"
node --experimental-strip-types deploy/kc/migrate.mjs preview $kcPlan
node --experimental-strip-types deploy/kc/migrate.mjs import $kcPlan 2
node --experimental-strip-types deploy/kc/migrate.mjs import $kcPlan
node --experimental-strip-types deploy/kc/migrate.mjs import $kcPlan
node --experimental-strip-types deploy/kc/migrate.mjs reconcile $kcPlan
```

Compare source and scope counts against the preview. Inspect sample records for original references, Chinese content, IDs, revisions, history, archive and expiry. Check each owner from an allowed session and a disallowed session. Record accepted missing exports or exclusions by source ID in `acceptedGaps` after review. Conflicting versions require explicit resolution. `reconcile` exits with code 2 for outstanding review. The `preview` and `reconcile` commands are read-only.

For a synchronized rehearsal, configure the staging server URL and run `publish`. For a local-only rehearsal, proceed directly to `cutover`. The command records a verified cutover checkpoint. It checks current hashes of all records, tombstones and grant generations against the replica when configured. Select this staging directory in the isolated host settings, disable legacy integrations in that test environment, and verify save, recall, correction, archive and restoration. Write a new note and edit an imported note after the switch.

```powershell
node --experimental-strip-types deploy/kc/migrate.mjs publish $kcPlan
node --experimental-strip-types deploy/kc/migrate.mjs cutover $kcPlan
```

### Move a coordinator

Pause the old writer. Publish the last pending revision, then generate a move checkpoint. Copy the private `.migration` metadata folder to the new machine and reference its parent directory as the source vault in the administrative plan. Provision the replacement's own protected launch environment and verified KC runtime. Run `restore` with a new, unused directory. It downloads each scope under the coordinator identity, checks the export against the move checkpoint, rebuilds the local OKF projections and installs the verified directory. A stale checkpoint fails the move.

```powershell
node --experimental-strip-types deploy/kc/migrate.mjs publish $kcPlan
node --experimental-strip-types deploy/kc/migrate.mjs checkpoint $kcPlan
node --experimental-strip-types deploy/kc/migrate.mjs restore $kcPlan D:\data\KC-replacement
```

Set the replacement's vault path in its plugin settings and in the working copy of the migration plan. Rebind workspaces to explicit project IDs, review Bot and Team grants and check members using the new coordinator. Reissue grants after changing host identity. Verify search, full reads, a correction, archive, a new sync acknowledgement and a worker's direct read. Enable a single writer after verification. Host sessions, roles and workspace bindings remain the responsibility of the Paseo host.

### Rollback drill

Pause writes and isolate the affected readers. Before cutover, the original writer can resume on its original data. After cutover, point the plan at the current recovery vault. The rollback command removes only imported rows that exactly match their original fingerprints. It preserves later additions, keeps changed imports for review and respects prior deletions. Its `review` list and exit code 2 identify changes requiring reconciliation. Repeat the command safely after inspection.

```powershell
node --experimental-strip-types deploy/kc/migrate.mjs rollback $kcPlan
```

Verify the post-switch note, resolve each changed record, and compare counts and grants. If using a replica, run `publish` and `checkpoint` again and verify the recovered worker view. Reconcile any retained deltas into the selected recovery system before enabling that writer. Returning to legacy production storage requires owner acceptance and a reviewed transfer of compatible post-switch changes. Retain exceptions separately for review. Production migration and retirement of existing hooks require owner acceptance.

## Verification and upgrades

### Reviewing and curating a vault

Use the absolute path to a protected review folder. The preview reads committed journals without rendering or publishing notes. Schedule the first command for recurring review and keep the decision batch in its own file. Review the scope, source, revision, same-scope duplicates and expiration state. Resolve ambiguous claims against repository and deployment evidence. Leave uncertain claims under review.

```powershell
node --experimental-strip-types deploy/kc/curate.mjs preview "$private/migration.json" "$private/review.json"
node --experimental-strip-types deploy/kc/curate.mjs preview "$private/migration.json" "$private/batch.json" "$private/decisions.json"
node --experimental-strip-types deploy/kc/curate.mjs apply "$private/migration.json" "$private/batch.json"
node --experimental-strip-types deploy/kc/curate.mjs resume "$private/migration.json" "$private/batch.json"
node --experimental-strip-types deploy/kc/curate.mjs rollback "$private/migration.json" "$private/batch.json"
```

Decision rows use `scope`, `id`, `revision`, `content` (SHA-256 of the exact UTF-8 detail), `reason`, `sourceIds` and `disposition`. Allowed dispositions are `current`, `reference`, `history`, `evidence`, `temporary` and `review`. Supply optional `title`, `summary` and `category` for approved notes. The full original detail stays attached. The preview links equivalent approved entries within the same scope. Distinct conditions and uncertain matches need review. Inspect the private project index in the preview before applying.

Stop all writers for changes. Verify the saved batch and take a checkpoint first. The migration lock serializes administrative writes. After an interrupted process, confirm exclusive access and remove a stale lock only after checking its owner. Resume with the same batch. Rollback restores fields at a new revision, preserving independent additions and flagging conflicting revisions. Reopen the publisher, verify acknowledgements and create a new recovery checkpoint. Check the original migration against the preserved baseline.

Run the isolated protocol and migration suite from the development checkout. The tests create temporary vaults and loopback processes, exercise the real upstream CLI and stdio reader, and clean up their own test data.

```powershell
& $kcConda run --no-capture-output -n paseo-kc node --experimental-strip-types --disable-warning=ExperimentalWarning tests/kc-replica.mjs
```

The eleven integration tests cover Chinese search and graph data across restarts, scoped HTTP replication, migration and rollback, proxy routing, concurrent direct reads, missing or redirected vaults, timeouts and throttling, lost acknowledgements, one-shot dispatch grants, isolated extraction and Skill bindings. The generic installer passed a shell syntax check. The live host used an isolated Python distribution, an archive from the verified commit, the repository systemd unit and a site-specific OpenResty configuration.

For routine maintenance, review failed publications, pending age, grant changes and disk capacity. Before upgrading, stage the proposed upstream revision and dependency pins in a separate environment, run the integration suite, verify all five tool schemas and compare active and archived records in a disposable vault. Change the configured executable and script only after the checks pass. Retain the previous compatible runtime until the upgraded reader and publisher have completed a successful cycle.
