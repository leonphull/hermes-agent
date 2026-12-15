# Hermes Orbit — Live Desktop & Browser Control

Hermes Orbit is the always-reachable live desktop, voice, and on-screen HUD layer inside Hermes Desktop (`apps/desktop`). It combines a compact 5-state `<AgentOrb>` pill, a visible animated cursor for both desktop Computer Use and browser CDP actions, structured on-screen stage cards (narration, checklists, KPI dashboards, and bar graphics), local 0-LLM voice commands, and a hardware-grade emergency stop.

## 1. Quick Start & Setup

1. Open **Hermes Desktop → Settings → Hermes Orbit** (`?tab=orbit`).
2. Under **Shortcuts**, enable **Point and Chat**. Use **Open Orbit** to change the chord if another app or your window manager owns the default.
3. Press the chord, then click to capture around the pointer or drag to select a region. Press **Escape**, right-click, or press the chord again to cancel the picker. A capture opens in Orbit before you send anything.
4. Under **Speed & Voice**, choose voice/model speed, cursor speed, reply mode, and mic sensitivity. Use the mic control in Orbit for hands-free voice.

| Platform | Default chord | Point and Chat | Orbit HUD and overlays |
| --- | --- | --- | --- |
| macOS | `Option+Space` | Open **This Mac** to check Accessibility, Screen Recording and Microphone. Accessibility enables native element picking and Screen Recording enables capture. `⌘`-click / `⌘`-drag accumulates picks. | Top-center native pill. Click-through annotations and live cursors. |
| Windows | `Alt+Space` | Click or drag for a pixel crop; no native element metadata. Desktop capture does not require a separate Screen Recording or Accessibility grant. For voice, enable desktop microphone access in Windows **Privacy & security → Microphone**. | Top-center native pill; expansion restores the prior chat bounds. Click-through annotations and live cursors. |
| Linux (X11) | `Alt+Space` | Click or drag for a pixel crop. **This device** reports screen access when `DISPLAY` is available; microphone and accessibility status are unknown in Orbit. | Top-center native pill. The interactive HUD stays solid to preserve mouse input; annotation windows ask the window manager for click-through. |
| Linux (native Wayland) | `Alt+Space` if the compositor registers it | Requires the Global Shortcuts and ScreenCast desktop portals and PipeWire. Approve the shortcut if the portal asks, then share the screen when picking. Region picking supports one active display: when a screen cannot be matched reliably, Orbit opens without an attachment. Use X11/XWayland if you need multi-display picking. | The compositor owns placement, stacking and workspaces. Orbit changes visual state without a native top-center resize. Annotation placement and cursor display are compositor-dependent. |

Windows and Linux may reserve `Alt+Space` for a window menu. Pick an unused chord in **Open Orbit** if the shortcut is taken. Wayland Settings do not trigger a capture prompt or claim screen access; a portal can still deny or cancel an explicit capture. Only macOS shows **Open Accessibility settings**. The emergency stop is **`Esc × 2`** within 600 ms where the OS grants the global Escape binding; the HUD also has a Stop control. Native Wayland does not provide global physical pointer coordinates to Electron.

## 2. How the 5-State Orbit Works

| State | Width | Behavior |
| --- | --- | --- |
| `rest` | `36 px` | Minimal `<AgentOrb size={24} />` pill anchored near the top edge. Click to expand or use the platform shortcut to pick screen context. |
| `listening` | `158 px` | Live 3-bar audio level wave and transcript preview. |
| `working` | `204 px` | Active tool/step readout with immediate stop indicator. |
| `awaiting` | `204 px` | Highlighted amber border when waiting for user confirmation on a sensitive action. |
| `chat` | Platform/window dependent | Full HUD composer and Orbit controls. On macOS, the default is `620 × 480 px`. |

## 3. Voice Control & Local 0-LLM Commands

Click the mic inside Orbit for hands-free mode (or press **`⌘D`** on macOS). Simple control commands execute **locally in ~0 ms without an LLM roundtrip**:

- **Wake addressing**: Say **`Hey Hermes`**, **`Hey Orbit`**, or your active agent's name (e.g., **`Hey Alfred`**). In an office or multi-person room, side-talk and utterances addressed to other people stay filtered (`ignore_ambient`).
- **Switch model**: *"Wechsel auf Neon"* / *"Switch to Astra"* (`neon`, `astra`, `sol`, `opus`, `glm`, or `provider/model`).
- **Reasoning effort**: *"Reasoning extra high"* / *"Set reasoning to high"*.
- **Speed mode**: *"Geh auf Ultrafast"* / *"Switch to fast"*.
- **Reply mode**: *"Nur Text"* / *"Text und Sprache"* / *"Voice and text"*.
- **Controls**: *"Stopp"* / *"Pause"* / *"Weiter"* / *"Mach das noch mal"* / *"Independent review"* / *"Blende Karten aus"*.

## 4. On-Screen Stage Cards, Dashboards & Graphics

Instead of dumping long walls of text into a chat window, the agent can place opaque, click-through stage cards directly on screen via the `tour` tool (`action="card"`, `surface="app"`):

- **`variant: "say"`** (`480 px`) — Short 1–2 sentence status or answer with reduced-motion-safe type-on reveal.
- **`variant: "checklist"`** (`480 px`) — Up to 12 interactive progress rows (`{ text, checked }`).
- **`variant: "dashboard"`** (`560 px`) — Structured KPI `metrics` (max 6) and structured horizontal **`bars` graphics** (max 6, strictly schema-validated — no raw HTML injection).

```json
{
  "action": "card",
  "surface": "app",
  "card": {
    "type": "card",
    "x": 120,
    "y": 140,
    "title": "JRL Onyx — Marktpreis",
    "body": "Phullcutz liegt 24,01 € unter dem EU-Schnitt.",
    "variant": "dashboard",
    "bars": [
      { "label": "Phullcutz Sale", "value": 144.99, "max": 170, "display": "144,99 €", "tone": "positive" },
      { "label": "Idealo Bestpreis", "value": 139.90, "max": 170, "display": "139,90 €", "tone": "warning" },
      { "label": "EU-Schnitt", "value": 169.00, "max": 170, "display": "169,00 €", "tone": "neutral" }
    ],
    "metrics": [
      { "label": "Gap Idealo", "value": "+5,09 €", "tone": "warning" },
      { "label": "Unter EU-Ø", "value": "-24,01 €", "tone": "positive" },
      { "label": "Status", "value": "Aktiv", "tone": "positive" }
    ]
  }
}
```

## 5. Browser Action Cursor & Parallel Multi-Tab Safety

- **Visible Cursor Separation**: Desktop Computer Use writes receipts to `cua-pointer.json`, whereas local Chromium CDP actions (`tools/browser_snapshot_cdp.py`) write strictly to `browser-pointer.json` (`visual_only=True`). Browser visual markers never grant a Computer Use mouse-takeover grace window.
- **Scrolled Pages & Sticky Headers**: `CdpSnapshotSession` applies `Page.getLayoutMetrics` document scroll offsets before `DOM.getNodeForLocation` while dispatching mouse clicks in viewport coordinates, and retries one centered `scrollIntoView` when a sticky header occludes an edge-scrolled target. Real modal occlusions remain fail-closed.
- **Parallel Tabs**: `SnapshotRegistry` uses an internal `threading.RLock()` and scopes snapshots strictly per `(target_id, frame_id)` with monotonic unique snapshot IDs (`snap-<nonce>-<seq>`), preventing cross-tab reference collisions across concurrent tasks.
- **Sensitive Actions**: High-stakes labels (checkout, buy, send email, submit form, permanently delete) pause with `requires_confirmation=True` unless explicitly confirmed (`allow_sensitive=True`).
