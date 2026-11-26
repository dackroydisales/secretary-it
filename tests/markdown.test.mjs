import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeDiscordMarkdown } from '../src/markdown.ts'

test('preserves single newlines for phone-authored text', () => {
  const source = 'First line\nSecond line'
  const result = normalizeDiscordMarkdown(source)
  assert.equal(result.markdown, source)
  assert.deepEqual(result.notices, [])
})

test('converts Discord-only underline, spoiler, and subtext without rewriting prose', () => {
  const result = normalizeDiscordMarkdown('__keep this__ ||visible text||\n-# small line')
  assert.equal(result.markdown, '<u>keep this</u> visible text\nsmall line')
  assert.equal(result.notices.length, 3)
})

test('expands Discord multiline quote syntax into Markdown blockquote lines', () => {
  const result = normalizeDiscordMarkdown('>>> first\nsecond\nthird')
  assert.equal(result.markdown, '> first\n> second\n> third')
  assert.equal(result.notices.length, 1)
})

test('normalizes subtext nested in a multiline quote', () => {
  const result = normalizeDiscordMarkdown('>>> -# small line\nnormal line')
  assert.equal(result.markdown, '> small line\n> normal line')
  assert.equal(result.notices.length, 2)
})

test('preserves unmatched backticks rather than stalling or rewriting nearby text', () => {
  const source = 'an unmatched ` then __underline__'
  const result = normalizeDiscordMarkdown(source)
  assert.equal(result.markdown, 'an unmatched ` then <u>underline</u>')
})

test('does not treat a mid-line subtext-like marker after inline code as a prefix', () => {
  const source = '`code` -# ordinary authored text'
  const result = normalizeDiscordMarkdown(source)
  assert.equal(result.markdown, source)
  assert.deepEqual(result.notices, [])
})

test('does not normalize markers inside inline code or fenced code blocks', () => {
  const source = [
    '`__inline__ ||code|| -# small`',
    '```md',
    '__fenced__ ||code||',
    '-# still code',
    '```',
  ].join('\n')
  const result = normalizeDiscordMarkdown(source)
  assert.equal(result.markdown, source)
  assert.deepEqual(result.notices, [])
})

test('keeps fenced code correctly quoted without rewriting its contents', () => {
  const result = normalizeDiscordMarkdown('>>> quoted\n```md\n__code__\n```\nafter')
  assert.equal(result.markdown, '> quoted\n> ```md\n> __code__\n> ```\n> after')
})
