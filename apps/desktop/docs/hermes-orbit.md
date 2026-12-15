# Hermes Orbit — Live Desktop & Browser Control

Hermes Orbit is the always-reachable live desktop, voice, and on-screen HUD layer inside Hermes Desktop (`apps/desktop`). It combines a compact 5-state `<AgentOrb>` pill, a visible animated cursor for both desktop Computer Use and browser CDP actions, structured on-screen stage cards (narration, checklists, KPI dashboards, and bar graphics), local 0-LLM voice commands, and a hardware-grade emergency stop.

## 1. Quick Start & Setup (macOS)

1. Open **Hermes Desktop → Settings → Hermes Orbit** (`?tab=orbit`).
2. Under **Shortcuts**:
   - Enable **Point and Chat**.
   - Set your **Open Orbit** global shortcut (default: `Option+Space`).
   - Note the built-in emergency stop: **`Esc × 2`** (double-tap Escape within 1 second halts active Computer Use immediately).
3. Under **Speed & Voice**:
   - **Voice / Model speed**: `Deliberate` (450 ms pause), `Balanced` (360 ms), `Fast` (260 ms), or `Ultrafast` (260 ms).
   - **Cursor speed**: `Deliberate` (480 ms), `Balanced` (260 ms), or `Fast` (90 ms).
   - **Reply mode**: `Auto`, `Text only`, or `Voice and text`.
   - **Mic sensitivity**: `Standard` (`1.0×`) or `Whisper` (`0.5×` local listening threshold for quiet speech without altering playback barge-in).
4. Under **This Mac**, verify the live macOS permission badges:
   - **Screen Recording** — required for visual screen inspection and overlays.
   - **Accessibility** — required for Point & Chat element picking and Computer Use input.
   - **Microphone** — required for hands-free voice (`⌘D`).

## 2. How the 5-State Orbit Works

| State | Width | Behavior |
| --- | --- | --- |
| `rest` | `36 px` | Minimal `<AgentOrb size={24} />` pill anchored near the top edge. Click or press `Option+Space` / `⌘D` to engage. |
| `listening` | `158 px` | Live 3-bar audio level wave and transcript preview. |
| `working` | `204 px` | Active tool/step readout with immediate stop indicator. |
| `awaiting` | `204 px` | Highlighted amber border when waiting for user confirmation on a sensitive action. |
| `chat` | `620 × 480 px` | Full compact HUD composer + live settings popover (Profile & Cursor speed). |

## 3. Voice Control & Local 0-LLM Commands

Press **`⌘D`** (or click the mic inside Orbit) for hands-free mode. Simple control commands execute **locally in ~0 ms without an LLM roundtrip**:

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
