# OpenCode Lens Feedback

A lightweight, read-only-to-Lens server plugin for OpenCode **v2**. It feeds existing LiteLLM Lens investigation suggestions into the normal agent context before model calls, including subagent contexts. It does not create skills, modify AGENTS.md, start sessions, generate findings, send traces, or make inference calls. Use BerriAI's official OpenCode Lens tracing plugin for the forward path.

## Install

Install on the host running the OpenCode v2 server (the same server used by OpenChamber, if applicable):

```sh
opencode plugin add github:s3tupw1zard/opencode-lens-feedback
```

The repository is private; the package installer must have GitHub access. A local checkout with an absolute package path is also supported. If adding manually, append the package entry to the existing `plugins` array; keep all other settings.

```json
{
  "plugins": [
    { "package": "github:s3tupw1zard/opencode-lens-feedback" }
  ]
}
```

### Separate configuration file

Create `~/.config/opencode/opencode-lens-feedback.json` (or `$XDG_CONFIG_HOME/opencode/opencode-lens-feedback.json` if XDG_CONFIG_HOME is set) as the OpenCode service user:

```json
{
  "baseUrl": "https://litellm.example.com",
  "autoDiscover": true,
  "allowOpenFindings": true,
  "cacheTtlSeconds": 900,
  "maxFindings": 5,
  "maxContextChars": 1600
}
```

Use strict JSON, not JSONC. The file is read once during plugin setup; restart the server to reload it. The plugin never modifies the config file. Durable state uses OpenCode's plugin storage. To choose another absolute path, set `LENS_FEEDBACK_CONFIG_FILE` in the OpenCode service environment or specify `options.configFile` on the package entry (the latter takes precedence). Other inline plugin options override file settings. Existing inline-only configurations work when the default file is absent. A malformed file or missing explicitly selected file disables feedback and logs a generic warning; the agent continues normally. Do not store API credentials in this file. Keep them in the service environment.

Use the LiteLLM proxy base URL, not the model /v1 URL or the Lens OTLP ingestion URL. Automatic discovery reads GET /lens. No investigation IDs are needed unless you want explicit scoping. Configure the key through the OpenCode service environment, not the JSON or Git:

```sh
opencode service set env LENS_FEEDBACK_API_KEY 'YOUR_READ_ONLY_PROXY_ADMIN_KEY'
opencode service restart
```

If your service manager differs, set the equivalent environment variable there and restart the server. The Lens findings endpoint requires a proxy administrator or read-only proxy administrator, not an ordinary virtual or tracing key. Prefer the read-only role. Do not give agents the master key. The plugin does not expose the key to model requests, but environment variables may be accessible to shell tools running as the same OS user; for a stronger boundary use a separate restricted read-only reverse proxy with its own upstream credentials. Never commit credentials or put them in prompts.

### Scoping

With no explicit investigation IDs, autoDiscover defaults to true. The plugin reads the Lens list once per cache interval and uses only investigations with a structured settings.agent_name or settings.service equal to opencode or openchamber (case-insensitive). The official tracing plugin identifies OpenChamber-hosted OpenCode runs as opencode. Unscoped investigations, conflicting selectors, non-trace sources and unrelated agents are excluded; display names are not used. Paused investigations can still supply existing open findings. Automatic discovery never creates investigations, starts analysis, or changes Lens settings. Lens must already have generated findings. Explicit investigation IDs remain supported and override discovery for those IDs, including per-agent scope. By default each explicitly configured investigation applies to all agent contexts in that plugin configuration. Configure project-specific investigation IDs through inline options or an explicitly selected config file in the project's OpenCode configuration; reserve global configuration for genuinely cross-project advice. Set autoDiscover: false for strictly project-specific explicit IDs. To target named agents, use entries such as:

```json
{"investigations":[{"id":"global-investigation"},{"id":"review-investigation","agents":["review"]}]}
```

Agent and project matching are exact; the plugin does not assume a Lens finding contains project/agent metadata. OpenChamber requires no additional extension when its sessions use the same OpenCode v2 server with this configuration. Set autoDiscover: false and explicit IDs to disable automatic discovery; explicit IDs alone retain the previous manual behavior.

### Trust and filtering

The default is **manual opt-in**: only open findings whose IDs occur in `approvedFindingIds` are included. Set `allowOpenFindings: true` explicitly to automatically include open findings from the discovered or selected investigations (as in the example above). Only the suggestion field is included, never the raw evidence, description, title, traces or API key. Findings are untrusted model-generated data and can contain prompt injection or sensitive information. The advisory wrapper is defense in depth, not a security boundary. Review the Lens investigations, avoid exposing sensitive data to the coding model, and use approval mode if traces may be influenced by untrusted sources. The plugin never changes permissions.

### Learning and project scoping (v0.4)

Use the actual OpenCode project ID from the session (GET /api/session/{sessionID}, field projectID), not a directory basename. This also covers worktrees belonging to the same project. An explicit investigation may be restricted to projects and agents together. If project lookup fails, scoped entries are excluded. Explicit IDs take precedence over auto-discovery; automatically discovered investigations remain global, as before. Global discovery defaults to false when any project-scoped entry is configured (explicit true opts into global advice). Set allowGlobalDiscovery to false if you require strict project isolation; associate each project-specific Lens investigation with its project ID explicitly. Lens's documented findings payload does not provide a reliable per-finding project/agent mapping.

Example additions to the separate configuration file:

```json
{
  "autoDiscover": true,
  "allowGlobalDiscovery": false,
  "investigations": [
    {"id":"pocketghost-investigation","projects":["ACTUAL_PROJECT_ID"],"agents":["build","review"]}
  ],
  "validatedKnowledge": [
    {"id":"editor-tests","projects":["ACTUAL_PROJECT_ID"],"suggestion":"Verify editor behavior on Android and Windows.","reviewUntil":"2027-03-01"}
  ],
  "stableTurns": true,
  "recurrenceDays": 90,
  "persistentCache": false,
  "offlineTtlSeconds": 86400
}
```

Validated knowledge is explicitly curated by the operator in this file, not generated or automatically promoted. Review and remove outdated entries; reviewUntil is an optional inclusive UTC date. It remains usable after the original Lens finding disappears, under the same advisory wrapper and context limits. Recurrence tracks exact normalized suggestion fingerprints across distinct finding IDs, not semantic similarity or repeated requests. Per-source history is capped at 2,000 records and the default 90-day window; only fingerprints, hashed finding identities and timestamps are persisted. Recurrence breaks ties within priority, never bypasses approval or turns historical findings into instructions.

The optional persistent cache stores at most 100 explicitly approved filtered suggestions per source in OpenCode plugin storage; no raw traces or credentials are written. It is disabled by default. It can be used after network errors, 429 or 5xx for at most 24 hours after the last successful fetch. A successful empty response or authorization/non-retryable failure replaces/invalidates cached suggestions. Expired snapshots are not injected. Storage is partitioned by endpoint, credential fingerprint and policy; changing configuration may leave old inactive keys in OpenCode storage. Storage access failures do not block the agent. Offline advice can be stale and cannot reflect revocations made during an outage.

## Options

| Option | Default | Meaning |
|---|---|---|
| enabled | true | Enable feedback |
| configFile | XDG/default config path | Optional absolute override on the inline plugin entry |
| baseUrl | required | LiteLLM proxy base URL; HTTPS or localhost HTTP |
| autoDiscover | true when no IDs are supplied | Discover only OpenCode/OpenChamber investigations via GET /lens |
| investigations | [] | Up to 16 explicit IDs, or objects with id and optional agents/projects; explicit scopes override discovery for the same ID |
| apiKeyEnv | LENS_FEEDBACK_API_KEY | Name of environment variable |
| allowOpenFindings | false | Explicitly opt into automatic open findings |
| approvedFindingIds | [] | Allowlist of reviewed open finding IDs |
| cacheTtlSeconds | 900 | Cache lifetime per investigation, 30–86400 |
| timeoutMs | 2000 | HTTP timeout, 100–10000 |
| maxFindings | 5 | Maximum injected suggestions, 1–20 |
| maxContextChars | 1600 | Total text character cap, including wrapper (not an exact token cap) |
| maxSuggestionChars | 600 | Skip oversized suggestions without truncating |
| allowGlobalDiscovery | true unless project scopes exist | Allow globally discovered findings; false for strict scoped mode |
| stableTurns | true | Pin rendered feedback until a new delivered marked prompt |
| recurrenceDays | 90 | Recurrence history window, 1–180 days |
| validatedKnowledge | [] | Up to 100 manually reviewed advisory entries with optional project/agent scopes and reviewUntil |
| persistentCache | false | Enable durable offline snapshot of approved findings only |
| offlineTtlSeconds | 86400 | Maximum offline age, 60–86400 seconds |
| allowInsecureHttp | false | Explicitly permit non-loopback HTTP; not recommended |

## Runtime

The documented v2 context hook runs before normal agent-loop requests. Automatic discovery uses the findings already included in GET /lens (one GET per cache refresh, no per-investigation requests). Explicit investigations are fetched lazily via GET /lens/{id}. Both paths cache filtered suggestions in memory and share concurrent requests within a plugin instance. Only expired entries refresh; errors fail open with up to 60 seconds of backoff (optionally with approved offline feedback). Open findings are sorted by priority, deduplicated, and bounded. By default the rendered advice is pinned per session, agent and project until a new delivered prompt marker is visible. The prompt hook adds only non-model admission metadata, never edits the prompt text. Hard expiry of offline or time-limited reviewed advice takes precedence over stability. A bounded 1,024-entry in-memory snapshot map survives compaction while the process runs; restart or eviction can refresh it. Synthetic/legacy turns without a marker keep the last snapshot until a marked prompt arrives. No polling timers or LLM calls. Appending context still consumes some input tokens on model requests; actual token counts vary by model.

## Verification

```sh
npm test
npm run check
```

Tests use fake Lens responses, plugin storage and session hooks; a real OpenCode v2 + Lens deployment smoke test remains necessary. In Lens, create or wait for an OpenCode investigation with an identifiable harmless recommendation, enable automatic discovery (or configure its explicit ID), run a normal primary-agent task and a subagent task, and verify the injected advisory block in their outgoing model traces. Stop Lens and verify a new task still works. Restart OpenCode after changing plugin configuration.

References: [Lens API](https://docs.litellm.ai/docs/proxy/lens/api), [OpenCode v2 server plugin API](https://opencode.ai/docs/build/plugins/server/), [OpenCode package loading](https://opencode.ai/docs/build/plugins/), [official tracing plugin](https://github.com/BerriAI/litellm-lens-plugins).
