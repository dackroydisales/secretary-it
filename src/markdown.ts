export type MarkdownNormalization = {
  markdown: string
  notices: string[]
}

function runLengthAt(value: string, index: number, character: string): number {
  let end = index
  while (value[end] === character) end += 1
  return end - index
}

function closingBacktick(value: string, start: number, length: number): number {
  for (let index = start; index < value.length; index += 1) {
    if (value[index] !== '`') continue
    const runLength = runLengthAt(value, index, '`')
    if (runLength === length) return index
    index += runLength - 1
  }
  return -1
}

function transformPlainSegment(value: string, changed: Set<string>): string {
  let output = ''
  let index = 0

  while (index < value.length) {
    if (value[index] === '`') {
      const ticks = runLengthAt(value, index, '`')
      const close = closingBacktick(value, index + ticks, ticks)
      if (close >= 0) {
        const end = close + ticks
        output += value.slice(index, end)
        index = end
        continue
      }
      output += value.slice(index, index + ticks)
      index += ticks
      continue
    }

    const nextTick = value.indexOf('`', index)
    const end = nextTick < 0 ? value.length : nextTick
    let plain = value.slice(index, end)

    const withUnderline = plain.replace(/__([^_\n][\s\S]*?)__/g, (_match, content: string) => {
      changed.add('underline')
      return `<u>${content}</u>`
    })
    if (withUnderline !== plain) plain = withUnderline

    const withSpoilers = plain.replace(/\|\|([\s\S]*?)\|\|/g, (_match, content: string) => {
      changed.add('spoiler')
      return content
    })
    if (withSpoilers !== plain) plain = withSpoilers

    if (index === 0) {
      const subtext = /^([ \t]*(?:>[ \t]*)*)-#[ \t]?/.exec(plain)
      if (subtext) {
        changed.add('subtext')
        plain = `${subtext[1]}${plain.slice(subtext[0].length)}`
      }
    }
    output += plain
    index = end
  }

  return output
}

function normalizeInlineMarkup(line: string, changed: Set<string>): string {
  return transformPlainSegment(line, changed)
}

export function normalizeDiscordMarkdown(source: string): MarkdownNormalization {
  const input = source.replace(/\r\n?/g, '\n')
  const lines = input.split('\n')
  const changed = new Set<string>()
  const output: string[] = []
  let quoteContinuation = false
  let fenceCharacter: '`' | '~' | null = null
  let fenceLength = 0

  for (const line of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    const quotedFenceStart = !fenceCharacter
      ? /^([ \t]*)>>>[ \t]?(`{3,}|~{3,})(.*)$/.exec(line)
      : null

    if (quotedFenceStart) {
      quoteContinuation = true
      changed.add('multiline quote')
      const marker = quotedFenceStart[2]
      output.push(`${quotedFenceStart[1]}> ${marker}${quotedFenceStart[3]}`)
      fenceCharacter = marker[0] as '`' | '~'
      fenceLength = marker.length
      continue
    }

    if (fenceCharacter) {
      output.push(quoteContinuation
        ? `${line.trim() ? '> ' : '>'}${line}`
        : line)
      if (fenceMatch) {
        const marker = fenceMatch[1]
        if (
          marker[0] === fenceCharacter
          && marker.length >= fenceLength
          && line.slice(fenceMatch[0].length).trim() === ''
        ) {
          fenceCharacter = null
          fenceLength = 0
        }
      }
      continue
    }

    if (fenceMatch) {
      output.push(quoteContinuation ? `${line.trim() ? '> ' : '>'}${line}` : line)
      fenceCharacter = fenceMatch[1][0] as '`' | '~'
      fenceLength = fenceMatch[1].length
      continue
    }

    let current = line
    const quoteStart = /^([ \t]*)>>>[ \t]?/.exec(current)
    if (quoteStart) {
      quoteContinuation = true
      changed.add('multiline quote')
      current = `${quoteStart[1]}> ${current.slice(quoteStart[0].length)}`
    } else if (quoteContinuation) {
      current = `${current.trim() ? '> ' : '>'}${current}`
    }

    output.push(normalizeInlineMarkup(current, changed))
  }

  const notices = [
    ...(changed.has('underline') ? ['Discord underline is stored as <u>…</u>.'] : []),
    ...(changed.has('spoiler') ? ['Spoiler markers are removed; enclosed text will be visible.'] : []),
    ...(changed.has('subtext') ? ['Discord subtext prefixes are removed.'] : []),
    ...(changed.has('multiline quote') ? ['The multiline quote prefix is expanded to Markdown blockquote lines.'] : []),
  ]
  return { markdown: output.join('\n'), notices }
}
