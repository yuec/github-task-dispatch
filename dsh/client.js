window.__ModuleLoader__.load({
  id: 'github-task-dispatch',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const PANEL_ID = 'github-task-dispatch'
    const PANEL_KIND = 'github-task-dispatch'
    const ROUTE = '/github-task-dispatch/api/call'

    function currentSession(sessions) {
      const byId = sessions?.list?.getSnapshot?.()?.byId || {}
      return Object.values(byId).find(session => Number(session?.retainedBy?.mainView || 0) > 0) || null
    }

    function currentSessionId(sessions) {
      return String(currentSession(sessions)?.id || '')
    }

    function currentWorkspacePath(sessions) {
      const session = currentSession(sessions)
      const candidates = [
        session?.cwd,
        session?.workspacePath,
        session?.localPath,
        session?.projectPath,
        session?.workspace?.path,
        session?.header?.cwd,
        session?.header?.workspacePath,
        session?.header?.localPath,
        session?.header?.projectPath,
        session?.header?.workspace?.path,
      ]
      return String(candidates.find(value => typeof value === 'string' && value.trim()) || '').trim()
    }

    function mountedSessionId(sidebarRight) {
      const mounted = sidebarRight?.mounted
      const snapshot = typeof mounted?.getSnapshot === 'function'
        ? mounted.getSnapshot()
        : typeof mounted?.get === 'function'
          ? mounted.get()
          : mounted?.value
      return String(snapshot || '')
    }

    function snapshotOf(observable) {
      if (!observable) return null
      if (typeof observable.getSnapshot === 'function') return observable.getSnapshot()
      if (typeof observable.get === 'function') return observable.get()
      return observable.value || null
    }

    function assistantText(event) {
      const message = event?.data?.message
      const content = Array.isArray(message?.content) ? message.content : []
      const blocks = []
      for (const block of content) {
        if (typeof block === 'string') blocks.push(block)
        else if (block && typeof block.text === 'string') blocks.push(block.text)
        else if (block && Array.isArray(block.content)) {
          for (const nested of block.content) {
            if (nested && typeof nested.text === 'string') blocks.push(nested.text)
          }
        }
      }
      return blocks.join('').trim()
    }

    // Keep the browser bundle independent from the Node shared modules while
    // using the same YAML Frontmatter Control channel contract.
    function parseControlChannelRef(prompt) {
      if (typeof prompt !== 'string') return null
      const text = prompt.replace(/\r\n/g, '\n')
      const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text)
      if (!match) return null
      const fields = Object.create(null)
      for (const line of match[1].split('\n')) {
        if (!line || /^\s/.test(line)) continue
        if (line.startsWith('task:')) {
          if (!('task' in fields)) {
            const rawTask = line.slice(5).trim()
            fields.task = rawTask ? rawTask.split(/\s+/u)[0] : ''
          }
          continue
        }
        for (const segment of line.split('|')) {
          const colonIdx = segment.indexOf(':')
          if (colonIdx <= 0) continue
          const key = segment.slice(0, colonIdx).trim()
          if (!key) continue
          const val = segment.slice(colonIdx + 1).trim()
          if (!(key in fields)) {
            fields[key] = key === 'task' ? (val ? val.split(/\s+/u)[0] : '') : val
          }
        }
      }
      if (fields.gtd !== 'channel') return null
      const subscriptionId = String(fields.sub || '').trim()
      const channelId = String(fields.ch || '').trim()
      const threadId = String(fields.th || '').trim()
      if (!subscriptionId || !channelId || !threadId) return null
      return {
        subscriptionId,
        channelId,
        threadId,
        messageId: String(fields.msg || '').trim() || threadId,
        task: String(fields.task || '').trim(),
      }
    }

    async function relayAssistantReply(sessionId, ref, text, replyKey) {
      const response = await fetch(ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: `assistant-relay-${Date.now()}`,
          method: 'tools/call',
          params: {
            name: 'ui_channel_action',
            arguments: {
              action: 'ui_channel_relay_assistant',
              params: {
                subscriptionId: ref.subscriptionId,
                channelId: ref.channelId,
                threadId: ref.threadId,
                messageId: ref.messageId,
                text,
                replyKey,
              },
              conversationId: sessionId,
            },
          },
          _gtdSessionId: sessionId,
        }),
      })
      const body = await response.json()
      if (!response.ok || body?.error || body?.result?.isError) {
        throw new Error(body?.error?.message || body?.result?.content?.[0]?.text || '助手回复回传失败')
      }
      return body
    }

    function watchControlChannelReply(binding, sessionId, ref) {
      const source = binding?.eventSource
      if (!source?.subscribe || !source?.getSnapshot) return () => {}
      const baseline = snapshotOf(source)
      let maxSeq = Math.max(
        0,
        ...(Array.isArray(baseline?.entries)
          ? baseline.entries.map(entry => Number(entry?.event?.seq || 0))
          : [])
      )
      let timer = null
      let fallbackTimer = null
      let hardTimeout = null
      let disposed = false
      let latestText = ''
      let targetTurn = null
      let turnEnded = false
      const replyKey = `deepseek:${sessionId}:${ref.messageId}`
      let unsubscribe = () => {}

      const dispose = () => {
        if (disposed) return
        disposed = true
        if (timer) clearTimeout(timer)
        timer = null
        if (fallbackTimer) clearTimeout(fallbackTimer)
        fallbackTimer = null
        if (hardTimeout) clearTimeout(hardTimeout)
        hardTimeout = null
        unsubscribe?.()
      }

      const relay = async () => {
        if (disposed || !latestText) return
        try {
          await relayAssistantReply(sessionId, ref, latestText, replyKey)
          dispose()
        } catch {
          if (disposed) return
          // Keep one short retry window for a transient MCP or Slack response.
          timer = setTimeout(() => { void relay() }, 2000)
        }
      }

      const inspect = () => {
        if (disposed) return
        const current = snapshotOf(source)
        const entries = Array.isArray(current?.entries) ? current.entries : []
        let found = false
        let completed = false
        for (const entry of entries) {
          if (entry?.type !== 'event') continue
          const event = entry.event
          const seq = Number(event?.seq || 0)
          if (!Number.isFinite(seq) || seq <= maxSeq) continue
          maxSeq = Math.max(maxSeq, seq)
          const eventTurn = Number(event?.data?.turn)
          if (event?.type === 'turn/start' && Number.isFinite(eventTurn) && targetTurn === null) {
            targetTurn = eventTurn
            continue
          }
          if (event?.type === 'assistant/message' && event?.data?.interrupted !== true) {
            if (targetTurn !== null && Number.isFinite(eventTurn) && eventTurn !== targetTurn) continue
            if (targetTurn === null && Number.isFinite(eventTurn)) targetTurn = eventTurn
            const text = assistantText(event)
            if (!text) continue
            latestText = text
            found = true
            if (turnEnded) completed = true
            continue
          }
          if (event?.type === 'turn/end' && Number.isFinite(eventTurn)
            && (targetTurn === null || eventTurn === targetTurn)) {
            if (targetTurn === null) targetTurn = eventTurn
            turnEnded = true
            completed = true
          }
        }
        if (!found && !completed) return
        if (!completed) {
          if (fallbackTimer) clearTimeout(fallbackTimer)
          // A few older Harness builds omit turn/end from the public event
          // source. Keep a long fallback for those builds, while allowing the
          // normal turn boundary to win and avoid relaying planning text.
          fallbackTimer = setTimeout(() => {
            if (disposed || !latestText || turnEnded) return
            timer = setTimeout(() => { void relay() }, 750)
          }, 30_000)
          return
        }
        if (fallbackTimer) clearTimeout(fallbackTimer)
        fallbackTimer = null
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => { void relay() }, 750)
      }

      unsubscribe = source.subscribe(inspect)
      inspect()
      hardTimeout = setTimeout(dispose, 120_000)
      return dispose
    }

    async function injectCurrentSessionMessage(sessions, sessionId, params) {
      const binding = sessionId && typeof sessions?.binding === 'function'
        ? sessions.binding(sessionId)
        : undefined
      const content = Array.isArray(params?.content) ? params.content : []
      if (params?.role !== 'user' || !binding?.session?.prompt || content.length === 0) {
        return { isError: true }
      }

      // DeepSeek's Session prompt accepts text, image, and file parts. The
      // sidebar currently sends text only, so reject other MCP blocks instead
      // of silently dropping data or pretending delivery succeeded.
      const textContent = content.map((part) => {
        if (part?.type !== 'text' || typeof part.text !== 'string') return null
        return { type: 'text', text: part.text }
      })
      if (textContent.some((part) => part === null)) return { isError: true }

      const text = textContent.map(part => part.text).join('')
      const ref = parseControlChannelRef(text)
      let stopReplyWatch = () => {}
      if (ref) {
        try {
          stopReplyWatch = watchControlChannelReply(binding, sessionId, ref)
        } catch {
          // Reply observation is a fallback. It must never block prompt injection.
          stopReplyWatch = () => {}
        }
      }
      try {
        const result = await binding.session.prompt(textContent, 'queue')
        if (!result?.ok) stopReplyWatch()
        return result?.ok ? { isError: false } : { isError: true }
      } catch {
        stopReplyWatch()
        return { isError: true }
      }
    }

    function OfficePanel({ sessions }) {
      const frame = React.useRef(null)
      const [ready, setReady] = React.useState(false)
      const [error, setError] = React.useState('')
      const sessionId = React.useSyncExternalStore(
        (listener) => sessions?.list?.subscribe?.(listener) || (() => {}),
        () => currentSessionId(sessions),
        () => '',
      )

      React.useEffect(() => {
        const onMessage = async (event) => {
          if (!frame.current || event.source !== frame.current.contentWindow) return
          const message = event.data
          if (!message || message.jsonrpc !== '2.0') return
          try {
            if (message.method === 'ui/message') {
              const result = await injectCurrentSessionMessage(sessions, sessionId, message.params)
              if (frame.current?.contentWindow && message.id !== undefined) {
                frame.current.contentWindow.postMessage({ jsonrpc: '2.0', id: message.id, result }, '*')
              }
              return
            }
            const workspacePath = currentWorkspacePath(sessions)
            const scopedMessage = sessionId
              ? { ...message, _gtdSessionId: sessionId, ...(workspacePath ? { _gtdWorkspacePath: workspacePath } : {}) }
              : message
            const response = await fetch(ROUTE, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(scopedMessage),
            })
            const result = await response.json()
            if (result && frame.current?.contentWindow && message.id !== undefined) {
              frame.current.contentWindow.postMessage(result, '*')
            }
          } catch (cause) {
            setError(cause?.message || '侧边栏桥接失败')
            if (frame.current?.contentWindow && message.id !== undefined) {
              frame.current.contentWindow.postMessage({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: String(cause?.message || cause) } }, '*')
            }
          }
        }
        window.addEventListener('message', onMessage)
        return () => window.removeEventListener('message', onMessage)
      }, [sessionId])

      React.useEffect(() => {
        setReady(false)
        setError('')
      }, [sessionId])

      if (!sessionId) {
        return h('div', { style: { width: '100%', height: '100%', minHeight: '640px', display: 'grid', placeItems: 'center', color: 'var(--color-text-secondary, #777)' } }, '请先选择一个会话')
      }

      return h('div', { style: { width: '100%', height: '100%', minHeight: '640px', position: 'relative', background: 'var(--color-background-primary, #fff)' } },
        !ready && !error && h('div', { style: { position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', color: 'var(--color-text-secondary, #777)', zIndex: 1 } }, '正在打开 GitHub Task Dispatch…'),
        error && h('div', { style: { position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', color: 'var(--color-text-danger, #b42318)', zIndex: 1, padding: 24, textAlign: 'center' } }, `侧边栏连接失败：${error}`),
        h('iframe', { key: sessionId, ref: frame, title: 'GitHub Task Dispatch', src: '/github-task-dispatch/api/app', onLoad: () => setReady(true), style: { border: 0, width: '100%', height: '100%', minHeight: '640px', display: 'block' } }),
      )
    }

    return {
      inject: ['slots', 'sessions', 'sidebarRightTabs', 'sidebarRight'],
      apply(ctx) {
        const sessions = ctx.get('sessions')
        const sidebarRightTabs = ctx.get('sidebarRightTabs')
        const sidebarRight = ctx.get('sidebarRight')
        if (!sidebarRightTabs || !sidebarRight) return

        const disposeType = sidebarRightTabs.register({
          id: PANEL_ID,
          kind: PANEL_KIND,
          priority: 'extension',
          title: () => 'GitHub Task Dispatch',
          guide: [{
            id: 'github-task-dispatch',
            order: 110,
            title: () => 'GitHub Task Dispatch',
            description: () => '在当前会话右侧打开 GitHub Task Dispatch',
          }],
        })
        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
          { name: 'sidebar.right.pane.tab', key: PANEL_ID },
          () => h(OfficePanel, { sessions }),
        ))

        let lastOpenedSession = ''
        let pendingSession = ''
        let retryTimer = null
        const openForCurrentSession = () => {
          const sessionId = mountedSessionId(sidebarRight) || currentSessionId(sessions)
          if (!sessionId || sessionId === lastOpenedSession) return
          pendingSession = sessionId
          let attempts = 0
          const tryOpen = () => {
            const current = mountedSessionId(sidebarRight) || currentSessionId(sessions)
            if (current !== pendingSession) return true
            try {
              sidebarRight.openTab(PANEL_KIND)
              lastOpenedSession = pendingSession
              return true
            } catch {
              return false
            }
          }
          if (tryOpen()) return
          if (retryTimer) clearInterval(retryTimer)
          retryTimer = setInterval(() => {
            attempts += 1
            if (tryOpen() || attempts >= 20) {
              clearInterval(retryTimer)
              retryTimer = null
            }
          }, 250)
        }
        const unsubscribeMounted = sidebarRight?.mounted?.subscribe?.(openForCurrentSession)
        const unsubscribeSessions = sessions?.list?.subscribe?.(openForCurrentSession)
        openForCurrentSession()
        return () => {
          unsubscribeMounted?.()
          unsubscribeSessions?.()
          if (retryTimer) clearInterval(retryTimer)
          disposeType?.()
        }
      },
    }
  },
})
