/** Keyboard shortcuts for voice never own keys typed into the composer. */
export function isOrbitComposerInput(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('textarea, [contenteditable="true"], input[type="text"]')) &&
    Boolean(target.closest('[data-slot="composer-root"]'))
}
