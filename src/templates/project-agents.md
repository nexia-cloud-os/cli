# Nexia Project

- Project name: {{ projectName }}
- Project ID: `{{ projectId }}`
- Platform: {{ endpoint }}

## Workspace

Open the project root. Work only in the requested App repositories. Read each
target's nexia.json, relevant domain notes and any developer-owned AGENTS.md.
Keep App-specific workflows and custom UI. Older AGENTS.md or CLAUDE.md
may repeat platform guidance. Preserve local notes and flag conflicts.
Check Laravel and React lockfiles separately, installed public types and
target host support before using examples.
Never patch dependencies, import Core internals or access another App directly.

## Find the relevant contract

Use `nexia docs read <document-id>` for the task below. Run `nexia docs` for the latest index.
Reuse pages already read for this task. If a page is missing or the scope is
unclear, use `nexia docs search "topic"` or the [task index](https://developers.nexia.to/docs/getting-started-agent-assisted-development).
For Korean add `--locale ko`.

| Task | Document ID |
| --- | --- |
| Set up a project and choose an App | getting-started-ai-local-development |
| Choose a supported SDK version | app-sdk-overview |
| Reuse shared master data | app-sdk-core-data-access |
| Choose Agent, MCP, Signal or reporting features | building-apps-production-readiness |
| Declare a Resource, fieldSchema and search labels | building-apps-create-a-resource |
| Add a column or change stored data | building-apps-data-model-and-migrations |
| Check permissions and roles | architecture-permissions-and-roles |
| Expose a protected API | building-apps-add-api-and-authorization |
| Compose UI with Nx components and tokens | building-apps-app-design |
| Find UI properties or form bindings | app-sdk-frontend-host-contracts |
| Expose a business action to Agent and MCP | app-sdk-sdk-contracts |
| Schedule a Signal briefing | app-sdk-signal-topics |
| Choose a cross-App contract | building-apps-choose-cross-app-integration |
| Resolve another App’s record | platform-extensions-resource-references |
| React to a committed event | building-apps-handle-events-and-async-work |
| Queue or schedule work | building-apps-background-work |
| Handle large queries or transfers | building-apps-large-data-processing |
| Choose report fields and totals | app-sdk-governed-reports |
| Localize a feature | building-apps-localize-an-app |
| Observe the result in a sandbox | building-apps-test-an-app |
| Follow the existing release workflow | building-apps-release-an-app |

## Delivery and safety

- Reconnect with `nexia connect {{ projectId }}` from this root. Use the platform
  above for NEXIA_ENDPOINT on alternate hosts. The developer approves sign-in.
- Preserve tenant scope, permissions, personal notes, unrelated changes and locks.
  Reconcile uncertain writes before retrying. Never expose credentials or commit .nexia/.
- Follow the project's existing test and delivery procedures. Never commit,
  push, submit, publish, reset data or send messages without authorization.
