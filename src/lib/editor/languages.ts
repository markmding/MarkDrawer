// MARK#EZVE.COM
/**
 * Language selection for the 源码 surface.
 *
 * Two jobs:
 *  1. Pick a language for a text file by extension, including common suffixes
 *     that `@codemirror/language-data` does not know (`jsonc`, `env`, `conf`,
 *     `svelte`, …) and Windows batch, which has no CM mode at all.
 *  2. Build the Markdown source language with per-mark tokens, so `#`, `>`,
 *     `-`, `**`, `` ` `` and table pipes are distinguishable instead of sharing
 *     one flat "processing instruction" colour.
 */
import { Language, LanguageDescription, LanguageSupport } from '@codemirror/language'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { languages as baseLanguages } from '@codemirror/language-data'
import { styleTags, Tag } from '@lezer/highlight'
import { batchLanguage } from './batch-language'

const batchDescription = LanguageDescription.of({
  name: 'Batch',
  alias: ['bat', 'cmd', 'batch', 'dos', 'winbatch'],
  extensions: ['bat', 'cmd'],
  load: async () => new LanguageSupport(batchLanguage)
})

/** Every bundled language plus Batch, for fences and filename matching. */
export const sourceLanguages: LanguageDescription[] = [...baseLanguages, batchDescription]

/**
 * Extensions with no (or a misleading) entry in `language-data`. Keys are the
 * lowercase suffix; values are names accepted by `matchLanguageName`.
 */
const ALIASES: Record<string, string> = {
  jsonc: 'JSON',
  json5: 'JSON',
  env: 'Properties files',
  conf: 'Properties files',
  cfg: 'Properties files',
  properties: 'Properties files',
  ini: 'Properties files',
  h: 'C',
  hxx: 'C++',
  hpp: 'C++',
  hh: 'C++',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  mts: 'TypeScript',
  cts: 'TypeScript',
  kt: 'Kotlin',
  kts: 'Kotlin',
  gradle: 'Groovy',
  svelte: 'HTML',
  astro: 'HTML',
  proto: 'ProtoBuf',
  svg: 'XML',
  gql: 'GraphQL'
}

/** Picks the language description for a file name, honouring `ALIASES`. */
export function matchLanguage(filename: string): LanguageDescription | null {
  const base = filename.replace(/\\/g, '/').split('/').pop() ?? filename
  const dot = base.lastIndexOf('.')
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
  const alias = ext ? ALIASES[ext] : undefined
  if (alias) {
    const named = LanguageDescription.matchLanguageName(sourceLanguages, alias, true)
    if (named) return named
  }
  return LanguageDescription.matchFilename(sourceLanguages, base)
}

/**
 * Mark-specific tags. They exist so the highlight style can give every
 * Markdown mark its own colour; without them the parser reports all of them as
 * `processingInstruction` (one colour for `#`, `**`, `>`, `` ` `` and `|`).
 */
export const mdHeaderMark = Tag.define()
export const mdQuoteMark = Tag.define()
export const mdListMark = Tag.define()
export const mdEmphasisMark = Tag.define()
export const mdCodeMark = Tag.define()
export const mdLinkMark = Tag.define()
export const mdTableMark = Tag.define()

const mdMarkStyles = styleTags({
  HeaderMark: mdHeaderMark,
  QuoteMark: mdQuoteMark,
  ListMark: mdListMark,
  EmphasisMark: mdEmphasisMark,
  CodeMark: mdCodeMark,
  LinkMark: mdLinkMark,
  TableDelimiter: mdTableMark
})

/**
 * `Language.parser` is typed as the plain `Parser`, but Markdown's parser is a
 * `MarkdownParser` (an `LRParser`) whose `configure` exists and preserves the
 * subclass, which `markdown()` validates with `instanceof`. Narrow the type
 * instead of casting the result to `LRLanguage` — `markdownLanguage` is a
 * `Language`, so it has no `.configure` of its own.
 */
const configurableMarkdown = markdownLanguage.parser as typeof markdownLanguage.parser & {
  configure(spec: { props: ReturnType<typeof styleTags>[] }): typeof markdownLanguage.parser
}

/**
 * Markdown source language: the standard parser with the per-mark styles above
 * layered on. Fenced blocks reuse the same language table, so ```bat, ```py and
 * friends are highlighted inside a note.
 */
export const markdownSource: LanguageSupport = markdown({
  base: new Language(
    markdownLanguage.data,
    configurableMarkdown.configure({ props: [mdMarkStyles] }),
    [],
    'markdown'
  ),
  codeLanguages: sourceLanguages
})
