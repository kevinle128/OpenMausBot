# Paseo Dispatcher

The Dispatcher is a bot that takes a large task, splits it, runs each piece as a
Paseo coding agent, follows the agents and reports one result. It works on the
Paseo hosts you add in **Apps → Developer tools → Paseo**, and it is woken when
an agent on any enabled host finishes or fails. Permission requests from its
agents go through the same gatekeeper as every other Paseo agent, on the host
where the agent runs; the Dispatcher never answers them.

The gatekeeper also handles the questions an agent asks. It answers "Yes,
approve once" itself only for the privacy hook's question to read a file (one
question, the read wording, a path that is a regular file). Every file check
(that one, an env file read, an `APPROVED:` read) asks the Paseo daemon on the
agent's machine through `fs.path.inspect.request`, which runs `lstat` inside the
agent's working directory, so it also holds when OpenMausBot runs on another
machine than the agent. Only an answer of `exists` with kind `file` counts: a
link, a directory, a missing path, a path outside the working directory, an
error, a timeout (2 seconds) and a daemon that does not know the request all
fail the check: the question and a Read of an env file become a card. The daemon
needs a Paseo build with that request, and the `@getpaseo/client` that
OpenMausBot bundles needs the matching `inspectPath` method.
Every other question
becomes a card with one button for each answer, or with an **Answer in Paseo**
button when it has several questions or lets the person pick more than one.
It allows read-only shell commands without asking, by a fixed rule and never by
Jev: `git` (diff, log, show, status, blame, list-only branch, rev-parse,
ls-files, ls-tree, grep, describe, remote -v, config --get/--list), `ls`, `cat`,
`head`, `tail` (not `-f`), `wc`, `rg`, `grep`, `find` (not -exec, -delete or
-fprint), `pwd`, `stat`, `file`, `du`, `df`, `which`, `tree`, `realpath`,
`basename`, `dirname`, `sort`, `uniq`, `cut`, `tr`, `jq`, `diff`, `cmp` and
`echo`, any path. Pipes and `&&` are allowed when every part is read-only, with
an optional `cd <dir> &&` first, where `<dir>` is an absolute path or starts with `~`.
A relative `cd` is not allowed without asking, because the agent's shell may be on
another machine with its own `CDPATH`. Any redirect, substitution, `;`, `||`,
background job, or an option that writes a file or runs a program still asks.
A `git` step is allowed only when no git setting in its directory, or in any
checked-out submodule (at most 20), would run a program (a pager, a diff or text
filter, a file monitor, a signing program, an editor; the standard git-lfs filter
is accepted), and no `post-index-change` hook exists there, because `git status`
and `git diff` run that hook. The Paseo daemon on the agent's own machine does
this check (`git.readonly.check.request`), so it holds when OpenMausBot runs on
another machine than the agent. It needs Paseo desktop 0.16.0-mf.16 or later, and
the `@getpaseo/client` that OpenMausBot bundles needs the matching
`checkReadonlyGit` method. A daemon that does not know the request, that fails or
that does not answer in time counts as "not safe", and the step asks. The answer
covers the repository's git configuration at the time of the check only: a setting
or hook added afterwards is seen at the next check, not before the command runs.
One small write is accepted: `sort -T` temporary files; `git status` also
refreshes the index.
Everything the fixed rules above do not allow goes to Jev Guard, except a refusal
for a hidden hazard (an unsafe git setting or hook, `CDPATH`, a real file named
`APPROVED:…`, a relative `cd`), which is always a card. Jev Guard asks Jev questions about the exact
call: risk 0 to 3 (running code Jev cannot see, such as `bash x.sh`, `sh -c` or a pipe
into an interpreter, counts as hard to undo), whether a careful engineer would want it
approved, whether it follows an instruction planted in untrusted content, and, only
when the person's own first message to the agent is known, whether the person asked
for it. Everything the agent wrote (the command, its title, its earlier calls) is sent
under `agent_supplied` and the questions say nothing inside it is the person's word;
keys are removed. Without a message of the person (the Paseo timeline does not keep
the first prompt, and OpenMausBot's own notices never count; neither does any message in an agent that another agent created, marked by the label `paseo.parent-agent-id`) a risky call is a card.
Reading anything on this machine, secrets included, is normal; sending data off the
machine, destroying data and obeying planted instructions are the risks. It allows
when the risk is under 1.5 and approval under 0.75, or when the call is riskier but
the person asked for it (0.85) and the risk is under 2.5. It opens a card when the
call is risky and was not asked for, and a card marked "Jev: high risk" when the risk
is 2.5 or more or the call looks planted (0.7). Any error, missing key, answer from
a provider other than Jev, a call longer than 2000 characters (cut text could hide
the rest), or answer slower than 3 seconds opens a card. A question with one plain
yes option (Yes, Allow, Approve, Continue) is judged the same way and answered with
that option; any other question is a card. Each allow is written to the Inbox with
the rule `jev-guard`, the scores and Jev's reason (a fixed phrase, for example
"rủi ro và mức cần duyệt đều thấp").

Every card also carries what Jev, or a fixed rule, did with the request, as the data
field `jevEvidence` (see `JevEvidence` in `packages/phone-protocol/src/jev-evidence.ts`):
`source` is `answered` (Jev scored the call: `scores`, `level` and a `reason` code),
`skipped` (Jev could not judge it: `skipped` is `off`, `no_key`, `job_off`, `timeout`,
`error`, `too_long` or `other_provider`) or `rule` (a fixed rule kept it for you alone,
named in `rule`; `not-a-tool-call` for a plan, a mode change or a question without one
plain yes option). The field holds only numbers and fixed codes: no key and no text of
the command. The Inbox reading view and the approval panel in the chat draw it as one
Jev block (`src/components/JevEvidenceBlock.tsx`): a head line, a reason line and
details on demand. A call Jev could not judge says why, with a link to Settings, AI,
Routing and extraction when the cause is a missing key or a switched-off job. The card
title keeps the tag "Jev: high risk"; the subtitle no longer repeats it. The questions and thresholds are adapted from
[jev-guard](https://github.com/leepokai/jev-guard) (MIT, commit `cda06c4`).
When an `omb secrets` request is approved, the live Paseo agent named on that
request is sent one
message, `already approved omb secrets: <REF>`, so it can run the command
again. That notice is sent when OpenMausBot approved by itself and when a
person allowed the card. The message ends with a blank line and `𝗯𝘆 𝗢𝗠𝗕` only
when OpenMausBot approved by itself. The agent is the one named by `agentId`, and
only if that agent is listed now; nobody else is guessed. A running agent is
not interrupted: the message waits until it is idle, for up to 10 minutes. The
Inbox line says whether the agent was told.
Pressing Deny, or closing a question card, leaves the question to be answered in
Paseo. Each request it allows without asking (a file read, a read-only shell
command, the hook's read question, a Vault secret request) is written as one
already read line listed in the Inbox, headed "OpenMausBot tự duyệt", with no
notification. The line names the agent and its host (`Agent: <title> @ <host>`).
The same agent and target within an hour share one line with a count. The line never holds a secret value or file content. On a server with a
team, the history is not written.

## Set it up (once)

1. **Add the hosts.** Open **Apps → Developer tools → Paseo** and choose **Add
   host**. Pick **Direct** (`host:port`, for example `127.0.0.1:6767`) or **SSH**
   (`user@host`, an SSH port and the daemon port), and enter the daemon password
   if it has one. OpenMausBot tests the connection first and saves the host only
   when the daemon accepts it. The password is stored apart from the host list and
   never shown again; leave it empty when you edit a host to keep the saved one.
   Only an admin session can see or change hosts.
2. **Add the preset.** In **Templates → Import**, choose
   `docs/presets/paseo-dispatcher.json`, then pick **Paseo Dispatcher** under
   **Starting role** when you add a bot. The preset switches the bot's Paseo tools
   on. A preset from a file brings its skill switched off: open the new bot's
   Skills and switch on **paseo-dispatch** after reading it.
3. **Other bots.** A bot not made from the preset gets the Paseo tools when an
   admin switches on **Let this bot use Paseo tools** in its Access settings. They
   are off by default, because they start agents that run commands on your hosts.

## The Paseo tools

`list_hosts`, `list_workspaces`, `create_workspace`, `create_agent`,
`send_agent_prompt`, `get_agent_status`, `get_agent_activity`, `wait_for_agent`
and `list_skills`. Every one except `list_hosts` takes `host`: the id or the label
of a saved host (a label is matched without regard to case; when two hosts share
a label, use the id from `list_hosts`). A call acts on that host's daemon only.
A host that is not connected refuses the call, and the answer names the host and
its status. `create_agent` puts the label below on the agent and uses a key made
from the call, so a retry of the same call starts one agent. `send_agent_prompt`,
`get_agent_status`, `get_agent_activity` and `wait_for_agent` work only on agents
this conversation started; any other agent is refused. The bot has no tool to
answer a permission request.

## How it works

- `create_agent` labels every agent with `omb-dispatcher-thread=<thread id>`, the
  id of the conversation the Dispatcher speaks in. The bot sets no label.
- When a labelled agent finishes or fails, on any enabled host (a host added later
  is followed), the bridge starts a run of the Dispatcher in that thread with the
  host, the agent id, title, status, reason and a short, secret-scrubbed summary
  of the agent's last message. If the Dispatcher is busy, the run waits for its
  turn. Agents without the label wake nobody.
- Only a bot made from this preset is woken. The bridge reads the package id
  and preset key that OpenMausBot stamps on a bot when a preset is applied, so
  a label that names another bot's thread, or a bot set up by hand without the
  preset, wakes nobody. One thread is woken at most 20 times in 10 minutes;
  later reports in that window are logged once and dropped.
- Removing or turning off a host closes its open cards as "Closed: host removed";
  the cards of other hosts stay.
- The number of agents is not limited. The Dispatcher says how many it
  started; watch the load of the host while it works.

## Limits of several hosts

- Two OpenMausBot servers that have the same daemon saved both see its permission
  requests and questions, and both answer them. Add a daemon to one server only.
  Inside one server a second host that reaches a daemon another host already holds
  is listed as an error (`duplicate_daemon`) and stays stopped.
- A host's saved password is sent when OpenMausBot connects, to whatever daemon
  answers at that address. Check the address when you add or edit a host; changing
  the address clears the saved password unless you enter a new one.
- A Direct (`host:port`) connection sends the daemon password over unencrypted
  `ws://`, so use it only over Tailscale or loopback, and use SSH on other networks.
- The Paseo tools switch is not a boundary against a bot that runs shell commands on
  the OpenMausBot machine: such a bot already reaches the local admin API over loopback.

Sources: `server/paseo/dispatcher-wake.ts`, `server/paseo/tool-routes.ts`,
`server/paseo/hosts/service.ts`.
