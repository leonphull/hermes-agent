# Hermes Orbit: privacy and local data

This inventory covers Hermes Orbit, Point and Chat, and the Python Browser CDP / Computer Use paths they can invoke. The **client** and the **owning backend/profile** may be on different machines. A local picker or VAD does not make the entire turn local. Hermes does not promise zero retention.

## What is captured, sent, and retained

| Category | Processing and destinations | Local retention and cleanup |
| --- | --- | --- |
| Microphone audio and VAD | The Desktop client reads the mic when voice capture or monitoring is enabled. The level meter/VAD processes frames locally. Recording and barge-in can hold audio chunks, including a short pre-roll; speech segments can be sent for live, preview, or final speech-to-text (STT). A wake/addressing decision made from the transcript does **not** prevent earlier audio transmission to STT. | Renderer frames, chunks and recording blobs are working memory, not a feature-level audio archive. The backend upload route may stage an audio file and remove it in `finally`; crashes or custom STT commands can leave copies. Stop mic/voice monitoring when finished. Inspect the client and backend temp directories for specific files after an interrupted request. |
| Ambient Vision | When Always-on Orbit and the RAM Screen Buffer are on, Desktop samples the display with the frontmost window (primary display if unavailable). Stage 1 never makes a network request. Continuous Vision Model is off by default. If enabled, meaningful changed frames can be sent in the background to its endpoint. Full display pixels can include sensitive content; use a trusted endpoint. | Desktop holds the current frame and up to 10 changed keyframes for about 20 seconds, plus up to 30 model notes for five minutes. Frames and notes never go to disk or chat history. Stop, disable, lock or pause clears the in-memory context. The endpoint can retain received frames independently. Only the device-level settings survive restart. |
| Point and Chat / Computer Use screenshots | Point and Chat transfers a selected crop and any picked metadata from the local picker to Orbit. If submitted, the crop/metadata travels with the turn to its owner. Computer Use can return images and accessibility labels/tree text. These can enter an image-capable model's context or be sent to a configured auxiliary vision provider. | Dismiss unsent picks. Submitted attachments/results can persist in history. CUA can write `computer_use_*` images under `cache/images` and `elements_*.json` under `cache/computer_use` in the owning profile (legacy directories: `image_cache` and `computer_use_cache`). Each writer keeps a best-effort trail of up to 20 matching files; a count limit is not a time limit. Explicit screenshot output paths and downloaded artifacts are separate. |
| Browser snapshots and screenshots | A CDP snapshot can include URLs, accessibility names, and values. It is not a sanitizer. A browser can be local or hosted. Printed snapshots and action diffs are tool output; screenshots can become image tool results. The browser endpoint sees the pages/actions. | The ref registry and optional frame reuse cache are in memory for the browser call. A screenshot helper can also write a local image, and printed output or image results may survive in session history, traces, or exports. Delete any named image file and its history copy separately. |
| Transcripts and session history | Unsent drafts and preview transcripts are distinct from submitted voice/text. Submitted turns, attachments or references, assistant messages, and tool outputs can enter the owning profile's session store (`state.db` in the default SQLite backend) and can be resent in later model context. | There is no Orbit-specific time-to-live for submitted turns. Use `hermes -p <profile> sessions list` and `hermes -p <profile> sessions delete <id>` on the owning backend (omit `-p` for the default profile). Check exports, backups, logs, attachments and media separately. Deletion is not secure erase. |
| External model, STT and TTS requests | Depending on configuration, the client can send an audio blob directly to a speech provider or send/stream it via its Hermes backend. A local STT configuration applies only if that is the active route. The model can receive transcript text, relevant history, tool output and images. An external TTS service can receive response text when speech output is enabled. | Provider and proxy retention depends on the selected endpoint, account and service terms. Local cleanup does not delete provider data. Check each service and its retention/deletion options. |

The optional model accepts an OpenAI-compatible base URL (such as one ending in `/v1`) or a full `/chat/completions` URL. For an authenticated HTTPS endpoint, set `ORBIT_VISION_API_KEY` and `ORBIT_VISION_API_KEY_ORIGIN` (its exact scheme, host and port) in the Desktop process environment. Desktop sends a Bearer header only to that HTTPS origin and does not follow redirects.

## Local control files

Paths are relative to the effective `HERMES_HOME` for the controlling runtime. The existing Electron fence is **`cua-killswitch.json`**. Do not confuse it with the optional **`cua-safety.json`** policy input.

| File | Contents and retention |
| --- | --- |
| `cua-pointer.json` | Latest driver pointer receipt: coordinates when available, click flag, sequence, and expiry (`expiresAt`, 250 ms takeover grace), separate `visual_expires_at` (2.5 seconds) and optional action label. Replaced by a later receipt; expiry does not remove the file. |
| `browser-pointer.json` | Latest local headed browser visual marker. The 2.5-second visual expiry is cosmetic; **no** Desktop takeover grace. Replaced on the next applicable action. |
| `state/orbit-approvals.json` | Local approval ledger, private `0600` on POSIX; Windows uses the profile directory's ACLs. Contains challenge IDs, fingerprints, action binding, summary (including control label), timestamps, approver, and used flag. Approval is valid for at most 60 seconds; expiry is not file deletion. Expired records are pruned on a new challenge. No raw typed payload is stored by the ledger. A stable `state/orbit-approvals.lock` coordinates writers. |
| `cua-killswitch.json` | Existing Electron controller writes active/paused/stopped and a new generation. It can remain until reset. Browser ref actions recheck it at input dispatch; an already-delivered OS or CDP event cannot be retracted. |
| `cua-safety.json` | Optional trusted profile policy: `mode` (`ask`/`act`) and, if provided, `state` with a fresh nonempty `generation` and optional `reason`. A pause with `keyboard_takeover` or `user_input` requires resume and a fresh capture. The existing controller does not yet write this file for keyboard events. There is no timed cleanup. |

For local cleanup, first stop Orbit and all of the profile's writers. Use the actual profile path on the relevant machine. Do not remove fence files to resume a stopped active session.

```sh
: "${HERMES_HOME:?Set HERMES_HOME to the owning profile directory}"
rm -i -- "$HERMES_HOME/cua-pointer.json" "$HERMES_HOME/browser-pointer.json"
rm -i -- "$HERMES_HOME/state/orbit-approvals.json" "$HERMES_HOME/state/orbit-approvals.lock"
# Optional: remove stale policy/fence state only when the runtime is stopped and reset is intended.
rm -i -- "$HERMES_HOME/cua-safety.json" "$HERMES_HOME/cua-killswitch.json"
```

List and review exact CUA screenshot/tree filenames before deleting individual files. Also check custom screenshot paths, submitted-session copies, exports and backups. These steps remove local files, not provider copies.

## Host integration and limits

- A trusted host calls `record_human_approval(confirmation_id)` only after explicit user approval of that challenge. Python Workers and the host must use the same profile/ledger. Retry the original action with `confirmation_id`; `allow_sensitive=True` is not approval. There is no model-facing approval handler. This runtime change does not add an Electron approval dialog or a global keyboard-takeover listener.
- The host binds individual requests with `request_mode("ask")` or supplies the profile-wide mode in `cua-safety.json`. The Python action paths enforce it without prompting the model. Ask permits direct snapshot/capture reads; it refuses unrestricted `browser_exec` because its Python/CDP interface is not read-only. This runtime change does not wire a HUD toggle to that policy.
- The action checks use identifiable Browser CDP refs and Desktop CUA hotkeys and captured control labels. Unlabelled or misleading controls cannot reliably be classified by intent. This is not an OS sandbox for arbitrary same-user code, raw CDP, other connectors, or shell tools. Keep those capabilities out of sessions that require that stronger isolation.
