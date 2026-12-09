const vscode = acquireVsCodeApi()

const HARNESS = {
  claude: 'Claude Code',
  cursor: 'Cursor'
}

let state = {
  title: 'New chat',
  repoName: '',
  branch: '',
  machine: 'This Mac',
  harness: 'claude',
  busy: false,
  running: false,
  lines: [],
  files: [],
  changeLines: [],
  transport: '',
  stderr: ''
}
let draft = ''
let harness = 'claude'
let rail = 'files'
let menu = false
const openThoughts = new Set()

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function button(label, action, extra) {
  const node = el('button', extra?.className, label)
  node.type = 'button'
  node.dataset.action = action
  if (action === 'new') node.setAttribute('aria-label', 'New chat')
  if (action === 'send') node.setAttribute('aria-label', 'Send')
  if (action === 'stop') node.setAttribute('aria-label', 'Stop')
  if (extra?.harness) node.dataset.harness = extra.harness
  if (extra?.rail) node.dataset.rail = extra.rail
  if (extra?.request) node.dataset.request = extra.request
  if (extra?.option) node.dataset.option = extra.option
  if (extra?.path) node.dataset.path = extra.path
  if (extra?.current) node.setAttribute('aria-current', 'true')
  if (extra?.disabled) node.disabled = true
  return node
}

function composer(placeholder) {
  const wrap = el('div', 'composer-wrap')
  const box = el('form', 'composer')
  const area = el('textarea')
  area.placeholder = placeholder
  area.value = draft
  area.rows = 2
  box.addEventListener('submit', (event) => {
    event.preventDefault()
    submit()
  })
  box.append(area)
  const bar = el('div', 'bar')
  bar.append(button('+', 'new', { className: 'icon-btn' }))
  const right = el('div', 'harness')
  right.append(button(`${HARNESS[harness] || harness} ▾`, 'menu', { className: 'harness-btn' }))
  if (menu) {
    const list = el('div', 'menu')
    for (const id of ['claude', 'cursor']) {
      list.append(button(HARNESS[id], 'harness', { harness: id, current: id === harness }))
    }
    right.append(list)
  }
  right.append(
    state.busy
      ? button('■', 'stop', { className: 'send' })
      : button('↑', 'send', { className: 'send', disabled: draft.trim().length === 0 })
  )
  bar.append(right)
  box.append(bar)
  wrap.append(box)
  return wrap
}

function lineView(line) {
  if (line.kind === 'user') {
    const row = el('div', 'user-row')
    row.append(el('div', 'user-pill', line.text))
    return row
  }
  if (line.kind === 'assistant') {
    return el('div', 'assistant', line.text)
  }
  if (line.kind === 'thought') {
    const details = el('details', 'thought')
    if (openThoughts.has(line.id)) details.open = true
    details.dataset.thought = line.id
    details.append(el('summary', '', 'Thought'))
    details.append(el('div', '', line.text))
    return details
  }
  if (line.kind === 'tool') {
    const card = el('div', 'tool')
    const top = el('div', 'tool-top')
    top.append(el('strong', '', line.title))
    top.append(el('span', 'muted', line.status))
    card.append(top)
    if (line.detail) card.append(el('div', 'detail', line.detail))
    return card
  }
  if (line.kind === 'permission') {
    const card = el('div', 'permission')
    card.append(el('div', '', line.title))
    if (line.detail) card.append(el('div', 'detail', line.detail))
    if (line.done) {
      card.append(el('div', 'muted', line.done))
    } else {
      const options = el('div', 'options')
      for (const option of line.options || []) {
        options.append(
          button(option.label, 'answer', {
            className: option.id === 'deny' ? 'option deny' : 'option',
            request: line.requestId,
            option: option.id
          })
        )
      }
      card.append(options)
    }
    return card
  }
  if (line.kind === 'error') return el('div', 'error', line.text)
  return el('div', 'status', line.text)
}

function railView() {
  const aside = el('aside', 'rail')
  aside.append(el('div', 'on', `On ${state.repoName || 'this folder'}`))
  const count = (state.changeLines || []).length
  const items = [
    ['files', 'Files', ''],
    ['changes', 'Changes', count ? `+${count}` : ''],
    ['terminal', 'Terminal', '']
  ]
  for (const [id, label, extra] of items) {
    const nav = button(label, 'rail', { className: 'nav', rail: id, current: rail === id })
    if (extra) nav.append(el('span', 'count', extra))
    aside.append(nav)
  }
  for (const label of ['Browser', 'Canvas', 'Side Chat']) {
    aside.append(button(label, 'rail', { className: 'nav', rail: 'note' }))
  }
  const body = el('div', 'rail-body')
  if (rail === 'files') {
    for (const path of state.files || []) {
      const file = button(path, path.endsWith('/') ? 'noop' : 'open', { className: 'file', path })
      body.append(file)
    }
    if ((state.files || []).length === 0) body.append(el('div', 'muted', 'No files'))
  } else if (rail === 'changes') {
    for (const change of state.changeLines || []) body.append(el('div', 'change', change))
    if ((state.changeLines || []).length === 0) body.append(el('div', 'muted', 'No changes'))
  } else if (rail === 'terminal') {
    body.append(el('div', 'transport', state.transport || 'The harness starts on the first prompt.'))
    body.append(el('div', 'muted', state.running ? 'Running' : 'Idle'))
    if (state.stderr) body.append(el('div', 'detail', state.stderr))
  } else {
    body.append(el('div', 'muted', 'Open these from Cursor. This window keeps the agent chat.'))
  }
  aside.append(body)
  return aside
}

function render() {
  const thread = document.querySelector('.thread')
  const nearBottom = !thread || thread.scrollHeight - thread.scrollTop - thread.clientHeight < 48
  const typing = document.activeElement && document.activeElement.tagName === 'TEXTAREA'
  const start = typing ? document.activeElement.selectionStart : 0
  const end = typing ? document.activeElement.selectionEnd : 0
  const app = document.getElementById('app')
  app.replaceChildren()
  const shell = el('div', 'shell')
  const chatting = (state.lines || []).length > 0
  if (chatting) {
    const tabbar = el('div', 'tabbar')
    tabbar.append(el('div', 'tab', state.title || 'New chat'))
    shell.append(tabbar)
  }
  const stage = el('div', 'stage')
  const main = el('main', 'main')
  if (!chatting) {
    const home = el('div', 'home')
    const meta = el('div', 'meta')
    meta.append(el('b', '', state.repoName || 'Folder'))
    meta.append(el('span', '', state.branch || 'main'))
    meta.append(el('span', '', state.machine || 'This Mac'))
    home.append(meta)
    home.append(composer('Plan, Build, / for skills, @ for context'))
    const pills = el('div', 'pills')
    pills.append(button('Claude Code', 'harness', { className: 'pill', harness: 'claude' }))
    pills.append(button('Cursor', 'harness', { className: 'pill', harness: 'cursor' }))
    home.append(pills)
    main.append(home)
  } else {
    const scroller = el('div', 'thread')
    const column = el('div', 'column')
    for (const line of state.lines) column.append(lineView(line))
    scroller.append(column)
    main.append(scroller)
    const follow = el('div', 'follow')
    follow.append(composer('Send follow-up'))
    main.append(follow)
  }
  stage.append(main)
  if (chatting) stage.append(railView())
  shell.append(stage)
  app.append(shell)
  const nextThread = document.querySelector('.thread')
  if (nextThread && nearBottom) nextThread.scrollTop = nextThread.scrollHeight
  if (typing) {
    const area = document.querySelector('textarea')
    if (area) {
      area.focus()
      area.setSelectionRange(start, end)
    }
  }
}

function submit() {
  const text = draft.trim()
  if (!text || state.busy) return
  draft = ''
  menu = false
  vscode.postMessage({ type: 'send', text, harness })
  render()
}

document.addEventListener('input', (event) => {
  if (event.target instanceof HTMLTextAreaElement) {
    draft = event.target.value
    const send = document.querySelector('[data-action="send"]')
    if (send) send.disabled = draft.trim().length === 0
  }
})

document.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && event.target instanceof HTMLTextAreaElement) {
    event.preventDefault()
    submit()
  }
})

document.addEventListener('click', (event) => {
  const origin = event.target instanceof Element ? event.target : event.target.parentElement
  const node = origin?.closest('[data-action]')
  if (!node) {
    if (menu) {
      menu = false
      render()
    }
    return
  }
  const action = node.dataset.action
  if (action === 'send') submit()
  if (action === 'stop') vscode.postMessage({ type: 'stop' })
  if (action === 'new') {
    draft = ''
    vscode.postMessage({ type: 'new' })
  }
  if (action === 'menu') {
    menu = !menu
    render()
  }
  if (action === 'harness') {
    harness = node.dataset.harness
    menu = false
    render()
  }
  if (action === 'rail') {
    rail = node.dataset.rail || 'files'
    render()
  }
  if (action === 'answer') {
    vscode.postMessage({
      type: 'answer',
      requestId: node.dataset.request,
      optionId: node.dataset.option
    })
  }
  if (action === 'open') vscode.postMessage({ type: 'open', path: node.dataset.path })
})

document.addEventListener('toggle', (event) => {
  const details = event.target
  if (details instanceof HTMLDetailsElement && details.dataset.thought) {
    if (details.open) openThoughts.add(details.dataset.thought)
    else openThoughts.delete(details.dataset.thought)
  }
}, true)

window.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'state') {
    state = event.data.state
    render()
  }
})

vscode.postMessage({ type: 'ready' })
render()
