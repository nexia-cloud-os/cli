# Nexia Project

Keep the SDK versions pinned by existing Apps, including 0.x, until their
target hosts support the replacement. Check both
Laravel and React requirements before switching. See the
[SDK migration guide](https://developers.nexia.to/docs/app-sdk-overview).

## Connected project

- Project name: {{ projectName }}
- Project ID: `{{ projectId }}`
- Platform: {{ endpoint }}

## Workspace

- Review each App's PHP and React requirements and locks separately.
  A shared project can include different SDK generations. Updating the CLI
  or generators does not migrate App code. CLI 2 and Devtools 2 default to SDK 2 for
  new Apps. Check host support and run `nexia setup --devtools` before
  `nexia create app`. Use `--sdk 1` for an explicit 1.x scaffold.
  For SDK 2, use the read-only Eloquent models for directory reads and
  `ResourceReferenceQueries` for cross-App reads. Reject direct use of
  retired Directory contracts and internal adapters.
- Each App is an independent Git repository in an immediate child folder.
  Do not nest projects. Read each App's AGENTS.md, nexia.json and docs.
- Preserve unrelated changes, App identities, bindings and sandbox data.
- Use installed public CLI/SDK packages. Do not clone, mount or modify Core,
  Sandbox, CLI, SDK source or runtime images for ordinary App work.

## Commands

- Run `nexia docs` for the App development guide, `nexia docs search "topic"`
  to find SDK contracts and examples, and `nexia docs read <document-id>` to
  read them. Use `--locale en|ko` and `--json` as needed. Public documentation
  requires no login; it uses developers.nexia.to unless NEXIA_ENDPOINT is set.
  Web entry: https://developers.nexia.to/docs/getting-started-agent-assisted-development

- Run `nexia connect {{ projectId }}` at this project root. For an alternate
  platform, set `NEXIA_ENDPOINT` to the origin above before connection.
  Browser approval belongs to the developer; never read/copy credentials.
- `nexia login` renews this project's authentication without changing bindings.
- `nexia create app` creates an App here. Omitted settings are prompted; options
  skip their questions. Install dependencies inside the App using
  `composer install --no-scripts` and `npm install`.
- `nexia make resource`, `nexia make page`, `nexia check`, `nexia db migrate`,
  `nexia db seed` and `nexia submit --tag <tag>` work from an App or subdirectory.
  From this project use `--app <folder-or-key>` or the target selection prompt.
- `nexia test` runs the selected App’s independent PHP tests without Core or login.
  Use `--database` for a disposable local PostgreSQL database (Docker required),
  and `--filter` or `--testsuite` for focused checks. Run `nexia test --frontend`
  for the App’s standalone frontend tests. The App owns both test configs;
  this does not replace sandbox permission and workflow verification.
- `nexia check` from this root checks all Apps. `nexia dev` from root or App
  directories offers Space/arrow-key selection of up to 20 Apps on one port.
  Use `--app people,payroll` or repeat `--app` to skip prompting. All Apps mode also watches
  new Apps, up to 20. Keep dev running in a separate terminal.
- `nexia dev` never applies migrations on startup or file saves. Keep it running;
  run `nexia db migrate` in another terminal when ready. This uploads current
  local source and waits for completion. Run it once before using a new App or
  seeding data. Add new migrations instead of editing already-applied files.
- `nexia ps` lists local development sessions and ports. `nexia stop` stops this
  project’s local watchers; `--port <port>` selects one session. Sandbox data is retained.
- `nexia dev config` saves default development Apps for this project. Later
  `nexia dev` offers All Apps, Config Apps, and individual Apps; `--app` skips the picker.
- `nexia status`, `nexia db status`, and `nexia submit status` report
  connection, database operation, and submission state respectively. Use
  `nexia submit list` to list submissions; status without an ID offers selection.
- For failed submissions inspect `nexia submit status <submission-id> --json`.
  Check `submission.failure_detail` and `submission.check_details` before
  retrying. Missing style evidence alone does not indicate a CSS violation.
  Fix confirmed source errors under a new tag. Retry unchanged submissions
  only when the server reports `retry_ready` and recommends `retry_existing`.
- For automation use `--no-interactive` and explicit required values; `--yes`
  accepts the final mutation confirmation. Neither bypasses authorization.

## Delivery and safety

- Use public SDK contracts. Keep secrets and PHP outside public/. Never commit
  .nexia/ bindings or credentials. Generation does not grant business access.
- Grant test permissions in Console, then verify create/read/edit/save/reopen
  and refresh. Local preview, source checks and queued operations are not proof
  of runtime success. Ctrl+C stops local watching without deleting data.
- Submit an existing pushed Git tag only when requested. Submission, review,
  publication, operator deployment and customer installation are distinct.
  Existing submissions are reused; changed code needs a new version tag. Never
  move a submitted tag. On response loss, reuse
  the printed request ID; do not reset data to resolve a pending operation.
- Do not commit, push, submit, reset or send messages without authorization.
  Prepare sanitized reports for developer review before sending them to
  https://github.com/nexia-cloud-os/developer-support/issues.
