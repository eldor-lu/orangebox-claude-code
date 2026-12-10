# Orangebox for Claude Code

<img src="plugins/orangebox/.claude-plugin/icon.png" width="64" align="right" alt="">

**The black box for Claude Code.** Every action the agent takes is recorded in
[Orangebox](https://eldor.lu/orangebox/): commands it runs, files it edits or creates, actions in connected tools.
Risky actions wait for a person's approval, and an admin can stop the agent with a kill switch.

- **Records actions, never prompts.** No prompts, no file contents, no command output. Tokens and passwords are
  masked in commands before anything leaves your machine.
- **Asks a person before risky actions:** pushing to main or force-pushing, `rm -rf`, dropping database tables,
  destroying cloud resources, touching `.env` and key files, publishing packages.
- **Never blocks your session.** It waits up to a minute for a quick yes; otherwise Claude tells you the request is
  waiting, with the link.
- **Kill switch.** A paused agent's actions are refused until an admin resumes it.
- **Tokens and cost** of the AI calls behind each action, at API list prices.

## Install

```bash
claude plugin marketplace add eldor-lu/orangebox-claude-code
claude plugin install orangebox@orangebox
```

Then, inside Claude Code, enter your Orangebox agent key (kept in your system's secure credential store):

```
/plugin configure orangebox@orangebox
```

Requires Node.js 18 or newer.

## You need an Orangebox agent key

Orangebox is a service by Eldor Digital Advisory, Luxembourg, hosted in the EU. An admin of your organisation creates
keys under **Team & keys → Agent keys**. No organisation yet? [Request a pilot](https://eldor.lu/orangebox/).
Without a key the plugin records nothing.

Details, rules and settings: [plugins/orangebox/README.md](plugins/orangebox/README.md).

## Licence

This plugin is MIT-licensed. The Orangebox service itself is not open source.
Questions: [hello@eldor.lu](mailto:hello@eldor.lu).
