# OpenCode Lens Feedback

A minimal, read-only server plugin for OpenCode **v2**. It feeds existing LiteLLM Lens investigation suggestions into the normal agent context before model calls, including subagent contexts. It does not create skills, modify AGENTS.md, start sessions, generate findings, send traces, or make inference calls. Use BerriAI's official OpenCode Lens tracing plugin for the forward path.

## Install

Clone this private repository onto the host running the OpenCode server (the same server used by OpenChamber, if applicable):

```sh
git clone https://github.com/s3tupw1zard/opencode-lens-feedback.git ~/opencode-lens-feedback
```

Use the absolute directory path in your existing OpenCode v2 configuration (append to the existing plugins array, not replace it):

```jsonc
{
  "plugins": [
    {
      "package": "/home/YOUR_USER/opencode-lens-feedback",
      "options": {
        "baseUrl": "https://litellm.example.com",
        "investigations": ["YOUR_LENS_INVESTIGATION_ID"],
        "allowOpenFindings": true,
        "cacheTtlSeconds": 900,
        "maxFindings": 5,
        "maxContextChars": 1600
      }
    }
  ]
}
```

Use the LiteLLM proxy base URL, not the model /v1 URL or the Lens OTLP ingestion URL. Obtain investigation IDs in Lens or from GET /lens. Configure the key through the OpenCode service environment, not the JSON or Git:

```sh
opencode service set env LENS_FEEDBACK_API_KEY 'YOUR_READ_ONLY_PROXY_ADMIN_KEY'
opencode service restart
```

If your service manager differs, set the equivalent environment variable there and restart the server. The Lens findings endpoint requires a proxy administrator or read-only proxy administrator, not an ordinary virtual or tracing key. Prefer the read-only role. Do not give agents the master key. The plugin does not expose the key to model requests, but environment variables may be accessible to shell tools running as the same OS user; for a stronger boundary use a separate restricted read-only reverse proxy with its own upstream credentials. Never commit credentials or put them in prompts.

### Scoping

By default each configured investigation applies to all agent contexts in that plugin configuration. Configure project-specific investigation IDs in the project's OpenCode configuration; reserve global configuration for genuinely cross-project advice. To target named agents, use entries such as:

```json
{"investigations":[{"id":"global-investigation"},{"id":"review-investigation","agents":["review"]}]}
```

Agent matching is exact; the plugin does not assume a Lens finding contains project/agent metadata. OpenChamber requires no additional extension when its sessions use the same OpenCode v2 server with this configuration. It does not automatically discover investigations.

### Trust and filtering

The default is **manual opt-in**: only open findings whose IDs occur in `approvedFindingIds` are included. Set `allowOpenFindings: true` explicitly to automatically include open findings from the selected investigations (as in the example above). Only the suggestion field is included, never the raw evidence, description, title, traces or API key. Findings are untrusted model-generated data and can contain prompt injection or sensitive information. The advisory wrapper is defense in depth, not a security boundary. Review the Lens investigations, avoid exposing sensitive data to the coding model, and use approval mode if traces may be influenced by untrusted sources. The plugin never changes permissions.

## Options

| Option | Default | Meaning |
|---|---|---|
| enabled | true | Enable feedback |
| baseUrl | required | LiteLLM proxy base URL; HTTPS or localhost HTTP |
| investigations | required | 1–16 investigation IDs, or objects with id and optional agents |
| apiKeyEnv | LENS_FEEDBACK_API_KEY | Name of environment variable |
| allowOpenFindings | false | Explicitly opt into automatic open findings |
| approvedFindingIds | [] | Allowlist of reviewed open finding IDs |
| cacheTtlSeconds | 900 | Cache lifetime per investigation, 30–86400 |
| timeoutMs | 2000 | HTTP timeout, 100–10000 |
| maxFindings | 5 | Maximum injected suggestions, 1–20 |
| maxContextChars | 1600 | Total text character cap, including wrapper (not an exact token cap) |
| maxSuggestionChars | 600 | Skip oversized suggestions without truncating |
| allowInsecureHttp | false | Explicitly permit non-loopback HTTP; not recommended |

## Runtime

The documented v2 context hook runs before normal agent-loop requests. Each investigation is fetched lazily via GET /lens/{id}, cached in memory, and shared across concurrent calls within a plugin instance. Only expired entries refresh; errors fail open with up to 60 seconds of backoff. Open findings are sorted by priority, deduplicated, and bounded. Advice may change on cache refresh, including during a long turn; there is no chat-history or config mutation. No polling timers or LLM calls. Appending context still consumes some input tokens on model requests; actual token counts vary by model.

## Verification

```sh
npm test
npm run check
```

Tests use a fake Lens server response and a fake context hook; a real OpenCode v2 + Lens deployment smoke test remains necessary. In Lens, create an investigation with an identifiable harmless recommendation, configure the ID, run a normal primary-agent task and a subagent task, and verify the injected advisory block in their outgoing model traces. Stop Lens and verify a new task still works. Restart OpenCode after changing plugin configuration.

References: [Lens API](https://docs.litellm.ai/docs/proxy/lens/api), [OpenCode v2 server plugin API](https://opencode.ai/docs/build/plugins/server/), [OpenCode package loading](https://opencode.ai/docs/build/plugins/), [official tracing plugin](https://github.com/BerriAI/litellm-lens-plugins).
