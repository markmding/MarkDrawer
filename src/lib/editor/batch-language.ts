// MARK#EZVE.COM
/**
 * Windows batch (`*.bat` / `*.cmd`) highlighting.
 *
 * `@codemirror/language-data` has no Batch mode, so these files used to render
 * as flat text. The tokenizer is deliberately small: commands, `%VAR%`/`!VAR!`,
 * quoted strings, `:labels`, numbers and redirection operators are enough to
 * make a script readable, and anything unknown falls through as plain text.
 */
import { StreamLanguage } from '@codemirror/language'

const KEYWORDS =
  /^(?:if|else|exist|defined|not|errorlevel|goto|call|set|setlocal|endlocal|for|in|do|shift|echo|rem|exit|start|cd|chdir|pushd|popd|del|erase|copy|move|mkdir|md|rmdir|rd|type|find|findstr|dir|cls|pause|title|color|timeout|ping|taskkill|schtasks|reg|sc|net|whoami|ver|vol|attrib|xcopy|robocopy|where|choice|assoc|ftype|path|mode|prompt|verify)$/i

const batch = StreamLanguage.define<{ }>({
  name: 'batch',
  startState: () => ({}),
  token(stream) {
    // `rem` and `::` comments run to the end of the line. `rem` may be indented
    // and is only a comment when it is the first word of the line.
    if (stream.sol() && stream.match(/^\s*(?:rem(?:\s|$)|::)/i)) {
      stream.skipToEnd()
      return 'comment'
    }
    if (stream.eatSpace()) return null
    // A `rem` after `&` is still a comment to cmd.exe.
    if (stream.match(/^rem(?:\s|$)/i)) {
      stream.skipToEnd()
      return 'comment'
    }
    if (stream.match(/^:[\w.\-]+/)) return 'labelName'
    if (stream.match(/^%[^%\r\n]+%/) || stream.match(/^![^!\r\n]+!/)) return 'variableName'
    if (stream.match(/^"(?:[^"]|"")*"/) || stream.match(/^'(?:[^']|'')*'/)) return 'string'
    if (stream.match(/^@?[A-Za-z_][\w.\-]*/)) {
      const word = stream.current().replace(/^@/, '')
      if (KEYWORDS.test(word)) return 'keyword'
      // `echo off` — the argument is not a command, keep it quiet.
      return 'variableName'
    }
    if (stream.match(/^\d+(?:\.\d+)?/)) return 'number'
    // Redirection and pipelines: > >> < << & && | || ^ = %~
    if (stream.match(/^(?:>>|<<|&&|\|\||[&|<>^=%~])/)) return 'operator'
    stream.next()
    return null
  }
})

export const batchLanguage = batch
