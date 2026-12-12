import { sha256 } from './canonicalize.js'

/** Session content has physical parts. The historical span format addresses
 * one virtual UTF-8 text stream. Preserve both coordinates without letting an
 * attachment or an embedded tool result inject text into that stream. */
export interface RootText {
  text: string
  parts: Array<{ index: number; start: number; end: number }>
  legacy: string
}

export function readRootText(content: readonly unknown[]): RootText {
  const parts: RootText['parts'] = []
  const texts: string[] = []
  let offset = 0
  for (const [index, value] of content.entries()) {
    const part = value as { type?: unknown; text?: unknown } | null
    if (part?.type !== 'text' || typeof part.text !== 'string') continue
    if (texts.length) offset++
    texts.push(part.text)
    const end = offset + Buffer.byteLength(part.text, 'utf8')
    parts.push({ index, start: offset, end })
    offset = end
  }
  return { parts, text: texts.join('\n'), legacy: texts.join('') }
}

export function rootLocatorDigest(root: RootText, session: string, seq: number, base: string, legacy = false): string {
  const fields: unknown[] = [session, seq, sha256(legacy ? root.legacy : root.text), base]
  if (!legacy && root.parts.length > 1) fields.push(root.parts)
  return sha256(`dsh.root-locator.v1\0${JSON.stringify(fields)}`)
}
