/** Captures are JSON from cua-driver, not an exit status or diagnostic string. */
export function validCaptureOutput(output: string): boolean {
  try {
    const value = JSON.parse(output)
    if (!value || typeof value !== 'object' || value.isError || value.is_error || value.error || value.ok === false) {
      return false
    }
    return [value.image, value.screenshot, value.tree, value.tree_markdown,
      value.screenshot_png_b64, value.screenshot_file_path].some(item => typeof item === 'string' && item.trim().length > 0) ||
      (Array.isArray(value.images) && value.images.some((item: unknown) => typeof item === 'string' && item.trim().length > 0)) ||
      (Array.isArray(value.elements) && value.elements.length > 0)

  } catch {
    return false
  }
}
