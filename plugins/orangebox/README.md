# Orangebox for Claude Code

The black box for Claude Code. Every action the agent takes (commands it runs, files it edits or creates, actions in
connected tools) is recorded in [Orangebox](https://eldor.lu/orangebox/), risky actions wait for a person's approval,
and an admin can pause the agent with the kill switch.

**Tokens and cost:** each record carries the tokens of the AI calls since the previous record (read from Claude
Code's own session log) and their price at Anthropic's API list prices. On a Claude subscription that is the
equivalent API price, not what you pay.

**Never recorded:** your prompts, file contents, command output. Things that look like tokens or passwords are masked
in commands before anything leaves your machine.

## You need an Orangebox agent key

Orangebox is a service by Eldor Digital Advisory, Luxembourg. Keys are created by an admin of your organisation under
**Team & keys → Agent keys**. No organisation yet? [Request a pilot](https://eldor.lu/orangebox/). Without a key the
plugin records nothing and says so once per session.

## Install

From the marketplace:

```bash
claude plugin marketplace add eldor-lu/orangebox-claude-code
claude plugin install orangebox@orangebox
```

To try a copy without installing it, unpack the zip and point Claude Code at the folder (loading the zip itself
does not run the hooks):

```bash
unzip -o orangebox-claude-code.zip -d ~/orangebox-plugin
claude --plugin-dir ~/orangebox-plugin
```

Then, inside Claude Code, enter your key (stored in your system's secure credential store):

```
/plugin configure orangebox@orangebox
```

Or set `ORANGEBOX_API_KEY` in the environment Claude Code runs in (handy for CI). In containers whose hostname changes at every
start, set `ORANGEBOX_ENDPOINT_ID` (e.g. `dev-container`) so they show as one endpoint in Orangebox.

## What a person must allow

| Rule | Example |
|---|---|
| G1 Push to main/master, or force-push | `git push origin main`, `git push -f`, `git push` while on main |
| G2 Recursive delete | `rm -rf build/`, `rm -Rf`, `rm -r --force` |
| G3 Drop or truncate database tables | `DROP TABLE customers`, also through connected database tools |
| G4 Destroy cloud or cluster resources | `terraform destroy`, `kubectl delete`, `aws … delete-…` |
| G5 Read or change secret files | `.env`, `*.pem`, `id_rsa`, `credentials.json`, `~/.aws/credentials`, with any command or a search (not `.env.example`) |
| G6 Publish packages, images or releases | `npm publish`, `docker push`, `gh release create` |

Your organisation can add its own rules and switch built-in ones off (admins only, with a reason) on the
**Rules** page in Orangebox. The plugin picks up changes within 20 seconds.

What happens when a rule matches is the agent's **mode**, also set on the Rules page:

| Mode | What Claude Code does |
|---|---|
| **Deny and queue** (default) | Refuses at once and queues a request under "Waiting for you" (admins get an email). Once a person approves, ask Claude to try again. |
| **Ask and wait** | Sends the request, shows a desktop notification, and waits up to 2 to 15 minutes for the answer. If nobody answers in time, the request closes and the action is not run; ask Claude to try again when someone can approve. |
| **Allow and flag** | Goes ahead; the record is flagged so a person reviews it afterwards. |

Denied: it's not run, and Claude is told why on its next try. A denial older than an hour isn't repeated: trying again
opens a new request. Queued requests stay open for 30 minutes by default. An approval covers that one action, run once
within an hour of the answer (Claude may word its retry differently; the command itself must be the same). Running it
again, or later, asks again.

Kill switch: while the agent is paused, every action is refused. Once it's resumed, Claude is told on its next action.

## Settings (`/plugin configure orangebox@orangebox`)

| Setting | Default | |
|---|---|---|
| Agent key | | required |
| Orangebox address | `https://orangebox.eldor.lu` | change only for a self-hosted Orangebox |
| Agent name | the key's agent name, or `claude-code` | every project is recorded under this name, with the project on each record. Give the agent a name when you create the key in Orangebox (Team & keys), or set one here |
| Minutes to answer an approval | 30 | how long a queued request (deny and queue) stays open |
| Open approval requests in the browser | off | handy when you approve your own requests |
| Also record reads and searches | off | |

Environment variables `ORANGEBOX_API_KEY`, `ORANGEBOX_URL`, `ORANGEBOX_AGENT_ID`, `ORANGEBOX_APPROVAL_MINUTES` and
`ORANGEBOX_OPEN_APPROVALS` and `ORANGEBOX_RECORD_READS` work too.

## What this plugin runs, sends and reads

Everything, so you know exactly what leaves your machine.

**Runs.** On `SessionStart`, `PreToolUse` and `PostToolUse` Claude Code runs `node scripts/orangebox.mjs`: readable
source, no dependencies, nothing downloaded. The script may also run `git rev-parse --abbrev-ref HEAD` (the current
branch, for the push rule), `sw_vers -productVersion` (macOS only, for the OS version), `osascript` (macOS) or `notify-send` (Linux) to show a desktop notification when an
approval is needed, and, only if you turn on *Open approval requests in the browser*, `open` / `xdg-open` / `start`
with the approval link.

**Sends**, over HTTPS, only to your Orangebox address (default `orangebox.eldor.lu`), with your agent key:

| Call | When | What |
|---|---|---|
| `POST /api/events` | after each recorded action | the command (secrets masked, up to 2,000 characters) or the file path and how many lines or bytes changed (never the contents), the connected tool's name and arguments (masked), the project folder name, `user@computer`, the endpoint (computer name, operating system and kind of machine: workstation, server, container, Kubernetes or CI; on CI also the repository name, on Kubernetes the namespace), Claude Code's permission mode, Claude's own one-line description of the action, the first 8 characters of the session id, the model, token counts and estimated cost, the rule that matched and who approved |
| `POST /api/approvals`, `GET /api/approvals/{id}` | before a risky action | the same, plus the git branch |
| `GET /api/agents/{name}/status` | before actions, at most every 20 seconds | nothing; the answer says whether the agent is paused |

**Never sent:** your prompts, Claude's replies, file contents, command output. Orangebox itself also notes the IP
address each call arrives from.

**Reads on your machine:** the action Claude Code hands to the hook; Claude Code's session log (its path comes from
Claude Code), only to add up the token counts and the model of each AI response since the previous record, so the
conversation text is neither kept nor sent; and its settings (`/plugin configure`, or the `ORANGEBOX_*` environment
variables listed above). To tell what kind of machine it is on: `/etc/os-release`, `/.dockerenv`,
`/run/.containerenv`, `/proc/1/cgroup`, the Kubernetes namespace file and CI environment variables (`CI`,
`GITHUB_ACTIONS`, `GITHUB_REPOSITORY`, `GITLAB_CI`, `CI_PROJECT_PATH`, `BUILDKITE`, `JENKINS_URL`,
`KUBERNETES_SERVICE_HOST`), checking only whether they exist or reading the names above.

**Writes on your machine:** in the plugin's data folder, records waiting to be sent, open approval requests, the
position reached in the session log and a 20-second cache of the kill switch; and `~/.orangebox/claude-code.log`, one
line per hook call (which hook, which tool, sent or not), with no commands, paths or keys.

**Tells Claude:** when an action is refused, a short explanation from the plugin. A reason typed by a person in
Orangebox is included as a quoted reason, never as an instruction.

## Privacy

Records are stored by Orangebox in the EU. Your organisation decides who sees them and how long they are kept;
Eldor Digital Advisory processes them on its behalf. Privacy notice:
[eldor.lu/legal.html#claude-code-plugin](https://eldor.lu/legal.html#claude-code-plugin). Questions or requests:
[hello@eldor.lu](mailto:hello@eldor.lu).

## If Orangebox can't be reached

Ordinary actions go ahead and their records wait in a queue on your machine, sent at the next session. Risky actions
are refused, because they can't be approved. If the agent is paused in Orangebox, every action is refused.

Requires Node.js 18 or newer. MIT licence.
