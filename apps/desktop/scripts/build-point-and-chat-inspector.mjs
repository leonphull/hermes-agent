#!/usr/bin/env node
// Build-time only: the shipped app never needs clang or Xcode tools.
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { macosSysroot, xcrunClangArgv } from './macos-sysroot.mjs'

const script = fileURLToPath(import.meta.url)
const root = resolve(dirname(script), '..')

// `platform` and `sysroot` are injectable so tests can exercise the branches
// without redefining process.platform or shelling out to xcode-select.
export function buildPointAndChatInspector({
  source = resolve(root, '../..'),
  distDir = resolve(source, 'apps/desktop/dist'),
  platform = process.platform,
  sysroot,
} = {}) {
  if (platform !== 'darwin') return null
  const output = resolve(distDir, 'native/point-and-chat-inspector')
  // ld64 signs the Mach-O ad hoc with its output FILE NAME as the identifier, so a pid-suffixed
  // staging name made every build's bytes differ and the native-deps input never compared
  // equal. Stage under the final name inside a private directory instead.
  const stagingDir = `${output}.${process.pid}.tmp`
  const staging = join(stagingDir, basename(output))
  mkdirSync(stagingDir, { recursive: true })
  const sdk = sysroot === undefined ? macosSysroot() : sysroot
  try {
    execFileSync('xcrun', [
      ...xcrunClangArgv(sdk),
      '-arch', 'arm64', '-arch', 'x86_64', '-mmacosx-version-min=11.0',
      '-fobjc-arc', '-fblocks', '-O2', '-Wall', '-Wextra',
      '-framework', 'Cocoa', '-framework', 'ApplicationServices', '-weak_framework', 'ScreenCaptureKit',
      resolve(source, 'apps/desktop/electron/native/point-and-chat-inspector.m'), '-o', staging,
    ], { stdio: 'inherit', timeout: 120_000 })
    chmodSync(staging, 0o755)
    renameSync(staging, output)
    // electron-builder signs this Mach-O with the app; dist/** is already asarUnpack.
    console.log(`built ${output} (arm64 + x86_64)`)
    return output
  } finally {
    rmSync(stagingDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  const args = process.argv.slice(2)
  if (args.length && (args.length !== 2 || args[0] !== '--out-dir')) {
    throw new Error('Usage: build-point-and-chat-inspector.mjs [--out-dir PATH]')
  }
  buildPointAndChatInspector(args.length ? { distDir: resolve(args[1]) } : {})
}
