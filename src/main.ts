// MARK#EZVE.COM
import { mount } from 'svelte'
import './app.css'
import App from './App.svelte'
import { mark } from './lib/perf'

mark('boot-start')

/**
 * A startup exception used to leave a plain white window with no explanation —
 * indistinguishable from the "blank editor" reports. Render the reason instead
 * so the user has something to report and the window is never a silent void.
 *
 * The text is bilingual on purpose: a boot failure happens before settings are
 * read, so the UI language is unknown, and the i18n module may be part of what
 * failed. Do not route this through `t()`.
 */
function showBootError(reason: unknown): void {
  const target = document.getElementById('app')
  if (!target) return
  const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)
  const card = document.createElement('div')
  card.className = 'boot-error'
  const title = document.createElement('h1')
  title.textContent = 'MarkDrawer · 启动失败 / Startup failed'
  const hint = document.createElement('p')
  hint.textContent =
    '界面初始化时出错，请截图或复制下面的信息反馈。/ The interface failed to start; please share the details below.'
  const pre = document.createElement('pre')
  pre.textContent = detail
  card.append(title, hint, pre)
  target.replaceChildren(card)
}

let app: ReturnType<typeof mount> | undefined
try {
  app = mount(App, {
    target: document.getElementById('app')!
  })
} catch (reason) {
  showBootError(reason)
}

export default app
