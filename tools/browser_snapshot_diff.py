"""Compact interactive AX snapshot, virtual ref IDs, fail-closed ref resolution, and Action-plus-Diff.

Clean-room Python CDP engine designed to be usable both directly from Hermes and inside the
``browser_harness`` subprocess (zero Hermes imports).

Registry lifetime is one browser_exec call (fresh harness interpreter). Snapshot and act
in the same call; refs never persist across calls. Use ``snapshot_id:e1`` to bind a ref
to its issuing snapshot; bare ordinals are call-local aliases and cannot be reused after retirement.

Key invariants:
- Deterministic virtual locator refs: ``e1``, ``e2``, ... for the main frame and ``f1e1``,
  ``f1e2``, ``f2e1``, ... for child iframes.
- Every snapshot is stamped with ``SnapshotIdentity(target_id, frame_id, document_generation, url)``.
- Taking a fresh snapshot invalidates snapshot-bound refs; navigation and remapped bare
  ordinals fail closed with ``StaleRefError`` rather than clicking the wrong element.
- Mutating actions (click/type/select) return a compact line-oriented diff of only the added,
  removed, changed, and focus-shifted elements instead of dumping the full page tree.
"""

from __future__ import annotations

import json
import re
import threading
from dataclasses import dataclass, replace
from typing import Any, Mapping, Optional, Sequence
from uuid import uuid4

INTERACTIVE_ROLES = frozenset((
    "button", "checkbox", "combobox", "gridcell", "link", "listbox", "menu", "menubar",
    "menuitem", "menuitemcheckbox", "menuitemradio", "option", "radio", "radiogroup",
    "scrollbar", "searchbox", "slider", "spinbutton", "switch", "tab", "tablist", "textbox", "treeitem",
))
STRUCTURAL_ROLES = frozenset((
    "alert", "alertdialog", "article", "banner", "cell", "columnheader", "complementary", "contentinfo",
    "dialog", "document", "form", "heading", "iframe", "img", "list", "listitem", "main",
    "navigation", "region", "row", "rowheader", "section", "status", "table", "tabpanel", "toolbar", "tooltip",
))
_TEXT_AGGREGATING_ROLES = frozenset((
    "alert", "cell", "columnheader", "gridcell", "heading", "listitem", "rowheader", "status", "tooltip",
))
SENSITIVE_ACTION_PATTERNS: tuple[str, ...] = (
    "auschecken",
    "checkout",
    "jetzt kaufen",
    "zahlungspflichtig bestellen",
    "place order",
    "send email",
    "absenden",
    "permanently delete",
    "endgültig löschen",
)

_BOOLEAN_STATE_PROPS: tuple[str, ...] = (
    "focused",
    "disabled",
    "expanded",
    "selected",
    "required",
    "readonly",
    "multiselectable",
    "modal",
)

_TRISTATE_PROPS: tuple[str, ...] = ("checked", "pressed", "invalid")

_WHITESPACE_RE = re.compile(r"\s+")
_REF_ID_RE = re.compile(r"^(?:f\d+)?e\d+$")


def match_sensitive_text(text: str) -> Optional[str]:
    """Advisory heuristic: return matched high-stakes label phrase, or None.

    This is a client-side safety heuristic to pause before obvious irreversible labels
    (checkout/buy/send/delete), not a cryptographic or trusted authorization boundary.
    """
    normalized = _WHITESPACE_RE.sub(" ", (text or "")).strip().lower()
    if not normalized:
        return None
    for pattern in SENSITIVE_ACTION_PATTERNS:
        if pattern in normalized:
            return pattern
    return None


def match_sensitive_action(node: CompactAXNode) -> Optional[str]:
    """Advisory heuristic matching high-stakes phrases against *node*'s AX label."""
    return match_sensitive_text(node.name or "")


class SnapshotRefError(LookupError):
    """Base error for virtual ref resolution failures."""


class StaleRefError(SnapshotRefError):
    """Raised when a ref belongs to an invalidated snapshot, different target/frame, or post-navigation page."""

    def __init__(
        self,
        ref_id: str,
        reason: str,
        *,
        expected_identity: Optional[SnapshotIdentity] = None,
        actual_identity: Optional[SnapshotIdentity] = None,
    ) -> None:
        self.ref_id = ref_id
        self.reason = reason
        self.expected_identity = expected_identity
        self.actual_identity = actual_identity
        super().__init__(
            f"Stale ref {ref_id!r}: {reason}. Re-snapshot the page before acting."
        )


class RefNotFoundError(SnapshotRefError):
    """Raised when a ref ID is not present in the active snapshot."""

    def __init__(self, ref_id: str, snapshot_id: str = "") -> None:
        self.ref_id = ref_id
        self.snapshot_id = snapshot_id
        suffix = f" in snapshot {snapshot_id!r}" if snapshot_id else ""
        super().__init__(
            f"Unknown ref {ref_id!r}{suffix}. Re-snapshot the page to list current refs."
        )


@dataclass(frozen=True)
class SnapshotIdentity:
    """Identity tuple that binds a snapshot's refs to a specific target, frame, and document generation."""

    target_id: str
    frame_id: str
    document_generation: int
    url: str = ""

    def scope_key(self) -> tuple[str, str]:
        return (self.target_id, self.frame_id)

    def to_dict(self) -> dict[str, Any]:
        return {
            "target_id": self.target_id,
            "frame_id": self.frame_id,
            "document_generation": self.document_generation,
            "url": self.url,
        }


@dataclass(frozen=True)
class CompactAXNode:
    """Single compact accessibility node with a deterministic virtual ref ID."""

    ref: str
    role: str
    name: str
    value: str
    states: tuple[str, ...]
    backend_node_id: Optional[int]
    frame_id: str
    frame_prefix: str
    ax_node_id: str
    depth: int = 0

    @property
    def is_focused(self) -> bool:
        return "focused" in self.states

    def stable_key(self) -> tuple[Any, ...]:
        """Identity key used to match the same element across consecutive snapshots."""
        if self.backend_node_id is not None:
            return ("dom", self.frame_id, self.backend_node_id)
        return ("ax", self.frame_id, self.ax_node_id, self.role, self.name)

    def format_line(self) -> str:
        parts = [f"[{self.ref}]", self.role]
        if self.name:
            parts.append(json.dumps(self.name, ensure_ascii=False))
        if self.value:
            parts.append(f"value={json.dumps(self.value, ensure_ascii=False)}")
        if self.states:
            parts.append(f"({', '.join(self.states)})")
        return " ".join(parts)

    def to_dict(self) -> dict[str, Any]:
        return {
            "ref": self.ref,
            "role": self.role,
            "name": self.name,
            "value": self.value,
            "states": list(self.states),
            "backend_node_id": self.backend_node_id,
            "frame_id": self.frame_id,
            "frame_prefix": self.frame_prefix,
            "ax_node_id": self.ax_node_id,
            "depth": self.depth,
        }


@dataclass(frozen=True)
class SnapshotDocument:
    """Immutable snapshot of a page/frame AX tree and its virtual ref lookup table."""

    snapshot_id: str
    identity: SnapshotIdentity
    interactive_only: bool
    nodes: tuple[CompactAXNode, ...]
    frame_prefixes: tuple[tuple[str, str], ...]
    focused_ref: Optional[str]
    frame_identities: tuple[tuple[str, str, str], ...] = ()
    skipped_frames: tuple[tuple[str, str], ...] = ()

    def get_ref(self, ref_id: str) -> Optional[CompactAXNode]:
        for node in self.nodes:
            if node.ref == ref_id:
                return node
        return None

    def ref_ids(self) -> frozenset[str]:
        return frozenset(node.ref for node in self.nodes)

    def qualified_ref(self, ref_id: str) -> str:
        """Return a snapshot-bound ``snapshot_id:ref`` identifier for fail-closed actions."""
        return f"{self.snapshot_id}:{ref_id}"

    def format_text(self) -> str:
        header = (
            f"@ snapshot={self.snapshot_id} target={self.identity.target_id} "
            f"frame={self.identity.frame_id} gen={self.identity.document_generation}"
        )
        if self.identity.url:
            header += f" url={self.identity.url}"
        if not self.nodes and not self.skipped_frames:
            return f"{header}\n(no interactive elements)" if self.interactive_only else f"{header}\n(empty)"
        lines = [header, *(node.format_line() for node in self.nodes)]
        lines.extend(f"# [frame {fid} unavailable: {reason}]" for fid, reason in self.skipped_frames)
        return "\n".join(lines)

    def to_dict(self) -> dict[str, Any]:
        return {
            "snapshot_id": self.snapshot_id,
            "identity": self.identity.to_dict(),
            "interactive_only": self.interactive_only,
            "node_count": len(self.nodes),
            "focused_ref": self.focused_ref,
            "frame_prefixes": dict(self.frame_prefixes),
            "frame_identities": self.frame_identities,
            "skipped_frames": dict(self.skipped_frames),
            "nodes": [node.to_dict() for node in self.nodes],
            "text": self.format_text(),
        }


@dataclass(frozen=True)
class DiffEntry:
    """One changed element between two snapshots."""

    ref: str
    before: CompactAXNode
    after: CompactAXNode
    changes: tuple[str, ...]

    def format_line(self) -> str:
        label = f" {json.dumps(self.after.name, ensure_ascii=False)}" if self.after.name else ""
        return f"~ [{self.ref}] {self.after.role}{label} {' '.join(self.changes)}"


@dataclass(frozen=True)
class SnapshotDiff:
    """Compact line-oriented diff between two snapshots."""

    before_id: str
    after_id: str
    before_identity: SnapshotIdentity
    after_identity: SnapshotIdentity
    navigated: bool
    added: tuple[CompactAXNode, ...]
    removed: tuple[CompactAXNode, ...]
    changed: tuple[DiffEntry, ...]
    focus_before: Optional[CompactAXNode]
    focus_after: Optional[CompactAXNode]
    changed_frames: tuple[str, ...] = ()

    def has_changes(self) -> bool:
        focus_changed = _focus_signature(self.focus_before) != _focus_signature(self.focus_after)
        return bool(self.navigated or self.added or self.removed or self.changed or focus_changed)

    def format_text(self) -> str:
        lines: list[str] = []
        if self.before_identity != self.after_identity:
            before, after = self.before_identity, self.after_identity
            if before.url == after.url and before.scope_key() == after.scope_key():
                lines.append(f"@ nav: document generation changed at {after.url or '<unknown>'} "
                             f"(gen {before.document_generation} -> {after.document_generation})")
            else:
                lines.append(f"@ nav: {before.url or '<unknown>'} -> {after.url or '<unknown>'} "
                             f"(gen {before.document_generation} -> {after.document_generation})")
        lines.extend(f"@ nav: document generation changed in frame {frame}" for frame in self.changed_frames)
        if _focus_signature(self.focus_before) != _focus_signature(self.focus_after):
            before_label = self.focus_before.format_line() if self.focus_before else "none"
            after_label = self.focus_after.format_line() if self.focus_after else "none"
            lines.append(f"* focus: {before_label} -> {after_label}")
        for node in self.removed:
            lines.append(f"- {node.format_line()}")
        for node in self.added:
            lines.append(f"+ {node.format_line()}")
        for entry in self.changed:
            lines.append(entry.format_line())
        if not lines:
            return "(no changes)"
        return "\n".join(lines)

    def to_dict(self) -> dict[str, Any]:
        return {
            "before_id": self.before_id,
            "after_id": self.after_id,
            "navigated": self.navigated,
            "has_changes": self.has_changes(),
            "added_count": len(self.added),
            "removed_count": len(self.removed),
            "changed_count": len(self.changed),
            "focus_before": self.focus_before.ref if self.focus_before else None,
            "focus_after": self.focus_after.ref if self.focus_after else None,
            "diff": self.format_text(),
        }


def _focus_signature(node: Optional[CompactAXNode]) -> Optional[tuple[Any, ...]]:
    return node.stable_key() if node is not None else None


def _clean_text(raw: Any, *, max_len: int = 120) -> str:
    if raw is None:
        return ""
    text = _WHITESPACE_RE.sub(" ", str(raw)).strip()
    if len(text) > max_len:
        return text[: max_len - 1] + "…"
    return text


def _ax_field(node: Mapping[str, Any], key: str) -> str:
    val = node.get(key)
    if isinstance(val, Mapping):
        return _clean_text(val.get("value"))
    return _clean_text(val)


def _extract_states(node: Mapping[str, Any]) -> tuple[str, ...]:
    props = node.get("properties")
    if not isinstance(props, Sequence):
        return ()
    states: list[str] = []
    for prop in props:
        if not isinstance(prop, Mapping):
            continue
        pname = str(prop.get("name") or "").strip().lower()
        val_obj = prop.get("value")
        pval = val_obj.get("value") if isinstance(val_obj, Mapping) else val_obj
        if pname in _BOOLEAN_STATE_PROPS and pval is True:
            states.append(pname)
        elif pname in _TRISTATE_PROPS:
            if pval is True or str(pval).lower() == "true":
                states.append(pname)
            elif str(pval).lower() == "mixed":
                states.append(f"{pname}=mixed")
    return tuple(sorted(set(states)))


def _parse_backend_node_id(raw: Any) -> Optional[int]:
    if isinstance(raw, bool) or raw is None:
        return None
    try:
        parsed = int(raw)
    except (TypeError, ValueError):
        return None
    return parsed if parsed > 0 else None


def _should_keep_node(role: str, name: str, value: str, states: tuple[str, ...], *, interactive_only: bool) -> bool:
    if not role or role in {"none", "presentation", "generic", "inlinetextbox", "statictext", "linebreak"}:
        return False
    if role in INTERACTIVE_ROLES:
        return True
    if "focused" in states:
        return True
    if interactive_only:
        return False
    if role in STRUCTURAL_ROLES:
        return bool(name or value or states)
    return False


def _compute_depths(raw_nodes: Sequence[Mapping[str, Any]]) -> dict[str, int]:
    children_by_id: dict[str, list[str]] = {}
    all_children: set[str] = set()
    node_ids: list[str] = []
    for raw in raw_nodes:
        nid = str(raw.get("nodeId") or "")
        if not nid:
            continue
        node_ids.append(nid)
        raw_children = raw.get("childIds") or ()
        child_ids = [str(c) for c in raw_children if c]
        children_by_id[nid] = child_ids
        all_children.update(child_ids)

    depths: dict[str, int] = {}
    roots = [nid for nid in node_ids if nid not in all_children] or node_ids[:1]
    stack: list[tuple[str, int]] = [(root, 0) for root in reversed(roots)]
    while stack:
        nid, depth = stack.pop()
        if nid in depths:
            continue
        depths[nid] = depth
        for child in reversed(children_by_id.get(nid, ())):
            if child not in depths:
                stack.append((child, depth + 1))
    return depths


def _descendant_static_text(
    node_id: str,
    nodes_by_id: Mapping[str, Mapping[str, Any]],
    *,
    max_depth: int = 4,
) -> str:
    parts: list[str] = []
    stack: list[tuple[str, int]] = [(node_id, 0)]
    seen: set[str] = set()
    while stack:
        nid, depth = stack.pop()
        if nid in seen or depth > max_depth:
            continue
        seen.add(nid)
        raw = nodes_by_id.get(nid)
        if raw is None or raw.get("ignored") is True:
            continue
        role = _ax_field(raw, "role").lower()
        if depth > 0 and role in {"statictext", "inlinetextbox"}:
            txt = _ax_field(raw, "name")
            if txt:
                parts.append(txt)
            continue
        for child in reversed(raw.get("childIds") or ()):
            if child:
                stack.append((str(child), depth + 1))
    return _clean_text(" ".join(parts))


def _collect_frame_nodes(
    raw_nodes: Sequence[Mapping[str, Any]],
    *,
    default_frame_id: str,
    main_frame_id: str,
    interactive_only: bool,
    frame_prefixes: dict[str, str],
    frame_counters: dict[str, int],
) -> list[CompactAXNode]:
    depths = _compute_depths(raw_nodes)
    nodes_by_id = (
        {str(raw.get("nodeId")): raw for raw in raw_nodes if raw.get("nodeId")}
        if not interactive_only
        else {}
    )
    collected: list[CompactAXNode] = []
    for raw in raw_nodes:
        if raw.get("ignored") is True:
            continue
        role = _ax_field(raw, "role").lower()
        name = _ax_field(raw, "name")
        if not interactive_only and not name and role in _TEXT_AGGREGATING_ROLES:
            nid = str(raw.get("nodeId") or "")
            if nid:
                name = _descendant_static_text(nid, nodes_by_id)
        value = _ax_field(raw, "value")
        states = _extract_states(raw)
        if not _should_keep_node(role, name, value, states, interactive_only=interactive_only):
            continue
        node_frame_id = str(raw.get("frameId") or default_frame_id or main_frame_id)
        if node_frame_id not in frame_prefixes:
            next_frame_num = sum(1 for prefix in frame_prefixes.values() if prefix) + 1
            frame_prefixes[node_frame_id] = f"f{next_frame_num}"
        prefix = frame_prefixes[node_frame_id]
        next_idx = frame_counters.get(prefix, 0) + 1
        frame_counters[prefix] = next_idx
        ref_id = f"{prefix}e{next_idx}"
        ax_id = str(raw.get("nodeId") or ref_id)
        collected.append(
            CompactAXNode(
                ref=ref_id,
                role=role,
                name=name,
                value=value,
                states=states,
                backend_node_id=_parse_backend_node_id(raw.get("backendDOMNodeId")),
                frame_id=node_frame_id,
                frame_prefix=prefix,
                ax_node_id=ax_id,
                depth=depths.get(ax_id, 0),
            )
        )
    return collected


def build_ax_snapshot(
    raw_nodes: Sequence[Mapping[str, Any]],
    *,
    target_id: str,
    frame_id: str,
    document_generation: int,
    url: str = "",
    interactive_only: bool = True,
    iframe_trees: Optional[Mapping[str, Sequence[Mapping[str, Any]]]] = None,
    snapshot_id: Optional[str] = None,
) -> SnapshotDocument:
    """Build a compact deterministic AX snapshot with virtual refs ``e1..`` and iframe ``f1e1..``."""
    identity = SnapshotIdentity(
        target_id=str(target_id),
        frame_id=str(frame_id),
        document_generation=int(document_generation),
        url=str(url or ""),
    )
    frame_prefixes: dict[str, str] = {identity.frame_id: ""}
    frame_counters: dict[str, int] = {}

    nodes = _collect_frame_nodes(
        raw_nodes,
        default_frame_id=identity.frame_id,
        main_frame_id=identity.frame_id,
        interactive_only=interactive_only,
        frame_prefixes=frame_prefixes,
        frame_counters=frame_counters,
    )

    if iframe_trees:
        for child_frame_id, child_nodes in iframe_trees.items():
            cid = str(child_frame_id)
            if cid not in frame_prefixes:
                next_frame_num = sum(1 for prefix in frame_prefixes.values() if prefix) + 1
                frame_prefixes[cid] = f"f{next_frame_num}"
            nodes.extend(
                _collect_frame_nodes(
                    child_nodes,
                    default_frame_id=cid,
                    main_frame_id=identity.frame_id,
                    interactive_only=interactive_only,
                    frame_prefixes=frame_prefixes,
                    frame_counters=frame_counters,
                )
            )

    focused_ref = next((n.ref for n in nodes if n.is_focused), None)
    resolved_id = snapshot_id or f"snap-{uuid4().hex}"
    return SnapshotDocument(
        snapshot_id=resolved_id,
        identity=identity,
        interactive_only=interactive_only,
        nodes=tuple(nodes),
        frame_prefixes=tuple(frame_prefixes.items()),
        focused_ref=focused_ref,
    )


def _node_changes(before: CompactAXNode, after: CompactAXNode) -> tuple[str, ...]:
    changes: list[str] = []
    if before.ref != after.ref:
        changes.append(f"ref={before.ref}->{after.ref} backendDOMNodeId={after.backend_node_id}")
    if before.role != after.role:
        changes.append(f"role={before.role}->{after.role}")
    if before.name != after.name:
        changes.append(
            f"name={json.dumps(before.name, ensure_ascii=False)}->{json.dumps(after.name, ensure_ascii=False)}"
        )
    if before.value != after.value:
        changes.append(
            f"value={json.dumps(before.value, ensure_ascii=False)}->{json.dumps(after.value, ensure_ascii=False)}"
        )
    added_states = sorted(set(after.states) - set(before.states))
    removed_states = sorted(set(before.states) - set(after.states))
    if added_states:
        changes.append(f"+({', '.join(added_states)})")
    if removed_states:
        changes.append(f"-({', '.join(removed_states)})")
    return tuple(changes)


def diff_snapshots(before: SnapshotDocument, after: SnapshotDocument) -> SnapshotDiff:
    """Compute a compact line-oriented diff between two snapshots."""
    before_by_key: dict[tuple[Any, ...], CompactAXNode] = {n.stable_key(): n for n in before.nodes}
    after_by_key: dict[tuple[Any, ...], CompactAXNode] = {n.stable_key(): n for n in after.nodes}

    removed = tuple(n for k, n in before_by_key.items() if k not in after_by_key)
    added = tuple(n for k, n in after_by_key.items() if k not in before_by_key)

    changed: list[DiffEntry] = []
    for key, after_node in after_by_key.items():
        before_node = before_by_key.get(key)
        if before_node is None:
            continue
        delta = _node_changes(before_node, after_node)
        if delta:
            changed.append(DiffEntry(ref=after_node.ref, before=before_node, after=after_node, changes=delta))

    before_frames = {frame: (target, loader) for target, frame, loader in before.frame_identities}
    changed_frames = tuple(frame for target, frame, loader in after.frame_identities
                           if frame != after.identity.frame_id and frame in before_frames
                           and before_frames[frame] != (target, loader))
    navigated = before.identity != after.identity or bool(changed_frames)
    focus_before = before.get_ref(before.focused_ref) if before.focused_ref else None
    focus_after = after.get_ref(after.focused_ref) if after.focused_ref else None

    return SnapshotDiff(
        before_id=before.snapshot_id,
        after_id=after.snapshot_id,
        before_identity=before.identity,
        after_identity=after.identity,
        navigated=navigated,
        added=added,
        removed=removed,
        changed=tuple(changed),
        focus_before=focus_before,
        focus_after=focus_after,
        changed_frames=changed_frames,
    )


class SnapshotRegistry:
    """Tracks active snapshots per ``(target_id, frame_id)`` and fails closed on stale refs."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._active: dict[tuple[str, str], SnapshotDocument] = {}
        self._retired_refs: dict[tuple[str, str], set[str]] = {}
        self._invalidation_reason: dict[tuple[str, str], str] = {}
        self._nonce = uuid4().hex
        self._snapshot_seq = 0

    def register(self, doc: SnapshotDocument) -> SnapshotDocument:
        """Issue a new snapshot ID; caller-supplied labels never authorize actions."""
        with self._lock:
            self._snapshot_seq += 1
            doc = replace(doc, snapshot_id=f"snap-{self._nonce}-{self._snapshot_seq}")
            scope = doc.identity.scope_key()
            if (prev := self._active.get(scope)) is not None:
                self._retire_aliases(scope, prev, doc)
            self._active[scope] = doc
            self._invalidation_reason.pop(scope, None)
            return doc

    def _retire_aliases(self, scope: tuple[str, str], prev: SnapshotDocument, doc: SnapshotDocument) -> None:
        retired = self._retired_refs.setdefault(scope, set())
        if prev.identity.document_generation != doc.identity.document_generation or prev.identity.url != doc.identity.url:
            retired.update(prev.ref_ids())
            return
        live = {node.ref: node.stable_key() for node in doc.nodes}
        before_frames = {frame: (target, loader) for target, frame, loader in prev.frame_identities}
        after_frames = {frame: (target, loader) for target, frame, loader in doc.frame_identities}
        retired.update(node.ref for node in prev.nodes
                       if live.get(node.ref) != node.stable_key()
                       or before_frames.get(node.frame_id) != after_frames.get(node.frame_id))

    def active(self, target_id: str, frame_id: str) -> Optional[SnapshotDocument]:
        with self._lock:
            return self._active.get((str(target_id), str(frame_id)))

    def invalidate(
        self,
        target_id: str,
        frame_id: Optional[str] = None,
        *,
        reason: str = "navigation",
    ) -> int:
        """Invalidate active snapshot(s) for *target_id* (and optional *frame_id*)."""
        with self._lock:
            tid = str(target_id)
            targets = [
                scope for scope in list(self._active)
                if scope[0] == tid and (frame_id is None or scope[1] == str(frame_id))
            ]
            for scope in targets:
                prev = self._active.pop(scope)
                self._retired_refs.setdefault(scope, set()).update(prev.ref_ids())
                self._invalidation_reason[scope] = reason
            return len(targets)

    def resolve_ref(
        self,
        ref_id: str,
        *,
        target_id: str,
        frame_id: str,
        document_generation: int,
        current_url: Optional[str] = None,
        snapshot_id: Optional[str] = None,
    ) -> CompactAXNode:
        """Resolve *ref_id* strictly against the active snapshot. Never falls back to stale refs."""
        with self._lock:
            return self._resolve_ref_unlocked(
                ref_id,
                target_id=target_id,
                frame_id=frame_id,
                document_generation=document_generation,
                current_url=current_url,
                snapshot_id=snapshot_id,
            )

    def _resolve_ref_unlocked(
        self,
        ref_id: str,
        *,
        target_id: str,
        frame_id: str,
        document_generation: int,
        current_url: Optional[str] = None,
        snapshot_id: Optional[str] = None,
    ) -> CompactAXNode:
        if isinstance(ref_id, str) and ":" in ref_id:
            issued_id, ref_id = ref_id.rsplit(":", 1)
            if snapshot_id is not None and snapshot_id != issued_id:
                raise StaleRefError(ref_id, "conflicting issuing snapshots")
            snapshot_id = issued_id
        if not isinstance(ref_id, str) or not _REF_ID_RE.fullmatch(ref_id):
            raise RefNotFoundError(str(ref_id))

        scope = (str(target_id), str(frame_id))
        actual_identity = SnapshotIdentity(
            target_id=scope[0],
            frame_id=scope[1],
            document_generation=int(document_generation),
            url=str(current_url or ""),
        )
        doc = self._active.get(scope)
        if doc is None:
            reason = self._invalidation_reason.get(scope) or "no active snapshot for target/frame"
            raise StaleRefError(ref_id, reason, actual_identity=actual_identity)

        if doc.identity.document_generation != actual_identity.document_generation:
            raise StaleRefError(
                ref_id,
                f"document generation changed ({doc.identity.document_generation} -> {actual_identity.document_generation})",
                expected_identity=doc.identity,
                actual_identity=actual_identity,
            )

        if current_url and doc.identity.url and current_url != doc.identity.url:
            raise StaleRefError(
                ref_id,
                f"page navigated ({doc.identity.url} -> {current_url})",
                expected_identity=doc.identity,
                actual_identity=actual_identity,
            )

        if snapshot_id is not None and snapshot_id != doc.snapshot_id:
            raise StaleRefError(ref_id, "issuing snapshot changed")
        retired = snapshot_id is None and ref_id in self._retired_refs.get(scope, ())
        node = doc.get_ref(ref_id)
        if retired:
            reason = ("ordinal remapped or retired; use current snapshot_id:ref" if node is not None
                      else f"ref was invalidated by newer snapshot {doc.snapshot_id}")
            raise StaleRefError(ref_id, reason, expected_identity=doc.identity, actual_identity=actual_identity)
        if node is not None:
            return node

        raise RefNotFoundError(ref_id, snapshot_id=doc.snapshot_id)
