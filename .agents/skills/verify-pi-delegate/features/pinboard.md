# Keep questions and resources in Activity

The agent pins a question or review resource so it stays above transcript scrollback. Users answer questions in normal chat; the agent closes pins after acting on the answer or resource.

## Sub-features

- `pin-question`: an open question remains visible until the agent has addressed the user's chat answer and closes it.
- `pin-resource`: a URL or path stays visible and can be copied from Activity.
- `pin-close`: the model closes addressed pins; the user has no dismiss action.
- `pin-branch`: session navigation restores that branch's pin state.
- `pin-housekeeping`: a hidden note rides on a user prompt only when a pin is untouched for 10 prompts, a blocking warning's child has moved on, or items predate the latest compaction; notes are at least 10 prompts and 15 minutes apart and never touch the system prompt.

## How to get to it (user POV)

- The agent calls `pinboard` with `op: "add"` to create a question or resource; open pins appear at the top of the above-editor Activity widget.
- **Ctrl+Shift+J** opens the full-screen Activity view. Its **2 Pins** tab lists all pins; **↑↓** selects one. Answer questions in normal chat; **Enter** or **C** copies a selected target. The Pins tab is read-only; the model owns close/remove.
- The agent uses `pinboard` with `view`, `update`, `close`, or `remove` to manage the same branch-local list. It closes a question only after it has used the user's answer.

## Driving it with tmux

Preconditions: the repo build passes; use the isolated fixture Pi/TUI from `test/terminal-smoke.ts`, never the developer's home.

- **Create a question:** `DELEGATE_FOCUSED_SMOKE=pinboard npm run smoke:tui` launches the real extension in regular and fullscreen modes and runs `/fixture-pinboard`; observe the question in the above-editor widget and save the `pinboard-widget` capture.
- **Keep it in compact mode:** the recipe sends Ctrl+Shift+K; observe the first question title still in the one-line widget and save `pinboard-compact`.
- **Open Pins:** the recipe runs `/fixture-activity`, opens **F5 Activity**, and selects **2 Pins**; observe the question and its detail in `pinboard-tab`.
- **Read-only Activity:** the recipe presses **Enter** and **D** on an open question. It remains open, no answer editor appears, and the tab says to answer in chat; save `pinboard-read-only`.
- **Answer and close:** the recipe leaves Activity, sends `Use the reviewed variant.` as a normal chat message, and the scripted model calls `pinboard.close` before replying `PIN-ANSWER-ACK`. The smoke asserts the actual model tool call and saves `pinboard-normal-chat-answer`.
- **Verify lifecycle:** the recipe calls `view`, asserts the same pin is `closed`, then reopens Pins and captures the closed row as `pinboard-closed`.
- **Verify housekeeping cadence:** the recipe pins a new question and sends `STALE-PROMPT-1` to `-11`. Requests 1–9 carry no note; request 10 carries exactly one, after the user's prompt, naming only that pin; request 11 carries no new one. No system prompt contains it, and `pinboard-housekeeping` shows it is hidden from the transcript. The 15-minute window and the warning and compaction triggers are covered by `test/maintenance.test.ts`.

## Gotchas

- Pin state follows the current session branch; verify the same branch when checking its lifecycle.
- The user answer remains in transcript history; the pin does not store a duplicate answer.
- The model must close a pin only after it has addressed the user's answer or resource.
- Fixture replies prove extension and TUI behavior, not model quality.
