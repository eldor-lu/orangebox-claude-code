<div align="center">

<img src="plugins/orangebox/.claude-plugin/icon.png" width="96" alt="Orangebox">

# Orangebox for Claude Code

**The black box for your AI coding agent.**<br>
Every action recorded · risky actions approved by a person · a kill switch when you need it

<br>

<img src="https://img.shields.io/badge/Claude_Code-plugin-D97757?style=for-the-badge&logo=claude&logoColor=white" alt="Claude Code plugin">
<img src="https://img.shields.io/badge/version-0.3.3-a94a22?style=for-the-badge" alt="Version 0.3.3">
<img src="https://img.shields.io/badge/Node.js-18%2B-5FA04E?style=for-the-badge&logo=nodedotjs&logoColor=white" alt="Node.js 18+">
<img src="https://img.shields.io/badge/licence-MIT-2e2520?style=for-the-badge" alt="MIT licence">
<br>
<img src="https://img.shields.io/badge/prompts-never_recorded-526a2d?style=for-the-badge" alt="Prompts never recorded">
<img src="https://img.shields.io/badge/hosted_in-the_EU-003399?style=for-the-badge" alt="Hosted in the EU">
<img src="https://img.shields.io/badge/made_in-Luxembourg-00A1DE?style=for-the-badge" alt="Made in Luxembourg">

<br><br>

[**Website**](https://eldor.lu/orangebox/#claude-code) · [**Request a pilot**](https://eldor.lu/orangebox/) · [**Settings & rules**](plugins/orangebox/README.md) · [**Contact**](mailto:hello@eldor.lu)

<br>

<img src="assets/approval.png" width="860" alt="A push to main waiting for a person's approval in Orangebox">

<sub>Claude Code wants to push to <code>main</code>. The CISO sees exactly what will run, why, and what happens if she says no.</sub>

</div>

<br>

## ✨ What it does

| | |
|:---:|---|
| 📼 | **Records every action:** the commands Claude Code runs, the files it edits or creates, actions in connected tools. Each with the project, who ran it and Claude's own one-line reason. |
| ✋ | **Stops risky actions** for a person: pushing to `main`, `rm -rf`, dropping tables, destroying cloud resources, touching `.env` and keys, publishing packages. Refused and queued, asked and waited for, or allowed and flagged: your choice, per agent. |
| 🧩 | **Your own rules** on top, set in Orangebox: e.g. "no deploys to production" or "hands off the payments code". |
| 🛑 | **Kill switch:** an admin pauses the agent in Orangebox and every action is refused until it is resumed. |
| 🖥️ | **Where it ran:** each laptop, server, container or CI runner shows up on the Endpoints page; the first action from a new one is flagged. |
| 💶 | **Tokens and cost** of the AI calls behind each action, at API list prices. |
| 📄 | **Audit-ready:** append-only records and a PDF report in one click, in Orangebox. |

## ⚡ Install

```bash
claude plugin marketplace add eldor-lu/orangebox-claude-code
claude plugin install orangebox@orangebox
```

Then, inside Claude Code, enter your Orangebox agent key (kept in your system's secure credential store):

```
/plugin configure orangebox@orangebox
```

> [!NOTE]
> You need an **Orangebox agent key**. An admin of your organisation creates it under **Team & keys → Agent keys**.
> No organisation yet? [Request a pilot](https://eldor.lu/orangebox/). Without a key the plugin records nothing.

## 🧭 How an approval works

```mermaid
flowchart LR
    A["Claude Code wants to run<br>git push origin main"] --> B{"Risky?"}
    B -- "no" --> C["Runs, and is recorded"]
    B -- "yes" --> M{"Agent's mode"}
    M -- "allow and flag" --> K["Runs, flagged<br>for review"]
    M -- "deny and queue /<br>ask and wait" --> D["Request in Orangebox<br>+ email + notification"]
    D --> E{"A person answers"}
    E -- "approve" --> F["Runs, recorded with<br>the approver's name"]
    E -- "deny" --> G["Not run. Claude is told why"]
    E -- "no answer yet" --> H["Queued: Claude gives the link, retry later.<br>Ask and wait: closes when the wait ends"]
```

## 🛡️ Built-in rules

On for every organisation. Admins can switch one off in Orangebox (**Rules**), with a reason that is logged, and add
their own rules alongside.

| Rule | What | Example |
|:---:|---|---|
| **G1** | Push to main/master, or force-push | `git push origin main` · `git push -f` |
| **G2** | Recursive delete | `rm -rf build/` · `rm -Rf` · `rm -r --force` |
| **G3** | Drop or truncate database tables | `DROP TABLE customers` |
| **G4** | Destroy cloud or cluster resources | `terraform destroy` · `kubectl delete` |
| **G5** | Read or change secret files | `.env` · `*.pem` · `id_rsa`, with any command or a search (not `.env.example`) |
| **G6** | Publish packages, images or releases | `npm publish` · `docker push` |

## 🔒 What is and isn't recorded

| ✅ Recorded | ❌ Never recorded |
|---|---|
| The action: command, file path, connected tool | Your prompts |
| The project and who ran Claude Code | File contents |
| Claude's one-line reason for the action | Command output |
| Who approved or denied, and why | Tokens and passwords (masked in commands) |
| Model, tokens and cost | |

If Orangebox can't be reached, ordinary work continues and records wait on your machine; risky actions are refused, because they can't be approved.

Orangebox records what the agent does. A command a person types themselves (with `!` in Claude Code, or in their own
terminal) is theirs, not the agent's, and is not recorded. When Orangebox refuses an action, Claude is told to give
the approval link and not to suggest running it by hand.

Every call the plugin makes, every file it reads or writes and every program it starts is listed in
[What this plugin runs, sends and reads](plugins/orangebox/README.md#what-this-plugin-runs-sends-and-reads).
Privacy notice: [eldor.lu/legal.html#claude-code-plugin](https://eldor.lu/legal.html#claude-code-plugin).

## 📦 Inside this repository

```
.claude-plugin/marketplace.json     the plugin marketplace (eldor-lu/orangebox-claude-code)
plugins/orangebox/
├── .claude-plugin/plugin.json      name, version, settings
├── hooks/hooks.json                SessionStart · PreToolUse · PostToolUse
├── scripts/orangebox.mjs           the recorder: no dependencies, Node 18+
└── README.md                       settings, rules and troubleshooting
```

<br>

<div align="center">

**Orangebox** by [Eldor Digital Advisory](https://eldor.lu) · Luxembourg 🇱🇺<br>
<sub>This plugin is MIT-licensed. The Orangebox service is not open source. Questions: <a href="mailto:hello@eldor.lu">hello@eldor.lu</a></sub>

</div>
