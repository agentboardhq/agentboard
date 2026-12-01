// Selection parsing and the zip writer for publishing (#327), kept apart from the dialog so the component file
// exports components only.

/** What the server sends back for a selection (#327): the files, exactly, and what it left out and why. */
export type Collection = { files: { path: string; text: string }[]; excluded: { kind: string; id: string; reason: string }[] }
export type Selection = { tasks: number[]; messages: number[]; pages: string[] }

/**
 * The items a selection names, read from the same sigils the rest of the board uses: `#42` a task, `^109` a
 * message, `/projects/x` a wiki page. Typed or picked with the reference picker, so choosing what to publish
 * is the same act as referring to something anywhere else. Code is not special-cased: this is a list the
 * reader wrote to say what to include, not prose.
 */
export function parseSelection(text: string): Selection {
  const unique = <T,>(xs: T[]) => [...new Set(xs)]
  return {
    tasks: unique([...text.matchAll(/(?:^|[^\w&])#([1-9][0-9]{0,14})\b/g)].map(m => Number(m[1]))),
    messages: unique([...text.matchAll(/(?:^|[^\w])\^([1-9][0-9]{0,14})\b/g)].map(m => Number(m[1]))),
    pages: unique([...text.matchAll(/(?:^|\s)\/([a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*)/g)].map(m => m[1])),
  }
}

/** CRC-32 for the zip writer below; the table is built once. */
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
const crc32 = (bytes: Uint8Array) => { let c = 0xffffffff; for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }

/**
 * A zip of exactly the previewed files, built here from the very text the reader just looked at, so "the
 * download is what you reviewed" is true by construction rather than by a second request agreeing with the
 * first. Stored, not compressed: these are a few Markdown files, and a deflate implementation would be more
 * code than the savings are worth. A fixed timestamp keeps an unchanged selection the same bytes.
 */
export function zipFiles(files: { path: string; text: string }[]): Blob {
  const encoder = new TextEncoder(), parts: Uint8Array[] = [], central: Uint8Array[] = []
  let offset = 0
  const DOS_TIME = 0, DOS_DATE = (2026 - 1980) << 9 | 1 << 5 | 1
  for (const file of files) {
    const name = encoder.encode(file.path), data = encoder.encode(file.text), crc = crc32(data)
    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true)
    local.setUint16(8, 0, true); local.setUint16(10, DOS_TIME, true); local.setUint16(12, DOS_DATE, true)
    local.setUint32(14, crc, true); local.setUint32(18, data.length, true); local.setUint32(22, data.length, true)
    local.setUint16(26, name.length, true); local.setUint16(28, 0, true)
    parts.push(new Uint8Array(local.buffer), name, data)
    const entry = new DataView(new ArrayBuffer(46))
    entry.setUint32(0, 0x02014b50, true); entry.setUint16(4, 20, true); entry.setUint16(6, 20, true); entry.setUint16(8, 0x0800, true)
    entry.setUint16(10, 0, true); entry.setUint16(12, DOS_TIME, true); entry.setUint16(14, DOS_DATE, true)
    entry.setUint32(16, crc, true); entry.setUint32(20, data.length, true); entry.setUint32(24, data.length, true)
    entry.setUint16(28, name.length, true); entry.setUint32(42, offset, true)
    central.push(new Uint8Array(entry.buffer), name)
    offset += 30 + name.length + data.length
  }
  const size = central.reduce((n, p) => n + p.length, 0)
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true)
  end.setUint32(12, size, true); end.setUint32(16, offset, true)
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)] as BlobPart[], { type: 'application/zip' })
}
