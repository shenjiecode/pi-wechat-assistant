# FAQ and troubleshooting

English | [简体中文](https://github.com/shenjiecode/pi-wechat-assistant/blob/main/docs/faq.zh.md)

Start with `/wechat status` in the pi terminal UI: check bridge ownership, running state, and the last send result. Then locate the symptom below.

## `/wechat` is missing after installation

Run `pi list` in the system terminal to confirm the configured source, then reopen pi in the intended project. Check startup errors, the installed Node.js version against the Pi host's requirements, and whether the extension is disabled in Pi's package configuration. Avoid loading both npm and Git copies. See [quick start](https://github.com/shenjiecode/pi-wechat-assistant/blob/main/docs/quickstart.md) and [upgrade](https://github.com/shenjiecode/pi-wechat-assistant/blob/main/docs/upgrading.md).

## Login succeeded, but WeChat gets no reply

1. Confirm that the computer and pi session are still running and connected to the network.
2. Run `/wechat status` in pi. If credentials exist but the bridge is stopped, use `/wechat start`.
3. Send a fresh text message from the bound WeChat account. Other users' messages are not accepted.
4. If the message reaches pi but no AI response is produced, test a direct prompt in pi and inspect model/authentication errors. If pi produces a reply but WeChat receives nothing, inspect the last send result.

Saved login credentials do not guarantee unrestricted proactive sending. For persistent `ret=-2` failures, send a fresh WeChat message: saved AI text replies are retried automatically, but files and images need to be sent again. Reinstalling the extension does not refresh conversation activity. If login has expired, use `/wechat login --force` and scan again.

## The task finished but its result never arrived

WeChat can reject a bot reply; `ret=-2` alone does not establish a fixed conversation-expiry window. If the existing one-time fallback still returns `-2`, the extension saves the failed and unsent parts of AI text replies and model error notices. Successfully sent chunks are not replayed. Receipts, command replies, desktop input mirrors, images and files are outside this outbox. Normal sends need no extra action, and there is no new `/last` command. Successful persistence produces one combined “微信回复已暂存（发送被拒 ret=-2）” warning with recovery instructions, rather than separate transport, simulation and save warnings. A persistence failure reports failure without claiming the reply was saved.

Send any fresh message from the bound user, including `/status`. After refreshing send context, the bridge attempts the saved replies before handling the new input. A replay is labeled “【补发】” with the original save time. Another rejection retains the reply without a timed retry loop; replay failures do not consume the new input. Each activation sends at most 20 chunks and yields after about five seconds (an already-started request must still settle). Remaining chunks wait for another incoming message. The extension cannot guarantee a phone-side notification while WeChat refuses delivery.

The outbox is isolated by bot account and bound user. Stop, restart, same-account handoff and `/new` retain saved replies, without injecting old conversations into the new model context. After reconnecting, a fresh WeChat message is still required to trigger replay. Other accounts cannot receive these replies. Pi `/wechat status` and WeChat `/status` show pending counts.

To avoid duplicates, a replay timeout, crash during sending, or failure to checkpoint a successful send marks that reply as “送达待确认” (delivery uncertain) and suspends its automatic replay. Check the original Pi session and resend manually if needed; uncertainty does not prove non-delivery. Each account/user pair holds at most 100 replies and 4 MiB, without silently evicting older replies. Queue-full or disk-write errors are reported in Pi and do not guarantee that the new reply was saved. Corrupt or unreadable records prevent bridge startup rather than being overwritten with an empty queue.

## I only receive a receipt or a model error

A receipt confirms intake, not completion. Check the pi terminal for ongoing work or model/provider errors. See [model error notifications](https://github.com/shenjiecode/pi-wechat-assistant/blob/main/docs/model-errors.md) for how failures are reported. Turning off receipt notifications does not disable AI replies or error notices.

## Start a fresh conversation from WeChat

Send `/new` without arguments from the bound WeChat account. It creates a new session in the same project and restarts the bridge without another QR login. Auto-start can remain off. The new conversation has no previous messages; system and project instructions still apply, and Pi selects the model and settings as it normally does for a new session. The old session history remains available on disk.

The command refuses while Pi is busy or has queued input, or while the bridge has queued/submitted messages, downloads, or saved attachments awaiting instructions. Finish that work first, including sending instructions for pending attachments. Session selection and switching are not provided.

Wait for the success reply containing the new session ID before sending another task. The old bridge refuses additional messages it observes while replacement is pending; locally queued work is never moved to the new conversation. Messages delivered by WeChat after reconnection belong to the new session. A cancellation keeps the original session. If creation or bridge startup fails, the error does not confirm success; the new session may already exist. Check `/wechat status` in Pi and use `/wechat start` if needed. A Pi process exit or network failure can prevent the result reply from arriving.

## Another session owns the bridge

One bridge may own the shared local account state at a time. In the old session, run `/wechat stop`, then `/wechat start` in the new session; alternatively, follow the new session's takeover prompt. Cooperative handoff requires extension 0.4.4+ on both sides; older owners need a manual stop.

`/wechat config handoff auto` skips the confirmation for cooperative handoff in the interactive TUI. Headless sessions do not automatically take over, and sessions that are not the interactive TUI (RPC, JSON, print — bot chats, IDE panes, scripts) never show the takeover dialog either: stop the bridge in the owning session first. Handoff transfers the bridge, not the old conversation history, and does not cancel the old AI task. Do not manually delete a live session's lock to bypass ownership.

Exception for a genuinely dead session: if a handoff times out and the old session exited abnormally, its PID may have been reused by an unrelated process, so the lock can keep looking alive. Only after you have confirmed that no other pi session is running, delete `~/.pi/agent/wechat-assistant/session.lock` and run `/wechat start` again.

This setting applies to manual `/wechat start` as well as auto-start; saving it does not switch the bridge immediately. Enabling `/wechat config auto-start on` offers the recommended automatic handoff choice if it is not already enabled. You can also use `/wechat config` → handoff mode → Auto. See the [two-session tutorial](https://github.com/shenjiecode/pi-wechat-assistant/blob/main/docs/tutorial.md) for verification steps and the 30-second timeout behavior. `/wechat start!` is not supported.

## Desktop conversations are not mirrored

This is the default since 0.6.0. WeChat tasks still receive their own replies. Enable new desktop input/reply mirroring with `/wechat config bidirectional on` in pi. Existing explicit settings are preserved, and historical messages are not replayed.

## How do I change receipts or settings?

Use `/wechat config`, or `/wechat config ack off` to disable text/image receipt notifications. Custom text and image receipts are separate settings; blank content restores defaults. File-save results and errors remain visible.

Preferences are cached per process. Direct JSON edits or changes made by another pi process require reopening the affected session. Stopping and restarting only the bridge is insufficient. An edited reply template uses `/wechat prompt reload`. See [settings](https://github.com/shenjiecode/pi-wechat-assistant/blob/main/docs/settings.md) and [reply rules](https://github.com/shenjiecode/pi-wechat-assistant/blob/main/docs/wechat-source.md).

## Images or files do not behave as expected

| Symptom | Explanation / action |
| --- | --- |
| Image processing waits | Pure images are batched; send accompanying text or adjust `image-wait` in settings. |
| A received file does not start a task | File-only messages are saved and acknowledged. Send a text instruction next. |
| AI cannot send a file back | Start the bridge; use a file inside the active project and no larger than 50 MB. |
| Image download fails | Check the error and download limit in settings; the incoming-image limit is separate from the outgoing-file limit. |
| Desktop images show only a count | Desktop mirroring does not forward image data. Send the image from WeChat for model input. |
| Video does not work | Video is unsupported. |

## What do stop and logout do?

- WeChat `/stop` requests cancellation of the AI task.
- Pi `/wechat stop` stops this session's bridge, blocks new sends, and retains login credentials.
- Pi `/wechat logout` stops the bridge and clears local login/context/cursor state; it does not reset preferences or the custom reply template. Saved replies remain recoverable when the same bot account and user are bound again. To remove them, stop the bridge first, then back up or delete `~/.pi/agent/wechat-assistant/outbox/` (deletion cancels replay).

## What should I include in a bug report?

Use [issues](https://github.com/shenjiecode/pi-wechat-assistant/issues) in any language. Include extension/Pi/Node versions, OS, installation source, minimal steps, expected/actual behavior, and sanitized `/wechat status` output. `pi --version` is the host version; find the extension version in its installed `package.json`.

If more detail is needed, `PI_WECHAT_DEBUG=1` enables debugging when set before launching pi. Logs default to `~/.pi/agent/wechat-assistant/debug.log`; `PI_WECHAT_DEBUG_FILE` overrides the path. Logs may contain message content and local paths: redact them, tokens, account identifiers, and private data before sharing. Disable debugging afterwards. Vulnerabilities belong in [private reporting](https://github.com/shenjiecode/pi-wechat-assistant/security/advisories/new), not public logs.

[All documentation](https://github.com/shenjiecode/pi-wechat-assistant/blob/main/docs/README.md)
