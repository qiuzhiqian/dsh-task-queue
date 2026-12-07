window.__ModuleLoader__.load({
  id: '@local/dsh-task-queue',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React

    const NS = 'taskQueue'
    const PANEL_ID = 'task-queue'
    const PLUGIN_VERSION = '2.1.2'
    const STORAGE_KEY = 'dsh.taskQueue.v2'
    const LEGACY_KEY = 'dsh.taskQueue.v1'
    const MAX_MESSAGES = 10
    const POLL_MS = 800
    const DEFAULT_TITLE_LIMIT = 48
    const STOP = Symbol('task-queue:stop')

    const EMPTY_TASKS = Object.freeze([])
    const EMPTY_QUEUE = Object.freeze({ paused: true, started: false, error: null, tasks: EMPTY_TASKS })
    const RUNTIME_DEFAULTS = Object.freeze({
      activeTaskId: null,
      targetSessionId: null,
      phase: 'idle',
      error: null,
    })
    const RUNTIME_KEYS = Object.keys(RUNTIME_DEFAULTS)

    function uid() {
      try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
          return crypto.randomUUID()
        }
      } catch {
        // Fall through to a local id.
      }
      return 'tq-' + Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36)
    }

    function timeZone() {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone
      } catch {
        return undefined
      }
    }

    function safeStorage() {
      try {
        return typeof window !== 'undefined' ? window.localStorage : undefined
      } catch {
        return undefined
      }
    }

    function toMessage(error) {
      if (error instanceof Error) return error.message
      return String(error)
    }

    function basename(path) {
      if (typeof path !== 'string' || path === '') return ''
      const parts = path.split(/[\\/]/).filter(Boolean)
      return parts.length === 0 ? path : parts[parts.length - 1]
    }

    function normalizeMessage(raw) {
      if (raw === null || typeof raw !== 'object' || typeof raw.text !== 'string') return undefined
      const status = raw.status
      return {
        id: typeof raw.id === 'string' && raw.id !== '' ? raw.id : uid(),
        text: raw.text,
        status: status === 'sending' || status === 'sent' || status === 'done' || status === 'failed'
          ? status
          : 'pending',
        ...(typeof raw.rpcId === 'string' && raw.rpcId !== '' ? { rpcId: raw.rpcId } : {}),
        ...(typeof raw.error === 'string' && raw.error !== '' ? { error: raw.error } : {}),
      }
    }

    function normalizeTask(raw) {
      if (raw === null || typeof raw !== 'object' || !Array.isArray(raw.messages)) return undefined
      const messages = raw.messages.map(normalizeMessage).filter(Boolean)
      if (messages.length === 0) return undefined
      const target = raw.target !== null && typeof raw.target === 'object' && raw.target.kind === 'session'
        && typeof raw.target.sessionId === 'string' && raw.target.sessionId !== ''
        ? { kind: 'session', sessionId: raw.target.sessionId }
        : { kind: 'new' }
      return {
        id: typeof raw.id === 'string' && raw.id !== '' ? raw.id : uid(),
        title: typeof raw.title === 'string' ? raw.title : '',
        createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
        target,
        ...(typeof raw.sessionId === 'string' && raw.sessionId !== '' ? { sessionId: raw.sessionId } : {}),
        messages,
      }
    }

    function normalizeQueue(raw) {
      if (raw === null || typeof raw !== 'object' || !Array.isArray(raw.tasks)) return undefined
      const tasks = raw.tasks.map(normalizeTask).filter(Boolean)
      const paused = raw.paused === true
      return {
        paused,
        // Older stores predate the explicit start; an unpaused queue was running.
        started: typeof raw.started === 'boolean' ? raw.started : !paused,
        error: typeof raw.error === 'string' && raw.error !== '' ? raw.error : null,
        tasks,
      }
    }

    function parseQueuesValue(raw) {
      if (typeof raw !== 'string') return null
      try {
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || parsed.version !== 2) return null
        const source = parsed.queues
        if (source === null || typeof source !== 'object') return null
        const queues = {}
        for (const [workspaceId, rawQueue] of Object.entries(source)) {
          // Drop the malformed queue an older release could create by using a
          // click event as the workspace key.
          if (workspaceId === '[object Object]' || workspaceId === 'undefined' || workspaceId === 'null') continue
          const queue = normalizeQueue(rawQueue)
          if (queue !== undefined) queues[workspaceId] = queue
        }
        return queues
      } catch {
        return null
      }
    }

    function readQueues() {
      const storage = safeStorage()
      if (storage === undefined) return {}
      try {
        return parseQueuesValue(storage.getItem(STORAGE_KEY)) || {}
      } catch {
        return {}
      }
    }

    function writeQueues(queues) {
      const storage = safeStorage()
      if (storage === undefined) return
      try {
        storage.setItem(STORAGE_KEY, JSON.stringify({ version: 2, queues }))
      } catch {
        // A blocked or full storage must not break the queue.
      }
    }

    /** Read the per-session v1 store once, so its tasks can be moved under workspaces. */
    function readLegacyQueues() {
      const storage = safeStorage()
      if (storage === undefined) return null
      try {
        const raw = storage.getItem(LEGACY_KEY)
        if (raw === null) return null
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1) return null
        const source = parsed.queues
        if (source === null || typeof source !== 'object') return null
        const queues = {}
        for (const [sessionId, rawQueue] of Object.entries(source)) {
          const queue = normalizeQueue(rawQueue)
          if (queue !== undefined) queues[sessionId] = queue
        }
        return queues
      } catch {
        return null
      }
    }

    function removeLegacyQueues() {
      const storage = safeStorage()
      if (storage === undefined) return
      try {
        storage.removeItem(LEGACY_KEY)
      } catch {
        // Ignore a storage that cannot be written.
      }
    }

    function taskStats(task) {
      let done = 0
      let failed = 0
      for (const message of task.messages) {
        if (message.status === 'done') done += 1
        else if (message.status === 'failed') failed += 1
      }
      return { total: task.messages.length, done, failed, allDone: done === task.messages.length }
    }

    function taskStatus(task, activeTaskId, paused) {
      if (task.messages.some(message => message.status === 'failed')) return 'failed'
      if (task.messages.length > 0 && task.messages.every(message => message.status === 'done')) return 'completed'
      const started = task.messages.some(message => message.status === 'sent' || message.status === 'sending')
      if (started || task.id === activeTaskId) return paused ? 'paused' : 'running'
      return 'waiting'
    }

    function queueStats(queue) {
      let tasks = 0
      let total = 0
      let done = 0
      let failed = 0
      let completedTasks = 0
      for (const task of queue.tasks) {
        tasks += 1
        total += task.messages.length
        for (const message of task.messages) {
          if (message.status === 'done') done += 1
          else if (message.status === 'failed') failed += 1
        }
        if (task.messages.length > 0 && task.messages.every(message => message.status === 'done')) completedTasks += 1
      }
      return { tasks, total, done, failed, completedTasks, pending: total - done - failed }
    }

    function firstRunnableTask(queue) {
      for (const task of queue.tasks) {
        if (task.messages.some(message => message.status === 'failed')) continue
        if (task.messages.some(message => message.status === 'pending' || message.status === 'sending' || message.status === 'sent')) {
          return task
        }
      }
      return undefined
    }

    function findTask(queue, taskId) {
      return queue.tasks.find(task => task.id === taskId)
    }

    function taskTitle(task, index, t) {
      const custom = (task.title || '').trim()
      if (custom !== '') return custom
      const first = (task.messages[0] && task.messages[0].text || '').trim().split('\n')[0].trim()
      if (first !== '') return first.length > DEFAULT_TITLE_LIMIT ? first.slice(0, DEFAULT_TITLE_LIMIT - 1) + '…' : first
      return t('task.defaultTitle', { index })
    }

    function targetSessionId(task) {
      if (task.sessionId !== undefined) return task.sessionId
      return task.target.kind === 'session' ? task.target.sessionId : undefined
    }

    function createStore(initialQueues) {
      let snapshot = { queues: initialQueues, runtime: {}, notice: null, access: null, foreignWrite: false, scheduler: false }
      const listeners = new Set()
      let noticeTimer = null

      function emit() {
        for (const listener of [...listeners]) {
          try {
            listener()
          } catch (error) {
            console.error('[task-queue] listener failed', error)
          }
        }
      }

      const store = {
        getSnapshot() {
          return snapshot
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        update(mutate) {
          const next = mutate(snapshot)
          if (next === undefined || next === null || next === snapshot) return
          const queuesChanged = next.queues !== snapshot.queues
          snapshot = next
          if (queuesChanged) writeQueues(snapshot.queues)
          emit()
        },
        /** Adopt a snapshot another tab wrote without echoing it back to storage. */
        adoptQueues(queues) {
          if (queues === snapshot.queues) return
          snapshot = { ...snapshot, queues, foreignWrite: true }
          emit()
        },
        queueOf(workspaceId) {
          return snapshot.queues[workspaceId] || EMPTY_QUEUE
        },
        showNotice(kind, text) {
          store.update(current => ({ ...current, notice: { kind, text, nonce: uid() } }))
          if (noticeTimer !== null) clearTimeout(noticeTimer)
          noticeTimer = setTimeout(() => {
            noticeTimer = null
            store.update(current => (current.notice === null ? current : { ...current, notice: null }))
        }, 6000)
        },
        dispose() {
          if (noticeTimer !== null) {
            clearTimeout(noticeTimer)
            noticeTimer = null
          }
          listeners.clear()
        },
      }
      return store
    }

    function withQueue(snapshot, workspaceId, mutate) {
      const current = snapshot.queues[workspaceId] || EMPTY_QUEUE
      const next = mutate(current)
      if (next === current) return snapshot
      return { ...snapshot, queues: { ...snapshot.queues, [workspaceId]: next } }
    }

    function mapTaskMessages(task, map) {
      return { ...task, messages: task.messages.map(map) }
    }

    function createActions(store, t) {
      const patchQueue = (workspaceId, mutate) => {
        store.update(snapshot => withQueue(snapshot, workspaceId, mutate))
      }

      return {
        addTask(workspaceId, draft) {
          const messages = draft.messages
            .map(text => text.trim())
            .filter(text => text !== '')
            .slice(0, MAX_MESSAGES)
            .map(text => ({ id: uid(), text, status: 'pending' }))
          if (messages.length === 0) return false
          const target = draft.target.kind === 'session' && draft.target.sessionId
            ? { kind: 'session', sessionId: draft.target.sessionId }
            : { kind: 'new' }
          const task = {
            id: uid(),
            title: (draft.title || '').trim(),
            createdAt: Date.now(),
            target,
            messages,
          }
          // Preserve the queue's switch: a brand-new queue is already
          // suspended, while a queue the user started stays started when new
          // tasks join it. Creating a task never overrides an explicit Start.
          patchQueue(workspaceId, queue => ({ ...queue, tasks: [...queue.tasks, task] }))
          store.showNotice('info', t('notice.added'))
          return true
        },

        updateTask(workspaceId, taskId, draft) {
          const messages = draft.messages
            .map(text => text.trim())
            .filter(text => text !== '')
            .slice(0, MAX_MESSAGES)
            .map(text => ({ id: uid(), text, status: 'pending' }))
          if (messages.length === 0) return false
          const target = draft.target.kind === 'session' && draft.target.sessionId
            ? { kind: 'session', sessionId: draft.target.sessionId }
            : { kind: 'new' }
          let changed = false
          patchQueue(workspaceId, queue => {
            let editable = false
            const tasks = queue.tasks.map(task => {
              if (task.id !== taskId) return task
              editable = task.messages.every(message => message.status === 'pending')
              if (!editable) return task
              changed = true
              const keepSessionId = target.kind === 'new' && task.target.kind === 'new'
              return {
                ...task,
                title: (draft.title || '').trim(),
                target,
                messages,
                sessionId: keepSessionId ? task.sessionId : undefined,
              }
            })
            return editable ? { ...queue, tasks } : queue
          })
          if (changed) store.showNotice('info', t('notice.updated'))
          return changed
        },

        removeTask(workspaceId, taskId) {
          patchQueue(workspaceId, queue => {
            if (!queue.tasks.some(task => task.id === taskId)) return queue
            return { ...queue, tasks: queue.tasks.filter(task => task.id !== taskId) }
          })
          store.showNotice('info', t('notice.deleted'))
        },

        moveTask(workspaceId, taskId, delta) {
          patchQueue(workspaceId, queue => {
            const index = queue.tasks.findIndex(task => task.id === taskId)
            const next = index + delta
            if (index < 0 || next < 0 || next >= queue.tasks.length) return queue
            const tasks = queue.tasks.slice()
            const [task] = tasks.splice(index, 1)
            tasks.splice(next, 0, task)
            return { ...queue, tasks }
          })
        },

        togglePause(workspaceId) {
          let paused = false
          let wasStarted = false
          patchQueue(workspaceId, queue => {
            wasStarted = queue.started === true
            paused = !queue.paused
            return paused
              ? { ...queue, paused: true }
              : { ...queue, paused: false, started: true, error: null }
          })
          store.showNotice('info', paused
            ? t('notice.paused')
            : wasStarted ? t('notice.resumed') : t('notice.started'))
        },

        retryTask(workspaceId, taskId) {
          let retried = false
          patchQueue(workspaceId, queue => {
            const tasks = queue.tasks.map(task => {
              if (task.id !== taskId) return task
              if (!task.messages.some(message => message.status === 'failed')) return task
              retried = true
              return mapTaskMessages(task, (message) => {
                if (message.status !== 'failed' && message.status !== 'sending') return message
                const { error, ...rest } = message
                return { ...rest, status: 'pending' }
              })
            })
            return retried ? { ...queue, tasks, paused: false, started: true, error: null } : queue
          })
          if (retried) store.showNotice('info', t('notice.resumed'))
          return retried
        },

        clearFinished(workspaceId) {
          let removed = 0
          patchQueue(workspaceId, queue => {
            const tasks = queue.tasks.filter(task => {
              const finished = task.messages.length > 0 && task.messages.every(message => message.status === 'done')
              if (finished) removed += 1
              return !finished
            })
            return removed === 0 ? queue : { ...queue, tasks }
          })
          if (removed > 0) store.showNotice('info', t('notice.cleared', { count: removed }))
        },

        setTaskSession(workspaceId, taskId, sessionId) {
          patchQueue(workspaceId, queue => ({
            ...queue,
            tasks: queue.tasks.map(task => (task.id === taskId ? { ...task, sessionId } : task)),
          }))
        },

        markSending(workspaceId, taskId, messageId, rpcId) {
          patchQueue(workspaceId, queue => ({
            ...queue,
            tasks: queue.tasks.map(task => (task.id === taskId
              ? mapTaskMessages(task, message => (
                message.id === messageId ? { ...message, status: 'sending', rpcId } : message
              ))
              : task)),
          }))
        },

        markMessage(workspaceId, taskId, messageId, status) {
          patchQueue(workspaceId, queue => ({
            ...queue,
            tasks: queue.tasks.map(task => (task.id === taskId
              ? mapTaskMessages(task, message => (message.id === messageId ? { ...message, status } : message))
              : task)),
          }))
        },

        failMessage(workspaceId, taskId, messageId, message) {
          patchQueue(workspaceId, queue => ({
            ...queue,
            paused: true,
            started: true,
            error: message,
            tasks: queue.tasks.map(task => (task.id === taskId
              ? mapTaskMessages(task, item => (item.id === messageId ? { ...item, status: 'failed', error: message } : item))
              : task)),
          }))
          store.showNotice('error', t('notice.taskFailed', { message }))
        },

        failTask(workspaceId, taskId, message) {
          patchQueue(workspaceId, queue => ({
            ...queue,
            paused: true,
            started: true,
            error: message,
            tasks: queue.tasks.map(task => {
              if (task.id !== taskId) return task
              const target = task.messages.find(item => item.status !== 'done')
              if (target === undefined) return task
              return mapTaskMessages(task, item => (item.id === target.id ? { ...item, status: 'failed', error: message } : item))
            }),
          }))
          store.showNotice('error', t('notice.taskFailed', { message }))
        },

        pauseWithError(workspaceId, message) {
          patchQueue(workspaceId, queue => ({ ...queue, paused: true, started: true, error: message }))
          store.showNotice('error', t('notice.runFailed', { message }))
        },

        removeQueue(workspaceId) {
          store.update(snapshot => {
            if (snapshot.queues[workspaceId] === undefined) return snapshot
            const queues = { ...snapshot.queues }
            delete queues[workspaceId]
            return { ...snapshot, queues }
          })
          store.showNotice('info', t('notice.queueDeleted'))
        },

        mergeTasks(workspaceId, tasks) {
          patchQueue(workspaceId, queue => {
            const existing = new Set(queue.tasks.map(task => task.id))
            const additions = tasks.filter(task => !existing.has(task.id))
            if (additions.length === 0) return queue
            return { ...queue, tasks: [...queue.tasks, ...additions] }
          })
        },
      }
    }

    function createWorkspaceRunner(ctx, store, actions, workspaceId, t, onFinished) {
      const abort = new AbortController()
      let disposed = false

      function check() {
        if (disposed || abort.signal.aborted) throw STOP
        if (store.queueOf(workspaceId).paused) throw STOP
      }

      function sleep(ms) {
        return new Promise((resolve, reject) => {
          if (disposed || abort.signal.aborted) {
            reject(STOP)
            return
          }
          let timer
          const onAbort = () => {
            clearTimeout(timer)
            reject(STOP)
          }
          timer = setTimeout(() => {
            abort.signal.removeEventListener('abort', onAbort)
            resolve()
          }, ms)
          abort.signal.addEventListener('abort', onAbort, { once: true })
        })
      }

      function publish(patch) {
        if (disposed) return
        store.update(snapshot => {
          const previous = snapshot.runtime[workspaceId] || RUNTIME_DEFAULTS
          const next = { ...RUNTIME_DEFAULTS, ...previous, ...patch }
          const changed = RUNTIME_KEYS.some(key => previous[key] !== next[key])
          if (!changed) return snapshot
          return { ...snapshot, runtime: { ...snapshot.runtime, [workspaceId]: next } }
        })
      }

      async function readState(sessionId) {
        const result = await ctx.remote.session.state({ sessionId })
        if (!result || result.ok !== true) {
          throw new Error(result && result.error && result.error.message ? result.error.message : t('error.state'))
        }
        return result.value
      }

      async function waitForIdle(sessionId) {
        publish({ phase: 'waiting', targetSessionId: sessionId })
        for (;;) {
          check()
          const state = await readState(sessionId)
          const queued = Array.isArray(state.queue) ? state.queue.length : 0
          const inputPending = Array.isArray(state.pendingInput) ? state.pendingInput.length : 0
          if (state.running !== true && queued === 0 && inputPending === 0) return state
          await sleep(POLL_MS)
        }
      }

      /**
       * Find one prompt identity in the durable session log, paging backwards.
       * The result distinguishes "not logged" from "could not read": an
       * unreadable log must never be treated as missing and re-sent.
       * @returns 'logged' when found, 'missing' when the scanned range lacks it,
       *          or 'unknown' when the log could not be read.
       */
      async function lookupRequest(sessionId, requestId) {
        let beforeSeq
        try {
          for (let page = 0; page < 5; page += 1) {
            const result = await ctx.remote.session.events({
              address: { kind: 'session', sessionId },
              maxMessages: 200,
              ...(beforeSeq === undefined ? {} : { beforeSeq }),
            })
            if (!result || result.ok !== true || result.value === null || typeof result.value !== 'object') return 'unknown'
            const records = Array.isArray(result.value.records) ? result.value.records : []
            const events = records.filter(record => record !== null
              && typeof record === 'object'
              && record.type === 'event'
              && record.event !== null
              && typeof record.event === 'object')
            const found = events.some((record) => {
              const event = record.event
              return event.type === 'user/message'
                && event.data !== null
                && typeof event.data === 'object'
                && event.data.source !== null
                && typeof event.data.source === 'object'
                && event.data.source.rpcId === requestId
            })
            if (found) return 'logged'
            if (result.value.hasMore !== true || events.length === 0) return 'missing'
            const first = events[0].event
            if (typeof first.seq !== 'number') return 'missing'
            beforeSeq = first.seq
          }
          return 'missing'
        } catch {
          return 'unknown'
        }
      }

      async function resolveTarget(task) {
        if (task.target.kind === 'session') {
          if (task.target.sessionId === undefined || task.target.sessionId === '') {
            actions.failTask(workspaceId, task.id, t('error.missingTarget'))
            throw STOP
          }
          return task.target.sessionId
        }
        if (task.sessionId !== undefined) return task.sessionId
        publish({ phase: 'preparing', targetSessionId: null })
        try {
          const sessionId = await ctx.sessions.create({ workspaceId })
          actions.setTaskSession(workspaceId, task.id, sessionId)
          return sessionId
        } catch (error) {
          actions.failTask(workspaceId, task.id, t('error.createSession', { message: toMessage(error) }))
          throw STOP
        }
      }

      /**
       * Wait until the target is idle and decide one sent message's fate from
       * the durable log. A running turn alone is not evidence that this
       * message started; the prompt identity in the log is.
       * @param allowPending - reconcile a `sent` row: return it to pending when
       *                       the log lacks it, so the caller can re-send safely.
       * @returns 'done', 'pending', or 'unknown'.
       */
      async function settleSent(sessionId, message, allowPending) {
        let missing = 0
        for (;;) {
          check()
          const state = await readState(sessionId)
          const requestId = message.rpcId
          const inQueue = requestId !== undefined
            && Array.isArray(state.queue)
            && state.queue.some(item => item !== null && typeof item === 'object' && item.rpcId === requestId)
          if (inQueue || state.running === true) {
            missing = 0
            await sleep(POLL_MS)
            continue
          }
          if (requestId === undefined) return 'done'
          const lookup = await lookupRequest(sessionId, requestId)
          if (lookup === 'logged') return 'done'
          if (lookup === 'unknown') return 'unknown'
          missing += 1
          if (allowPending && missing >= 2) return 'pending'
          if (!allowPending && missing >= 3) return 'missing'
          await sleep(POLL_MS)
        }
      }

      async function sendMessage(taskId, message, sessionId) {
        const requestId = message.rpcId || uid()
        actions.markSending(workspaceId, taskId, message.id, requestId)
        publish({ phase: 'sending', activeTaskId: taskId, targetSessionId: sessionId, error: null })
        const result = await ctx.remote.session.prompt({
          requestId,
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: message.text }],
          clientTimeZone: timeZone(),
        })
        if (!result || result.ok !== true) {
          const reason = result && result.error && result.error.message ? result.error.message : 'unknown error'
          actions.failMessage(workspaceId, taskId, message.id, t('error.send', { message: reason }))
          throw STOP
        }
        actions.markMessage(workspaceId, taskId, message.id, 'sent')
        publish({ phase: 'running', activeTaskId: taskId, targetSessionId: sessionId })
        check()
        const outcome = await settleSent(sessionId, { ...message, rpcId: requestId }, false)
        if (outcome === 'done') {
          actions.markMessage(workspaceId, taskId, message.id, 'done')
          return
        }
        if (outcome === 'unknown') {
          actions.failMessage(workspaceId, taskId, message.id, t('error.unverified'))
          throw STOP
        }
        actions.failMessage(workspaceId, taskId, message.id, t('error.noTurn'))
        throw STOP
      }

      async function runTask(task) {
        publish({
          activeTaskId: task.id,
          phase: 'preparing',
          targetSessionId: targetSessionId(task) || null,
          error: null,
        })
        const sessionId = await resolveTarget(task)
        check()
        const workspaceSnapshot = ctx.workspaces.list.getSnapshot()
        if (workspaceSnapshot.phase === 'ready'
          && Array.isArray(workspaceSnapshot.archivedSessionIds)
          && workspaceSnapshot.archivedSessionIds.includes(sessionId)) {
          actions.failTask(workspaceId, task.id, t('error.archived'))
          throw STOP
        }
        for (;;) {
          check()
          const current = findTask(store.queueOf(workspaceId), task.id)
          if (current === undefined) return
          const message = current.messages.find(item => item.status !== 'done')
          if (message === undefined) return
          if (message.status === 'failed') return
          if (message.status === 'sending') {
            const lookup = message.rpcId !== undefined ? await lookupRequest(sessionId, message.rpcId) : 'missing'
            check()
            if (lookup === 'logged') actions.markMessage(workspaceId, task.id, message.id, 'sent')
            else if (lookup === 'missing') actions.markMessage(workspaceId, task.id, message.id, 'pending')
            else {
              actions.failMessage(workspaceId, task.id, message.id, t('error.unverified'))
              throw STOP
            }
            continue
          }
          if (message.status === 'sent') {
            const outcome = await settleSent(sessionId, message, true)
            check()
            if (outcome === 'done') actions.markMessage(workspaceId, task.id, message.id, 'done')
            else if (outcome === 'pending') actions.markMessage(workspaceId, task.id, message.id, 'pending')
            else {
              actions.failMessage(workspaceId, task.id, message.id, t('error.unverified'))
              throw STOP
            }
            continue
          }
          await waitForIdle(sessionId)
          check()
          await sendMessage(task.id, message, sessionId)
        }
      }

      async function loop() {
        try {
          for (;;) {
            check()
            const task = firstRunnableTask(store.queueOf(workspaceId))
            if (task === undefined) break
            await runTask(task)
          }
        } catch (error) {
          if (error !== STOP && !disposed) {
            const message = toMessage(error)
            publish({ activeTaskId: null, targetSessionId: null, phase: 'idle', error: message })
            actions.pauseWithError(workspaceId, message)
          }
        } finally {
          if (!disposed) {
            publish({ activeTaskId: null, targetSessionId: null, phase: 'idle' })
            onFinished()
          }
        }
      }

      void loop()

      return {
        dispose() {
          if (disposed) return
          disposed = true
          abort.abort()
        },
      }
    }

    function createRuntime(ctx, store, actions, t) {
      const runners = new Map()
      let unsubscribe = null
      let offReset = null
      let stopped = false
      let syncing = false

      function clearRuntime(workspaceId) {
        store.update(snapshot => {
          if (snapshot.runtime[workspaceId] === undefined) return snapshot
          const runtime = { ...snapshot.runtime }
          delete runtime[workspaceId]
          return { ...snapshot, runtime }
        })
      }

      function sync() {
        if (stopped || syncing) return
        syncing = true
        try {
        for (const [workspaceId, entry] of [...runners]) {
          if (!entry.finished) continue
          runners.delete(workspaceId)
          entry.dispose()
          clearRuntime(workspaceId)
        }
        const snapshot = store.getSnapshot()
        const workspaceSnapshot = ctx.workspaces.list.getSnapshot()
        const known = workspaceSnapshot.phase === 'ready'
          ? new Set(workspaceSnapshot.items.map(item => item.workspaceId))
          : null
        const wanted = new Set()
        for (const [workspaceId, queue] of Object.entries(snapshot.queues)) {
          if (queue.paused) continue
          if (known !== null && !known.has(workspaceId)) continue
          if (firstRunnableTask(queue) === undefined) continue
          wanted.add(workspaceId)
        }
        for (const [workspaceId, entry] of [...runners]) {
          if (wanted.has(workspaceId)) continue
          runners.delete(workspaceId)
          entry.dispose()
          clearRuntime(workspaceId)
        }
        for (const workspaceId of wanted) {
          if (runners.has(workspaceId)) continue
          const entry = { finished: false, dispose: () => {} }
          const runner = createWorkspaceRunner(ctx, store, actions, workspaceId, t, () => {
            entry.finished = true
            sync()
          })
          entry.dispose = () => runner.dispose()
          runners.set(workspaceId, entry)
        }
        } finally {
          syncing = false
        }
      }

      return {
        start() {
          stopped = false
          unsubscribe = store.subscribe(sync)
          offReset = ctx.on('connection/reset', () => {
            for (const entry of runners.values()) entry.dispose()
            runners.clear()
            sync()
          })
          sync()
        },
        dispose() {
          stopped = true
          if (unsubscribe !== null) unsubscribe()
          unsubscribe = null
          if (offReset !== null) offReset()
          offReset = null
          for (const entry of runners.values()) entry.dispose()
          runners.clear()
        },
      }
    }

    const zh = {
      'panel': '任务队列',
      'page.title': '任务队列',
      'page.subtitle': '按工作区排队；每个任务在目标会话中依次执行多轮消息。队列随页面运行，关闭页面会暂停。',
      'page.summary': '{tasks} 个任务 · {pending} 条待执行',
      'page.new': '新建任务',
      'page.loading': '正在读取工作区…',
      'page.noWorkspace': '还没有可用的工作区。请先打开一个目录作为工作区。',
      'page.workspaceError': '读取工作区失败：{message}',
      'page.orphanWorkspace': '已删除的工作区',
      'page.foreignWrite': '检测到其他页面修改了任务队列。请只在一个页面运行队列，避免重复发送。',
      'page.accessDenied': '当前页面没有向会话发送消息的权限，队列不会运行。',
      'empty.title': '还没有任务',
      'empty.hint': '新建一个任务，选择工作区、目标会话和要逐轮发送的消息。任务会按工作区排队，前一条消息的回合结束后才发送下一条。',
      'empty.action': '新建第一个任务',
      'action.pause': '暂停',
      'action.resume': '继续',
      'action.start': '开始',
      'action.clearDone': '清空已完成',
      'action.add': '新建任务',
      'action.edit': '编辑',
      'action.delete': '删除',
      'action.deleteQueue': '删除此队列',
      'action.confirmDelete': '确认删除',
      'action.cancelDelete': '取消',
      'action.up': '上移',
      'action.down': '下移',
      'action.retry': '重试',
      'action.expand': '展开消息',
      'action.collapse': '收起消息',
      'action.openSession': '打开会话',
      'action.save': '加入队列',
      'action.update': '保存修改',
      'action.cancel': '取消',
      'action.addMessage': '添加一条消息',
      'action.removeMessage': '删除这条消息',
      'field.title': '任务标题',
      'field.titlePlaceholder': '可选，默认使用第一条消息',
      'field.workspace': '工作区',
      'field.target': '目标会话',
      'field.messages': '消息（按顺序逐轮执行）',
      'field.message': '第 {index} 条消息',
      'field.messagePlaceholder': '输入这一轮要发送的内容…',
      'field.hint': '上一轮结束后才会发送下一条消息。',
      'field.maxReached': '已达到每个任务 {max} 条消息的上限。',
      'field.newSessionHint': '选择“新建会话”时，会在任务开始执行时于该工作区创建新会话。',
      'target.new': '新建会话',
      'target.archived': '已归档',
      'target.missing': '会话不存在',
      'summary.tasks': '{count} 个任务',
      'summary.pending': '{count} 条待执行',
      'summary.done': '{count} 个已完成',
      'task.defaultTitle': '任务 {index}',
      'task.messages': '{count} 条消息',
      'task.progress': '{done}/{total} 已完成',
      'task.newSession': '执行时新建会话',
      'status.waiting': '等待中',
      'status.running': '执行中',
      'status.paused': '已暂停',
      'status.completed': '已完成',
      'status.failed': '已失败',
      'status.sending': '发送中',
      'status.sent': '已发送',
      'status.pending': '待发送',
      'queue.paused': '队列已暂停',
      'queue.suspended': '队列未开始',
      'queue.completed': '队列已完成',
      'queue.waitingHint': '队列已开始，正在等待目标会话空闲后再发送。',
      'queue.waitingTarget': '队列已开始，正在等待「{target}」空闲后再发送。',
      'queue.running': '正在执行',
      'queue.waiting': '等待执行',
      'queue.idle': '队列空闲',
      'phase.preparing': '准备中',
      'phase.waiting': '等待目标会话空闲',
      'phase.sending': '发送消息中',
      'phase.running': '等待本轮结束',
      'notice.added': '已加入队列。',
      'notice.updated': '任务已更新。',
      'notice.deleted': '任务已删除。',
      'notice.cleared': '已清空 {count} 个已完成任务。',
      'notice.paused': '队列已暂停；当前回合结束后不再发送新消息。',
      'notice.resumed': '队列已继续。',
      'notice.started': '队列已开始。',
      'notice.schedulerRestarted': '调度器已重启。',
      'notice.migrated': '已将旧版会话队列中的 {count} 个任务迁移到工作区队列。',
      'notice.migratedPartial': '已迁移 {migrated} 个旧任务；{dropped} 个任务的会话已不在任何工作区，已丢弃。',
      'notice.queueDeleted': '已删除该工作区的队列。',
      'notice.taskFailed': '任务失败：{message}。队列已暂停。',
      'notice.runFailed': '队列运行失败：{message}。',
      'error.emptyMessages': '请至少输入一条非空消息。',
      'error.tooMany': '每个任务最多包含 {max} 条消息。',
      'error.send': '发送失败：{message}',
      'error.noTurn': '已发送，但未能确认本轮开始；队列已暂停。',
      'error.createSession': '创建会话失败：{message}',
      'error.state': '读取会话状态失败。',
      'error.missingTarget': '任务没有目标会话。',
      'error.archived': '目标会话已归档，无法执行任务。',
      'error.unverified': '无法确认消息是否已进入会话日志；队列已暂停，避免重复发送。',
      'footer.schedulerOn': '调度器运行中',
      'footer.schedulerOff': '调度器未运行',
      'footer.accessOk': '权限正常',
      'footer.accessDenied': '无发送权限',
      'footer.accessChecking': '权限检测中',
      'footer.reload': '刷新页面',
      'footer.restart': '重启调度器',
    }

    const en = {
      'panel': 'Task queue',
      'page.title': 'Task queue',
      'page.subtitle': 'Queued per workspace; each task sends its messages turn by turn in its target conversation. The queue runs with this page and pauses when the page closes.',
      'page.summary': '{tasks} tasks · {pending} messages waiting',
      'page.new': 'New task',
      'page.loading': 'Reading workspaces…',
      'page.noWorkspace': 'No workspace is available yet. Open a directory as a workspace first.',
      'page.workspaceError': 'Could not read workspaces: {message}',
      'page.orphanWorkspace': 'Deleted workspace',
      'page.foreignWrite': 'Another page changed the task queue. Run the queue from one page to avoid duplicate sends.',
      'page.accessDenied': 'This page cannot send messages to conversations, so the queue will not run.',
      'empty.title': 'No tasks yet',
      'empty.hint': 'Create a task, choose a workspace, a target conversation, and the messages to send turn by turn. Each workspace runs its queue in order and sends the next message only after the previous turn finishes.',
      'empty.action': 'Create the first task',
      'action.pause': 'Pause',
      'action.resume': 'Resume',
      'action.start': 'Start',
      'action.clearDone': 'Clear finished',
      'action.add': 'New task',
      'action.edit': 'Edit',
      'action.delete': 'Delete',
      'action.deleteQueue': 'Delete this queue',
      'action.confirmDelete': 'Confirm delete',
      'action.cancelDelete': 'Cancel',
      'action.up': 'Move up',
      'action.down': 'Move down',
      'action.retry': 'Retry',
      'action.expand': 'Show messages',
      'action.collapse': 'Hide messages',
      'action.openSession': 'Open conversation',
      'action.save': 'Add to queue',
      'action.update': 'Save changes',
      'action.cancel': 'Cancel',
      'action.addMessage': 'Add a message',
      'action.removeMessage': 'Remove this message',
      'field.title': 'Task title',
      'field.titlePlaceholder': 'Optional, defaults to the first message',
      'field.workspace': 'Workspace',
      'field.target': 'Target conversation',
      'field.messages': 'Messages (sent in order)',
      'field.message': 'Message {index}',
      'field.messagePlaceholder': 'Write what this turn should send…',
      'field.hint': 'The next message starts only after the previous turn finishes.',
      'field.maxReached': 'This task already holds the maximum of {max} messages.',
      'field.newSessionHint': 'With “New conversation”, a conversation is created in this workspace when the task starts.',
      'target.new': 'New conversation',
      'target.archived': 'Archived',
      'target.missing': 'Conversation not found',
      'summary.tasks': '{count} tasks',
      'summary.pending': '{count} messages waiting',
      'summary.done': '{count} finished',
      'task.defaultTitle': 'Task {index}',
      'task.messages': '{count} messages',
      'task.progress': '{done}/{total} done',
      'task.newSession': 'Creates a conversation when it starts',
      'status.waiting': 'Waiting',
      'status.running': 'Running',
      'status.paused': 'Paused',
      'status.completed': 'Done',
      'status.failed': 'Failed',
      'status.sending': 'Sending',
      'status.sent': 'Sent',
      'status.pending': 'Pending',
      'queue.paused': 'Queue paused',
      'queue.suspended': 'Queue not started',
      'queue.completed': 'Queue finished',
      'queue.waitingHint': 'The queue has started and is waiting for the target conversation to be idle.',
      'queue.waitingTarget': 'The queue has started and is waiting for “{target}” to be idle.',
      'queue.running': 'Running',
      'queue.waiting': 'Waiting',
      'queue.idle': 'Queue idle',
      'phase.preparing': 'Preparing',
      'phase.waiting': 'Waiting for the target conversation to be idle',
      'phase.sending': 'Sending a message',
      'phase.running': 'Waiting for the turn to finish',
      'notice.added': 'Added to the queue.',
      'notice.updated': 'Task updated.',
      'notice.deleted': 'Task deleted.',
      'notice.cleared': 'Cleared {count} finished tasks.',
      'notice.paused': 'Queue paused; no new message will be sent after the current turn.',
      'notice.resumed': 'Queue resumed.',
      'notice.started': 'Queue started.',
      'notice.schedulerRestarted': 'Scheduler restarted.',
      'notice.migrated': 'Moved {count} tasks from the previous session queues into workspace queues.',
      'notice.migratedPartial': 'Moved {migrated} old tasks; {dropped} tasks whose conversations are no longer in any workspace were dropped.',
      'notice.queueDeleted': 'Deleted this workspace queue.',
      'notice.taskFailed': 'Task failed: {message}. The queue is paused.',
      'notice.runFailed': 'Queue failed: {message}.',
      'error.emptyMessages': 'Enter at least one non-empty message.',
      'error.tooMany': 'A task can hold at most {max} messages.',
      'error.send': 'Send failed: {message}',
      'error.noTurn': 'A message was sent, but no turn started; the queue is paused.',
      'error.createSession': 'Could not create a conversation: {message}',
      'error.state': 'Could not read the conversation state.',
      'error.missingTarget': 'This task has no target conversation.',
      'error.archived': 'The target conversation is archived, so this task cannot run.',
      'error.unverified': 'Could not verify that the message entered the session log; the queue is paused to avoid a duplicate send.',
      'footer.schedulerOn': 'Scheduler running',
      'footer.schedulerOff': 'Scheduler not running',
      'footer.accessOk': 'Access OK',
      'footer.accessDenied': 'No send access',
      'footer.accessChecking': 'Checking access',
      'footer.reload': 'Reload page',
      'footer.restart': 'Restart scheduler',
    }

    function Icon({ name, size = 14 }) {
      const base = {
        viewBox: '0 0 16 16',
        width: size,
        height: size,
        'aria-hidden': true,
        focusable: 'false',
        className: 'dsh-tq-icon',
      }
      const stroke = d => h('path', {
        d,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      })
      switch (name) {
        case 'queue':
          return h('svg', base,
            h('rect', { x: 2, y: 3.5, width: 8.5, height: 2, rx: 1, fill: 'currentColor' }),
            h('rect', { x: 2, y: 7, width: 8.5, height: 2, rx: 1, fill: 'currentColor', opacity: 0.7 }),
            h('rect', { x: 2, y: 10.5, width: 8.5, height: 2, rx: 1, fill: 'currentColor', opacity: 0.45 }),
            stroke('M12.6 5.4 L14.2 7 L12.6 8.6'),
          )
        case 'plus':
          return h('svg', base, stroke('M8 3.2 V12.8'), stroke('M3.2 8 H12.8'))
        case 'close':
          return h('svg', base, stroke('M3.6 3.6 L12.4 12.4'), stroke('M12.4 3.6 L3.6 12.4'))
        case 'play':
          return h('svg', base, h('path', { d: 'M4.5 3 L12.5 8 L4.5 13 Z', fill: 'currentColor' }))
        case 'pause':
          return h('svg', base,
            h('rect', { x: 4, y: 3.2, width: 2.8, height: 9.6, rx: 1, fill: 'currentColor' }),
            h('rect', { x: 9.2, y: 3.2, width: 2.8, height: 9.6, rx: 1, fill: 'currentColor' }),
          )
        case 'chevronDown':
          return h('svg', base, stroke('M4.2 6.2 L8 10 L11.8 6.2'))
        case 'chevronRight':
          return h('svg', base, stroke('M6.2 4.2 L10 8 L6.2 11.8'))
        case 'chevronUp':
          return h('svg', base, stroke('M4.2 9.8 L8 6 L11.8 9.8'))
        case 'arrowUp':
          return h('svg', base, stroke('M8 12.5 V4'), stroke('M4.8 7 L8 3.8 L11.2 7'))
        case 'arrowDown':
          return h('svg', base, stroke('M8 3.5 V12'), stroke('M4.8 9 L8 12.2 L11.2 9'))
        case 'edit':
          return h('svg', base, stroke('M3.4 12.6 L3.9 9.8 L10.9 2.8 L13.2 5.1 L6.2 12.1 Z'), stroke('M9.6 4.1 L11.9 6.4'))
        case 'trash':
          return h('svg', base,
            h('path', { d: 'M3.2 4.2 H12.8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
            h('path', { d: 'M6 4.2 V2.8 H10 V4.2 M4.6 4.2 L5.1 13.2 H10.9 L11.4 4.2', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round' }),
          )
        case 'check':
          return h('svg', base, stroke('M3.2 8.4 L6.4 11.4 L12.8 4.8'))
        case 'cross':
          return h('svg', base, stroke('M4 4 L12 12'), stroke('M12 4 L4 12'))
        case 'dot':
          return h('svg', base, h('circle', { cx: 8, cy: 8, r: 3.2, fill: 'currentColor' }))
        case 'alert':
          return h('svg', base,
            h('path', { d: 'M8 2.8 L14.2 13.2 H1.8 Z', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round' }),
            h('path', { d: 'M8 6.2 V9.4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' }),
            h('circle', { cx: 8, cy: 11.3, r: 0.9, fill: 'currentColor' }),
          )
        case 'spinner':
          return h('svg', base,
            h('circle', { cx: 8, cy: 8, r: 5.2, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, opacity: 0.35 }),
            h('path', { d: 'M8 2.8 A5.2 5.2 0 0 1 13.2 8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
          )
        case 'retry':
          return h('svg', base,
            h('path', { d: 'M12.6 8 A4.6 4.6 0 1 1 8 3.4 H10.4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' }),
            h('path', { d: 'M8.8 1.6 L10.8 3.4 L8.8 5.2', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }),
          )
        case 'folder':
          return h('svg', base,
            h('path', { d: 'M2 4.6 A1.4 1.4 0 0 1 3.4 3.2 H6 L7.4 5 H12.6 A1.4 1.4 0 0 1 14 6.4 V11.4 A1.4 1.4 0 0 1 12.6 12.8 H3.4 A1.4 1.4 0 0 1 2 11.4 Z', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinejoin: 'round' }),
          )
        case 'message':
          return h('svg', base,
            h('path', { d: 'M2.4 3.6 H13.6 V10.4 H8.4 L5.4 13 V10.4 H2.4 Z', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinejoin: 'round' }),
          )
        case 'open':
          return h('svg', base,
            stroke('M9 2.8 H13.2 V7'),
            stroke('M13.2 2.8 L7.4 8.6'),
            stroke('M12.4 9.6 V12.6 H3.4 V3.6 H6.4'),
          )
        default:
          return h('svg', base)
      }
    }

    function Button({ label, icon, variant, onClick, disabled }) {
      return h('button', {
        type: 'button',
        className: 'dsh-tq-btn is-' + (variant || 'ghost'),
        disabled: disabled === true,
        onClick,
      }, icon === undefined ? null : h(Icon, { name: icon, size: 14 }), h('span', null, label))
    }

    function IconButton({ icon, label, onClick, disabled, danger }) {
      return h('button', {
        type: 'button',
        className: 'dsh-tq-iconbtn' + (danger === true ? ' is-danger' : ''),
        'aria-label': label,
        title: label,
        disabled: disabled === true,
        onClick: (event) => {
          event.stopPropagation()
          onClick()
        },
      }, h(Icon, { name: icon, size: 14 }))
    }

    function Progress({ done, total, label }) {
      const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0
      return h('div', {
        className: 'dsh-tq-progress',
        role: 'progressbar',
        'aria-label': label,
        'aria-valuemin': 0,
        'aria-valuemax': total,
        'aria-valuenow': done,
        'aria-valuetext': label,
      }, h('span', { style: { width: percent + '%' } }))
    }

    function StatusChip({ status, t }) {
      const key = {
        waiting: 'status.waiting',
        running: 'status.running',
        paused: 'status.paused',
        completed: 'status.completed',
        failed: 'status.failed',
      }[status] || 'status.waiting'
      return h('span', { className: 'dsh-tq-chip is-' + status }, t(key))
    }

    function TargetChip({ task, sessionsById, archivedSessionIds, t }) {
      const sessionId = targetSessionId(task)
      const row = sessionId === undefined ? undefined : sessionsById[sessionId]
      const label = row === undefined
        ? sessionId === undefined ? t('target.new') : sessionId
        : row.displayTitle || sessionId
      const archived = sessionId !== undefined
        && Array.isArray(archivedSessionIds)
        && archivedSessionIds.includes(sessionId)
      const running = row !== undefined && row.running === true
      return h('span', {
        className: 'dsh-tq-target' + (archived ? ' is-archived' : ''),
        title: sessionId === undefined
          ? t('task.newSession')
          : archived ? t('target.archived') : (row === undefined ? t('target.missing') : label),
      },
      h(Icon, { name: archived ? 'alert' : running ? 'dot' : 'message', size: 11 }),
      h('span', { className: 'dsh-tq-target-text' }, archived ? label + ' · ' + t('target.archived') : label),
      )
    }

    function TaskEditor({ draft, setDraft, workspaces, sessionsById, archivedSessionIds, error, onSave, onCancel, t }) {
      const workspace = workspaces.find(item => item.workspaceId === draft.workspaceId)
      const sessionIds = workspace === undefined ? [] : workspace.sessionIds
      const archived = new Set(Array.isArray(archivedSessionIds) ? archivedSessionIds : [])
      const options = []
      for (const sessionId of sessionIds) {
        const row = sessionsById[sessionId]
        if (row === undefined || row.parentId !== undefined || archived.has(sessionId)) continue
        options.push({ value: sessionId, label: row.displayTitle || sessionId })
      }
      if (draft.targetKind === 'session' && draft.targetSessionId !== '' && !options.some(option => option.value === draft.targetSessionId)) {
        const row = sessionsById[draft.targetSessionId]
        const label = row === undefined ? draft.targetSessionId : row.displayTitle
        options.push({
          value: draft.targetSessionId,
          label: archived.has(draft.targetSessionId) ? label + ' · ' + t('target.archived') : label,
        })
      }
      const targetValue = draft.targetKind === 'new' ? 'new' : draft.targetSessionId

      const updateMessage = (index, text) => {
        setDraft(current => ({
          ...current,
          messages: current.messages.map((message, messageIndex) => (
            messageIndex === index ? { ...message, text } : message
          )),
        }))
      }
      const removeMessage = (index) => {
        setDraft(current => ({
          ...current,
          messages: current.messages.length === 1
            ? current.messages
            : current.messages.filter((_, messageIndex) => messageIndex !== index),
        }))
      }
      const addMessage = () => {
        setDraft(current => current.messages.length >= MAX_MESSAGES
          ? current
          : { ...current, messages: [...current.messages, { key: uid(), text: '' }] })
      }

      return h('div', { className: 'dsh-tq-editor' },
        h('div', { className: 'dsh-tq-editor-head' },
          h('h3', { className: 'dsh-tq-editor-title' }, t(draft.taskId === null ? 'action.add' : 'action.edit')),
          h(IconButton, { icon: 'close', label: t('action.cancel'), onClick: onCancel }),
        ),
        h('div', { className: 'dsh-tq-editor-fields' },
          h('label', { className: 'dsh-tq-field' },
            h('span', { className: 'dsh-tq-field-label' }, t('field.workspace')),
            h('select', {
              className: 'dsh-tq-select',
              value: draft.workspaceId,
              onChange: (event) => setDraft(current => ({
                ...current,
                workspaceId: event.target.value,
                targetKind: 'new',
                targetSessionId: '',
              })),
            }, workspaces.map(item => h('option', { key: item.workspaceId, value: item.workspaceId },
              item.title || basename(item.path) || item.path))),
          ),
          h('label', { className: 'dsh-tq-field' },
            h('span', { className: 'dsh-tq-field-label' }, t('field.target')),
            h('select', {
              className: 'dsh-tq-select',
              value: targetValue,
              onChange: (event) => {
                const value = event.target.value
                setDraft(current => (value === 'new'
                  ? { ...current, targetKind: 'new', targetSessionId: '' }
                  : { ...current, targetKind: 'session', targetSessionId: value }))
              },
            },
            h('option', { value: 'new' }, t('target.new')),
            options.map(option => h('option', { key: option.value, value: option.value }, option.label)),
            ),
          ),
        ),
        draft.targetKind === 'new'
          ? h('p', { className: 'dsh-tq-hint' }, t('field.newSessionHint'))
          : null,
        h('label', { className: 'dsh-tq-field' },
          h('span', { className: 'dsh-tq-field-label' }, t('field.title')),
          h('input', {
            className: 'dsh-tq-input',
            type: 'text',
            value: draft.title,
            placeholder: t('field.titlePlaceholder'),
            autoFocus: true,
            maxLength: 120,
            onChange: event => setDraft(current => ({ ...current, title: event.target.value })),
          }),
        ),
        h('div', { className: 'dsh-tq-field' },
          h('span', { className: 'dsh-tq-field-label' }, t('field.messages')),
          h('div', { className: 'dsh-tq-editor-messages' },
            draft.messages.map((message, index) => h('div', { key: message.key, className: 'dsh-tq-editor-message' },
              h('div', { className: 'dsh-tq-editor-message-head' },
                h('span', { className: 'dsh-tq-editor-message-label' }, t('field.message', { index: index + 1 })),
                draft.messages.length > 1
                  ? h(IconButton, { icon: 'trash', label: t('action.removeMessage'), onClick: () => removeMessage(index) })
                  : null,
              ),
              h('textarea', {
                className: 'dsh-tq-textarea',
                rows: 3,
                value: message.text,
                'aria-label': t('field.message', { index: index + 1 }),
                placeholder: t('field.messagePlaceholder'),
                onChange: event => updateMessage(index, event.target.value),
                onKeyDown: (event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                    event.preventDefault()
                    onSave()
                  }
                },
              }),
            )),
            h('div', { className: 'dsh-tq-editor-addrow' },
              h(Button, {
                label: t('action.addMessage'),
                icon: 'plus',
                variant: 'ghost',
                disabled: draft.messages.length >= MAX_MESSAGES,
                onClick: addMessage,
              }),
              h('span', { className: 'dsh-tq-hint' }, draft.messages.length >= MAX_MESSAGES
                ? t('field.maxReached', { max: MAX_MESSAGES })
                : t('field.hint')),
            ),
          ),
        ),
        error === null ? null : h('p', { className: 'dsh-tq-error', role: 'alert' }, error),
        h('div', { className: 'dsh-tq-editor-actions' },
          h(Button, { label: t('action.cancel'), variant: 'outline', onClick: onCancel }),
          h(Button, {
            label: t(draft.taskId === null ? 'action.save' : 'action.update'),
            icon: 'check',
            variant: 'primary',
            onClick: onSave,
          }),
        ),
      )
    }

    function TaskCard({
      task, index, count, workspaceId, runtime, paused, editLocked, sessionsById, archivedSessionIds, expanded,
      confirming, onToggle, onEdit, onDelete, onConfirmDelete, onCancelDelete,
      onRetry, onMove, onOpen, t,
    }) {
      const status = taskStatus(task, runtime.activeTaskId, paused)
      const stats = taskStats(task)
      const editable = task.messages.every(message => message.status === 'pending')
        && runtime.activeTaskId !== task.id
        && editLocked !== true
      const sessionId = targetSessionId(task)
      const sessionRow = sessionId === undefined ? undefined : sessionsById[sessionId]
      const archived = sessionId !== undefined
        && Array.isArray(archivedSessionIds)
        && archivedSessionIds.includes(sessionId)
      const openable = sessionId !== undefined && sessionRow !== undefined && !archived
      const failure = task.messages.find(message => message.status === 'failed' && typeof message.error === 'string')
      return h('div', { className: 'dsh-tq-task is-' + status },
        h('div', { className: 'dsh-tq-task-head' },
          h('button', {
            type: 'button',
            className: 'dsh-tq-expand',
            'aria-label': t(expanded ? 'action.collapse' : 'action.expand'),
            'aria-expanded': expanded,
            title: t(expanded ? 'action.collapse' : 'action.expand'),
            onClick: () => onToggle(),
          }, h(Icon, { name: expanded ? 'chevronDown' : 'chevronRight', size: 14 })),
          h('div', { className: 'dsh-tq-task-main' },
            h('div', { className: 'dsh-tq-task-titleline' },
              h('span', { className: 'dsh-tq-index' }, String(index + 1).padStart(2, '0')),
              h('span', { className: 'dsh-tq-task-title', title: taskTitle(task, index + 1, t) }, taskTitle(task, index + 1, t)),
              h(StatusChip, { status, t }),
            ),
            h('div', { className: 'dsh-tq-task-meta' },
              h(TargetChip, { task, sessionsById, archivedSessionIds, t }),
              h('span', { className: 'dsh-tq-meta-sep' }, '·'),
              h('span', null, t('task.messages', { count: stats.total })),
              h('span', { className: 'dsh-tq-meta-sep' }, '·'),
              h('span', null, t('task.progress', { done: stats.done, total: stats.total })),
            ),
            stats.total > 0 && status !== 'waiting'
              ? h(Progress, { done: stats.done, total: stats.total, label: t('task.progress', { done: stats.done, total: stats.total }) })
              : null,
            failure === undefined
              ? null
              : h('p', { className: 'dsh-tq-task-error', role: 'alert' },
                h(Icon, { name: 'alert', size: 12 }), h('span', null, failure.error)),
          ),
          h('div', { className: 'dsh-tq-task-actions' },
            openable ? h(IconButton, { icon: 'open', label: t('action.openSession'), onClick: onOpen }) : null,
            h(IconButton, { icon: 'arrowUp', label: t('action.up'), disabled: index === 0, onClick: () => onMove(-1) }),
            h(IconButton, { icon: 'arrowDown', label: t('action.down'), disabled: index === count - 1, onClick: () => onMove(1) }),
            editable ? h(IconButton, { icon: 'edit', label: t('action.edit'), onClick: onEdit }) : null,
            status === 'failed' ? h(IconButton, { icon: 'retry', label: t('action.retry'), onClick: onRetry }) : null,
            confirming
              ? h('button', { type: 'button', className: 'dsh-tq-confirm', onClick: onConfirmDelete }, t('action.confirmDelete'))
              : null,
            h(IconButton, {
              icon: confirming ? 'close' : 'trash',
              label: confirming ? t('action.cancelDelete') : t('action.delete'),
              danger: !confirming,
              onClick: confirming ? onCancelDelete : onDelete,
            }),
          ),
        ),
        expanded
          ? h('div', { className: 'dsh-tq-messages' },
            task.messages.map((message, messageIndex) => h('div', {
              key: message.id,
              className: 'dsh-tq-message is-' + message.status,
            },
            h('span', { className: 'dsh-tq-message-index' }, String(messageIndex + 1)),
            h('span', { className: 'dsh-tq-message-text', title: message.text }, message.text),
            h('span', {
              className: 'dsh-tq-message-status',
              'aria-label': t({
                pending: 'status.pending',
                sending: 'status.sending',
                sent: 'status.sent',
                done: 'status.completed',
                failed: 'status.failed',
              }[message.status] || 'status.pending'),
            }, message.status === 'done'
              ? h(Icon, { name: 'check', size: 12 })
              : message.status === 'failed'
                ? h(Icon, { name: 'cross', size: 12 })
                : message.status === 'sending'
                  ? h(Icon, { name: 'spinner', size: 12 })
                  : message.status === 'sent'
                    ? h(Icon, { name: 'check', size: 12 })
                    : h(Icon, { name: 'dot', size: 12 })),
            )))
          : null,
      )
    }

    function WorkspaceSection({
      workspace, queue, runtime, sessionsById, archivedSessionIds, expandedIds, confirmingId,
      onToggleExpanded, onEdit, onDelete, onConfirmDelete, onCancelDelete,
      onRetry, onMove, onOpen, onTogglePause, onClearFinished, onAddTask, addDisabled,
      orphan, onDeleteQueue, editLocked, t,
    }) {
      const stats = queueStats(queue)
      const started = queue.started === true
      const allDone = stats.tasks > 0 && stats.pending === 0 && stats.failed === 0
      const stateKey = allDone && !queue.paused
        ? 'queue.completed'
        : !started
          ? 'queue.suspended'
          : queue.paused
            ? 'queue.paused'
            : runtime.phase === 'idle'
              ? 'queue.idle'
              : 'queue.running'
      const stateDot = stateKey === 'queue.completed'
        ? 'done'
        : stateKey === 'queue.paused'
          ? 'paused'
          : stateKey === 'queue.running'
            ? 'running'
            : 'idle'
      const stateClass = stateKey === 'queue.paused' || stateKey === 'queue.suspended' ? 'is-paused' : 'is-running'
      const waitingTarget = runtime.targetSessionId === null || runtime.targetSessionId === undefined
        ? null
        : (sessionsById[runtime.targetSessionId] && sessionsById[runtime.targetSessionId].displayTitle)
          || runtime.targetSessionId
      const phaseKey = !started || queue.paused
        ? null
        : runtime.phase === 'waiting'
          ? 'phase.waiting'
          : runtime.phase === 'sending'
            ? 'phase.sending'
            : runtime.phase === 'running'
              ? 'phase.running'
              : runtime.phase === 'preparing'
                ? 'phase.preparing'
                : null
      return h('section', { className: 'dsh-tq-section' },
        h('div', { className: 'dsh-tq-section-head' },
          h('div', { className: 'dsh-tq-section-titleblock' },
            h('div', { className: 'dsh-tq-section-titleline' },
              h(Icon, { name: 'folder', size: 15 }),
              h('h2', { className: 'dsh-tq-section-title' }, workspace.title || basename(workspace.path) || workspace.path),
              h('span', { className: 'dsh-tq-section-path', title: workspace.path }, workspace.path),
            ),
            h('div', { className: 'dsh-tq-section-meta' },
              h('span', { className: 'dsh-tq-queue-state ' + stateClass },
                h('span', { className: 'dsh-tq-dot is-' + stateDot, 'aria-hidden': true }),
                t(stateKey),
              ),
              phaseKey === null ? null : h('span', { className: 'dsh-tq-phase' }, t(phaseKey)),
              h('span', { className: 'dsh-tq-meta-sep' }, '·'),
              h('span', null, t('summary.tasks', { count: stats.tasks })),
              h('span', { className: 'dsh-tq-meta-sep' }, '·'),
              h('span', null, t('summary.pending', { count: stats.pending })),
              stats.completedTasks > 0
                ? h('span', null, h('span', { className: 'dsh-tq-meta-sep' }, '·'), t('summary.done', { count: stats.completedTasks }))
                : null,
            ),
          ),
          h('div', { className: 'dsh-tq-section-actions' },
            stats.completedTasks > 0
              ? h(Button, { label: t('action.clearDone'), variant: 'ghost', onClick: () => onClearFinished(workspace.workspaceId) })
              : null,
            allDone
              ? null
              : h(Button, {
                label: !started ? t('action.start') : queue.paused ? t('action.resume') : t('action.pause'),
                icon: !started || queue.paused ? 'play' : 'pause',
                variant: 'outline',
                onClick: () => onTogglePause(workspace.workspaceId),
              }),
            orphan === true
              ? h('button', { type: 'button', className: 'dsh-tq-confirm', onClick: onDeleteQueue }, t('action.deleteQueue'))
              : h(Button, { label: t('action.add'), icon: 'plus', variant: 'outline', disabled: addDisabled === true, onClick: onAddTask }),
          ),
        ),
        queue.error === null || queue.error === undefined
          ? null
          : h('div', { className: 'dsh-tq-section-error', role: 'alert' },
            h(Icon, { name: 'alert', size: 13 }), h('span', null, queue.error)),
        started && !queue.paused && runtime.phase === 'waiting'
          ? h('div', { className: 'dsh-tq-section-note', role: 'status' },
            h(Icon, { name: 'spinner', size: 13 }),
            h('span', null, waitingTarget === null
              ? t('queue.waitingHint')
              : t('queue.waitingTarget', { target: waitingTarget })))
          : null,
        h('div', { className: 'dsh-tq-section-body' },
          queue.tasks.map((task, index) => h(TaskCard, {
            key: task.id,
            task,
            index,
            count: queue.tasks.length,
            workspaceId: workspace.workspaceId,
            runtime,
            paused: queue.paused,
            editLocked: editLocked === true,
            sessionsById,
            archivedSessionIds,
            expanded: expandedIds.has(task.id),
            confirming: confirmingId === task.id,
            onToggle: () => onToggleExpanded(task.id),
            onEdit: () => onEdit(workspace.workspaceId, task),
            onDelete: () => onDelete(task.id),
            onConfirmDelete: () => onConfirmDelete(workspace.workspaceId, task.id),
            onCancelDelete: () => onCancelDelete(),
            onRetry: () => onRetry(workspace.workspaceId, task.id),
            onMove: delta => onMove(workspace.workspaceId, task.id, delta),
            onOpen: () => onOpen(targetSessionId(task)),
            t,
          })),
        ),
      )
    }

    function TaskQueuePage(props) {
      const { useTaskQueue, useWorkspaces, useSessions, api, t } = props
      const queues = useTaskQueue(state => state.queues)
      const runtimeTable = useTaskQueue(state => state.runtime)
      const notice = useTaskQueue(state => state.notice)
      const access = useTaskQueue(state => state.access)
      const foreignWrite = useTaskQueue(state => state.foreignWrite)
      const scheduler = useTaskQueue(state => state.scheduler)
      const workspaces = useWorkspaces(state => state.items)
      const workspacePhase = useWorkspaces(state => state.phase)
      const workspaceState = useWorkspaces(state => state.state)
      const workspaceError = useWorkspaces(state => state.error)
      const archivedSessionIds = useWorkspaces(state => state.archivedSessionIds)
      const sessionsById = useSessions(state => state.byId)
      const [draft, setDraft] = useState(null)
      const [error, setError] = useState(null)
      const [expandedIds, setExpandedIds] = useState(() => new Set())
      const [confirming, setConfirming] = useState(null)

      useEffect(() => {
        const onKeyDown = (event) => {
          if (event.key !== 'Escape' || event.defaultPrevented) return
          if (draft !== null) {
            setDraft(null)
            setError(null)
          } else if (confirming !== null) {
            setConfirming(null)
          }
        }
        document.addEventListener('keydown', onKeyDown)
        return () => document.removeEventListener('keydown', onKeyDown)
      }, [draft, confirming])

      const rows = []
      let totalTasks = 0
      let totalPending = 0
      for (const workspace of workspaces) {
        const queue = queues[workspace.workspaceId]
        if (queue === undefined || queue.tasks.length === 0) continue
        const stats = queueStats(queue)
        totalTasks += stats.tasks
        totalPending += stats.pending
        rows.push({ workspace, queue })
      }
      const knownWorkspaceIds = new Set(workspaces.map(workspace => workspace.workspaceId))
      const orphanRows = Object.entries(queues).filter(([workspaceId, queue]) => (
        !knownWorkspaceIds.has(workspaceId) && queue.tasks.length > 0
      ))
      for (const [, queue] of orphanRows) {
        const stats = queueStats(queue)
        totalTasks += stats.tasks
        totalPending += stats.pending
      }

      const startNew = (workspaceId) => {
        if (draft !== null) return
        if (workspaces.length === 0) {
          api.notify('error', t('page.noWorkspace'))
          return
        }
        const target = workspaces.find(item => item.workspaceId === workspaceId) || workspaces[0]
        setError(null)
        setDraft({
          mode: 'new',
          taskId: null,
          workspaceId: target.workspaceId,
          targetKind: 'new',
          targetSessionId: '',
          title: '',
          messages: [{ key: uid(), text: '' }],
        })
      }

      const startEdit = (workspaceId, task) => {
        if (draft !== null) return
        if (!task.messages.every(message => message.status === 'pending')) return
        setError(null)
        setDraft({
          mode: 'edit',
          taskId: task.id,
          workspaceId,
          targetKind: task.target.kind,
          targetSessionId: task.target.kind === 'session' ? task.target.sessionId : '',
          title: task.title,
          messages: task.messages.map(message => ({ key: message.id, text: message.text })),
        })
      }

      const saveDraft = () => {
        const cleaned = draft.messages.map(message => message.text.trim()).filter(text => text !== '')
        if (cleaned.length === 0) {
          setError(t('error.emptyMessages'))
          return
        }
        if (cleaned.length > MAX_MESSAGES) {
          setError(t('error.tooMany', { max: MAX_MESSAGES }))
          return
        }
        const target = draft.targetKind === 'session'
          ? { kind: 'session', sessionId: draft.targetSessionId }
          : { kind: 'new' }
        const ok = draft.taskId === null
          ? api.addTask(draft.workspaceId, { title: draft.title, target, messages: cleaned })
          : api.updateTask(draft.workspaceId, draft.taskId, { title: draft.title, target, messages: cleaned })
        if (!ok) {
          setError(t('error.emptyMessages'))
          return
        }
        setDraft(null)
        setError(null)
      }

      const toggleExpanded = (taskId) => {
        setExpandedIds((current) => {
          const next = new Set(current)
          if (next.has(taskId)) next.delete(taskId)
          else next.add(taskId)
          return next
        })
      }

      const requestDelete = (taskId) => {
        if (confirming === taskId) return
        setConfirming(taskId)
      }

      const confirmDelete = (workspaceId, taskId) => {
        setConfirming(null)
        api.removeTask(workspaceId, taskId)
      }

      const cancelDelete = () => {
        setConfirming(null)
      }

      return h('div', { className: 'dsh-tq-page' },
        h('div', { className: 'dsh-tq-inner' },
          h('div', { className: 'dsh-tq-page-head' },
            h('div', { className: 'dsh-tq-page-titleblock' },
              h('h1', { className: 'dsh-tq-page-title' }, t('page.title')),
              h('p', { className: 'dsh-tq-page-subtitle' }, t('page.subtitle')),
              rows.length > 0
                ? h('p', { className: 'dsh-tq-page-summary' }, t('page.summary', { tasks: totalTasks, pending: totalPending }))
                : null,
            ),
            h('div', { className: 'dsh-tq-page-actions' },
              h(Button, {
                label: t('page.new'),
                icon: 'plus',
                variant: 'primary',
                disabled: workspaces.length === 0 || draft !== null,
                onClick: () => startNew(),
              }),
            ),
          ),
          access === false
            ? h('div', { className: 'dsh-tq-banner is-error', role: 'alert' },
              h(Icon, { name: 'alert', size: 15 }), h('span', null, t('page.accessDenied')))
            : null,
          workspaceState === 'error'
            ? h('div', { className: 'dsh-tq-banner is-error', role: 'alert' },
              h(Icon, { name: 'alert', size: 15 }),
              h('span', null, t('page.workspaceError', {
                message: workspaceError !== null && workspaceError !== undefined && workspaceError.message
                  ? workspaceError.message
                  : '',
              })))
            : null,
          foreignWrite === true
            ? h('div', { className: 'dsh-tq-banner is-warn', role: 'status' },
              h(Icon, { name: 'alert', size: 15 }), h('span', null, t('page.foreignWrite')))
            : null,
          notice === null
            ? null
            : h('div', {
              key: notice.nonce,
              className: 'dsh-tq-banner is-' + (notice.kind === 'error' ? 'error' : 'info'),
              role: notice.kind === 'error' ? 'alert' : 'status',
            }, h(Icon, { name: notice.kind === 'error' ? 'alert' : 'check', size: 15 }), h('span', null, notice.text)),
          draft !== null
            ? h(TaskEditor, {
              draft,
              setDraft,
              workspaces,
              sessionsById,
              archivedSessionIds,
              error,
              onSave: saveDraft,
              onCancel: () => {
                setDraft(null)
                setError(null)
              },
              t,
            })
            : null,
          workspaceState !== 'error' && workspacePhase === 'pending' && workspaces.length === 0
            ? h('p', { className: 'dsh-tq-loading' }, t('page.loading'))
            : null,
          workspaceState !== 'error' && workspacePhase === 'ready' && workspaces.length === 0
            ? h('div', { className: 'dsh-tq-empty' },
              h('div', { className: 'dsh-tq-empty-icon', 'aria-hidden': true }, h(Icon, { name: 'folder', size: 26 })),
              h('h2', { className: 'dsh-tq-empty-title' }, t('page.noWorkspace')),
            )
            : null,
          workspaceState !== 'error' && rows.length === 0 && orphanRows.length === 0 && (draft === null) && workspaces.length > 0
            ? h('div', { className: 'dsh-tq-empty' },
              h('div', { className: 'dsh-tq-empty-icon', 'aria-hidden': true }, h(Icon, { name: 'queue', size: 26 })),
              h('h2', { className: 'dsh-tq-empty-title' }, t('empty.title')),
              h('p', { className: 'dsh-tq-empty-hint' }, t('empty.hint')),
              h(Button, { label: t('empty.action'), icon: 'plus', variant: 'primary', onClick: () => startNew() }),
            )
            : null,
          rows.map(({ workspace, queue }) => h(WorkspaceSection, {
            key: workspace.workspaceId,
            workspace,
            queue,
            runtime: runtimeTable[workspace.workspaceId] || RUNTIME_DEFAULTS,
            sessionsById,
            archivedSessionIds,
            expandedIds,
            confirmingId: confirming,
            onToggleExpanded: toggleExpanded,
            onEdit: startEdit,
            onDelete: requestDelete,
            onConfirmDelete: confirmDelete,
            onCancelDelete: cancelDelete,
            onRetry: (workspaceId, taskId) => api.retryTask(workspaceId, taskId),
            onMove: (workspaceId, taskId, delta) => api.moveTask(workspaceId, taskId, delta),
            onOpen: (sessionId) => {
              if (sessionId !== undefined) api.openSession(sessionId)
            },
            onTogglePause: workspaceId => api.togglePause(workspaceId),
            onClearFinished: workspaceId => api.clearFinished(workspaceId),
            onAddTask: () => startNew(workspace.workspaceId),
            addDisabled: draft !== null,
            editLocked: draft !== null,
            t,
          })),
          orphanRows.map(([workspaceId, queue]) => h(WorkspaceSection, {
            key: 'orphan:' + workspaceId,
            workspace: {
              workspaceId,
              title: t('page.orphanWorkspace'),
              path: workspaceId,
              sessionIds: [],
            },
            queue,
            runtime: runtimeTable[workspaceId] || RUNTIME_DEFAULTS,
            sessionsById,
            archivedSessionIds,
            expandedIds,
            confirmingId: confirming,
            onToggleExpanded: toggleExpanded,
            onEdit: startEdit,
            onDelete: requestDelete,
            onConfirmDelete: confirmDelete,
            onCancelDelete: cancelDelete,
            onRetry: (id, taskId) => api.retryTask(id, taskId),
            onMove: (id, taskId, delta) => api.moveTask(id, taskId, delta),
            onOpen: (sessionId) => {
              if (sessionId !== undefined) api.openSession(sessionId)
            },
            onTogglePause: id => api.togglePause(id),
            onClearFinished: id => api.clearFinished(id),
            onAddTask: () => {},
            addDisabled: true,
            orphan: true,
            onDeleteQueue: () => api.removeQueue(workspaceId),
            editLocked: draft !== null,
            t,
          })),
          h('div', { className: 'dsh-tq-page-foot' },
            h('span', null, 'v' + PLUGIN_VERSION),
            h('span', { className: 'dsh-tq-meta-sep' }, '·'),
            h('span', { className: scheduler === true ? 'dsh-tq-foot-ok' : 'dsh-tq-foot-bad' },
              scheduler === true ? t('footer.schedulerOn') : t('footer.schedulerOff')),
            h('span', { className: 'dsh-tq-meta-sep' }, '·'),
            h('span', null, access === true
              ? t('footer.accessOk')
              : access === false ? t('footer.accessDenied') : t('footer.accessChecking')),
            h('span', { className: 'dsh-tq-meta-sep' }, '·'),
            h('button', {
              type: 'button',
              className: 'dsh-tq-link',
              onClick: () => api.restartScheduler(),
            }, t('footer.restart')),
            h('span', { className: 'dsh-tq-meta-sep' }, '·'),
            h('button', {
              type: 'button',
              className: 'dsh-tq-link',
              onClick: () => window.location.reload(),
            }, t('footer.reload')),
          ),
        ),
      )
    }

    function TaskQueuePanelIcon({ size }) {
      return h(Icon, { name: 'queue', size })
    }

    const CSS = `
.dsh-tq-icon { display: inline-block; flex: none; vertical-align: middle; }
.dsh-tq-page { height: 100%; overflow: auto; scrollbar-gutter: stable; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
.dsh-tq-inner { box-sizing: border-box; max-width: 960px; margin: 0 auto;
  padding: calc(var(--dsh-frame-top-clearance, 0px) + 28px) 32px 56px; }
.dsh-tq-page-head { display: flex; align-items: flex-start; gap: 16px; margin-bottom: 20px; }
.dsh-tq-page-titleblock { flex: 1; min-width: 0; }
.dsh-tq-page-title { margin: 0; font-size: 20px; line-height: 1.3; font-weight: 600; }
.dsh-tq-page-subtitle { margin: 6px 0 0; font-size: 13px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }
.dsh-tq-page-summary { margin: 6px 0 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.dsh-tq-page-actions { display: flex; align-items: center; gap: 8px; flex: none; }
.dsh-tq-btn { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 11px;
  border: 1px solid transparent; border-radius: var(--dsw-radius-md); background: transparent;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 12.5px; line-height: 1; cursor: pointer;
  white-space: nowrap; }
.dsh-tq-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-tq-btn:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dsh-tq-btn:disabled { opacity: 0.4; cursor: default; }
.dsh-tq-btn.is-primary { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
.dsh-tq-btn.is-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
.dsh-tq-btn.is-outline { border: 0.5px solid transparent; box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l3); }
.dsh-tq-btn.is-ghost { color: var(--dsw-alias-label-secondary); }
.dsh-tq-iconbtn { display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px;
  padding: 0; border: 1px solid transparent; border-radius: var(--dsw-radius-sm); background: transparent;
  color: var(--dsw-alias-label-secondary); cursor: pointer; flex: none; }
.dsh-tq-iconbtn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-tq-iconbtn.is-danger:hover:not(:disabled) { color: var(--dsw-alias-state-error-primary); }
.dsh-tq-iconbtn:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.dsh-tq-iconbtn:disabled { opacity: 0.35; cursor: default; }
.dsh-tq-banner { display: flex; align-items: flex-start; gap: 8px; margin: 0 0 14px;
  padding: 9px 11px; border-radius: var(--dsw-radius-md); font-size: 12.5px; line-height: 1.5;
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.dsh-tq-banner.is-error { color: var(--dsw-alias-state-error-primary); }
.dsh-tq-banner.is-warn { color: var(--dsw-alias-state-warn-primary); }
.dsh-tq-loading { margin: 40px 0; text-align: center; color: var(--dsw-alias-label-secondary); font-size: 13px; }
.dsh-tq-editor { margin-bottom: 18px; padding: 16px 18px 18px; border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-panel); background: var(--dsw-alias-bg-layer-1); }
.dsh-tq-editor-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 12px; }
.dsh-tq-editor-title { margin: 0; font-size: 15px; font-weight: 600; }
.dsh-tq-editor-fields { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.dsh-tq-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.dsh-tq-field-label { font-size: 11.5px; color: var(--dsw-alias-label-secondary); }
.dsh-tq-input, .dsh-tq-select, .dsh-tq-textarea { box-sizing: border-box; width: 100%; padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 13px; line-height: 1.55; outline: none; }
.dsh-tq-select { cursor: pointer; }
.dsh-tq-textarea { resize: vertical; }
.dsh-tq-input:focus, .dsh-tq-select:focus, .dsh-tq-textarea:focus { border-color: var(--dsw-alias-brand-primary); }
.dsh-tq-hint { margin: 6px 0 0; font-size: 11.5px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
.dsh-tq-editor-messages { display: flex; flex-direction: column; gap: 8px; }
.dsh-tq-editor-message { display: flex; flex-direction: column; gap: 5px; }
.dsh-tq-editor-message-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.dsh-tq-editor-message-label { font-size: 11.5px; color: var(--dsw-alias-label-secondary); }
.dsh-tq-editor-addrow { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.dsh-tq-editor-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 14px; }
.dsh-tq-error { margin: 10px 0 0; color: var(--dsw-alias-state-error-primary); font-size: 12.5px; line-height: 1.5; }
.dsh-tq-section { margin-bottom: 18px; border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-panel); background: var(--dsw-alias-bg-layer-1); overflow: hidden; }
.dsh-tq-section-head { display: flex; align-items: flex-start; gap: 12px; padding: 14px 16px;
  border-bottom: 1px solid var(--dsw-alias-border-l1); }
.dsh-tq-section-titleblock { flex: 1; min-width: 0; }
.dsh-tq-section-titleline { display: flex; align-items: center; gap: 7px; min-width: 0; }
.dsh-tq-section-title { margin: 0; font-size: 14.5px; line-height: 1.4; font-weight: 600; white-space: nowrap;
  overflow: hidden; text-overflow: ellipsis; }
.dsh-tq-section-path { font-size: 11.5px; color: var(--dsw-alias-label-tertiary); white-space: nowrap;
  overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.dsh-tq-section-meta { display: flex; align-items: center; gap: 6px; margin-top: 5px; flex-wrap: wrap;
  font-size: 11.5px; color: var(--dsw-alias-label-secondary); }
.dsh-tq-queue-state { display: inline-flex; align-items: center; gap: 5px; }
.dsh-tq-queue-state.is-paused { color: var(--dsw-alias-state-warn-primary); }
.dsh-tq-phase { color: var(--dsw-alias-label-tertiary); }
.dsh-tq-meta-sep { opacity: 0.5; }
.dsh-tq-section-actions { display: flex; align-items: center; gap: 7px; flex: none; flex-wrap: wrap; justify-content: flex-end; }
.dsh-tq-section-error { display: flex; align-items: flex-start; gap: 6px; padding: 8px 16px;
  border-bottom: 1px solid var(--dsw-alias-border-l1); font-size: 12px; line-height: 1.5;
  color: var(--dsw-alias-state-error-primary); background: var(--dsw-alias-bg-layer-2); }
.dsh-tq-section-note { display: flex; align-items: flex-start; gap: 6px; padding: 8px 16px;
  border-bottom: 1px solid var(--dsw-alias-border-l1); font-size: 12px; line-height: 1.5;
  color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); }
.dsh-tq-section-body { display: flex; flex-direction: column; }
.dsh-tq-task { border-top: 1px solid var(--dsw-alias-border-l1); }
.dsh-tq-task:first-child { border-top: 0; }
.dsh-tq-task.is-running { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 4%, transparent); }
.dsh-tq-task.is-failed { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 4%, transparent); }
.dsh-tq-task-head { display: flex; align-items: flex-start; gap: 4px; padding: 9px 12px 9px 10px; }
.dsh-tq-expand { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px;
  padding: 0; margin-top: 2px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent;
  color: var(--dsw-alias-label-secondary); cursor: pointer; flex: none; }
.dsh-tq-expand:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-tq-expand:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.dsh-tq-task-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 5px; }
.dsh-tq-task-titleline { display: flex; align-items: center; gap: 7px; min-width: 0; }
.dsh-tq-index { color: var(--dsw-alias-label-tertiary); font-size: 11px; font-variant-numeric: tabular-nums; flex: none; }
.dsh-tq-task-title { font-size: 13.5px; font-weight: 500; line-height: 1.4; overflow: hidden;
  text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 0 1 auto; }
.dsh-tq-chip { display: inline-flex; align-items: center; height: 18px; padding: 0 7px; border-radius: 999px;
  font-size: 11px; line-height: 1; flex: none; background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary); }
.dsh-tq-chip.is-running { color: var(--dsw-alias-brand-primary); }
.dsh-tq-chip.is-paused { color: var(--dsw-alias-state-warn-primary); }
.dsh-tq-chip.is-completed { color: var(--dsw-alias-state-success-primary); }
.dsh-tq-chip.is-failed { color: var(--dsw-alias-state-error-primary); }
.dsh-tq-task-meta { display: flex; align-items: center; gap: 5px; font-size: 11.5px;
  color: var(--dsw-alias-label-secondary); flex-wrap: wrap; }
.dsh-tq-task-error { display: flex; align-items: flex-start; gap: 5px; margin: 2px 0 0;
  font-size: 11.5px; line-height: 1.5; color: var(--dsw-alias-state-error-primary); }
.dsh-tq-target { display: inline-flex; align-items: center; gap: 4px; height: 19px; max-width: 260px;
  padding: 0 6px; border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-fill-tsp-secondary, var(--dsw-alias-bg-layer-2));
  color: var(--dsw-alias-label-secondary); font-size: 11px; }
.dsh-tq-target-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-tq-target.is-archived { color: var(--dsw-alias-state-warn-primary); }
.dsh-tq-progress { height: 3px; border-radius: 2px; background: var(--dsw-alias-bg-layer-2);
  overflow: hidden; margin-top: 2px; }
.dsh-tq-progress > span { display: block; height: 100%; border-radius: 2px;
  background: var(--dsw-alias-brand-primary); transition: width 180ms ease; }
.dsh-tq-task.is-completed .dsh-tq-progress > span { background: var(--dsw-alias-state-success-primary); }
.dsh-tq-task.is-failed .dsh-tq-progress > span { background: var(--dsw-alias-state-error-primary); }
.dsh-tq-task-actions { display: flex; align-items: center; gap: 1px; flex: none; }
.dsh-tq-confirm { height: 24px; padding: 0 8px; border: 0; border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-interactive-bg-hover-danger); color: var(--dsw-alias-state-error-primary);
  font: inherit; font-size: 11.5px; line-height: 1; cursor: pointer; white-space: nowrap; }
.dsh-tq-confirm:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.dsh-tq-messages { display: flex; flex-direction: column; gap: 1px; border-top: 1px solid var(--dsw-alias-border-l1);
  padding: 7px 14px 9px 38px; background: var(--dsw-alias-bg-base); }
.dsh-tq-message { display: flex; align-items: flex-start; gap: 8px; padding: 4px 0; min-width: 0; }
.dsh-tq-message-index { width: 14px; flex: none; font-size: 10.5px; color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums; line-height: 1.6; }
.dsh-tq-message-text { flex: 1; min-width: 0; font-size: 12.5px; line-height: 1.6;
  color: var(--dsw-alias-label-secondary); display: -webkit-box; -webkit-line-clamp: 2;
  -webkit-box-orient: vertical; overflow: hidden; white-space: pre-wrap; word-break: break-word; }
.dsh-tq-message.is-done .dsh-tq-message-text { color: var(--dsw-alias-label-primary); }
.dsh-tq-message.is-failed .dsh-tq-message-text { color: var(--dsw-alias-state-error-primary); }
.dsh-tq-message-status { flex: none; color: var(--dsw-alias-label-secondary); display: inline-flex; padding-top: 2px; }
.dsh-tq-message.is-done .dsh-tq-message-status { color: var(--dsw-alias-state-success-primary); }
.dsh-tq-message.is-failed .dsh-tq-message-status { color: var(--dsw-alias-state-error-primary); }
.dsh-tq-message.is-sent .dsh-tq-message-status,
.dsh-tq-message.is-sending .dsh-tq-message-status { color: var(--dsw-alias-brand-primary); }
.dsh-tq-empty { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 8px;
  padding: 56px 20px 48px; }
.dsh-tq-empty-icon { display: inline-flex; align-items: center; justify-content: center; width: 52px; height: 52px;
  border-radius: 14px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-brand-primary); }
.dsh-tq-empty-title { margin: 4px 0 0; font-size: 15px; font-weight: 600; }
.dsh-tq-empty-hint { margin: 0 0 6px; max-width: 440px; font-size: 12.5px; line-height: 1.6;
  color: var(--dsw-alias-label-secondary); }
.dsh-tq-page-foot { display: flex; align-items: center; justify-content: center; flex-wrap: wrap;
  gap: 5px; margin-top: 26px; font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.dsh-tq-foot-ok { color: var(--dsw-alias-state-success-primary); }
.dsh-tq-foot-bad { color: var(--dsw-alias-state-error-primary); }
.dsh-tq-link { padding: 0; border: 0; background: transparent; color: var(--dsw-alias-brand-primary);
  font: inherit; font-size: 11px; line-height: 1.5; cursor: pointer; text-decoration: underline; }
.dsh-tq-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); flex: none; }
.dsh-tq-dot.is-running { background: var(--dsw-alias-brand-primary); animation: dsh-tq-pulse 1.4s ease-in-out infinite; }
.dsh-tq-dot.is-paused { background: var(--dsw-alias-state-warn-primary); }
.dsh-tq-dot.is-done { background: var(--dsw-alias-state-success-primary); }
.dsh-tq-dot.is-failed { background: var(--dsw-alias-state-error-primary); }
@keyframes dsh-tq-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }
@media (prefers-reduced-motion: reduce) {
  .dsh-tq-dot.is-running { animation: none; }
  .dsh-tq-progress > span { transition: none; }
}
@media (max-width: 767px) {
  .dsh-tq-inner { padding: 20px 16px 40px; }
  .dsh-tq-page-head { flex-direction: column; }
  .dsh-tq-page-actions { width: 100%; justify-content: flex-end; }
  .dsh-tq-editor-fields { grid-template-columns: 1fr; }
  .dsh-tq-section-head { flex-direction: column; }
  .dsh-tq-section-actions { width: 100%; justify-content: flex-start; }
  .dsh-tq-task-actions .dsh-tq-iconbtn { width: 24px; }
}
`

    const plugin = {
      inject: ['slots', 'locale', 'remote', 'remote.session', 'remoteAccess', 'sessions', 'workspaces', 'uiWorkspace'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        const store = createStore(readQueues())
        const actions = createActions(store, t)
        const runtime = createRuntime(ctx, store, actions, t)

        ctx.effect(() => {
          const element = document.createElement('style')
          element.setAttribute('data-dsh-task-queue', '')
          element.textContent = CSS
          document.head.appendChild(element)
          return () => element.remove()
        }, 'task-queue: styles')

        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'task-queue: dictionaries')
        ctx.effect(() => () => store.dispose(), 'task-queue: store')

        // A second tab may change the store; adopt it without writing it back.
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          const onStorage = (event) => {
            if (event.key !== STORAGE_KEY || typeof event.newValue !== 'string') return
            const queues = parseQueuesValue(event.newValue)
            if (queues !== null) store.adoptQueues(queues)
          }
          window.addEventListener('storage', onStorage)
          ctx.effect(() => () => window.removeEventListener('storage', onStorage), 'task-queue: storage sync')
        }

        // The queue belongs to the workspace, not to one Session: the panel is global and the
        // sidebar entry selects it. No Session-scoped trigger is registered.
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          inject: () => ({
            hooks: { taskQueue: store },
            api: {
              addTask: actions.addTask,
              updateTask: actions.updateTask,
              removeTask: actions.removeTask,
              moveTask: actions.moveTask,
              togglePause: actions.togglePause,
              retryTask: actions.retryTask,
              clearFinished: actions.clearFinished,
              removeQueue: actions.removeQueue,
              restartScheduler: () => {
                runtime.dispose()
                runtime.start()
                store.update(current => (current.scheduler === true ? current : { ...current, scheduler: true }))
                store.showNotice('info', t('notice.schedulerRestarted'))
              },
              openSession: sessionId => ctx.uiWorkspace.openSession(sessionId),
              notify: (kind, text) => store.showNotice(kind, text),
            },
          }),
        }, TaskQueuePage))

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 11,
          locale: NS,
          label: () => t('panel'),
        }, TaskQueuePanelIcon))

        // Scheduling is gated only by access. A page-level scheduler lock used
        // to prevent a second tab from running the same queue, but a stale lock
        // after a live plugin replacement could leave Start doing nothing; the
        // storage event above already synchronizes changes, and the panel warns
        // when another page writes.
        // Start the scheduler unconditionally: the Session Remote calls report
        // the real permission/state failure into the queue instead of leaving
        // Start silently doing nothing.
        runtime.start()
        store.update(current => (current.scheduler === true ? current : { ...current, scheduler: true }))
        ctx.effect(() => () => runtime.dispose(), 'task-queue: scheduler')
        ctx.remoteAccess.whenAccess('session/prompt', function* () {
          store.update(current => (current.access === true ? current : { ...current, access: true }))
          yield () => store.update(current => (current.access === false ? current : { ...current, access: false }))
        })

        const legacy = readLegacyQueues()
        if (legacy !== null) {
          let migrated = false
          const migrate = () => {
            if (migrated) return
            const snapshot = ctx.workspaces.list.getSnapshot()
            if (snapshot.phase !== 'ready') return
            migrated = true
            let migratedCount = 0
            let droppedCount = 0
            for (const [sessionId, queue] of Object.entries(legacy)) {
              const workspace = snapshot.items.find(item => item.sessionIds.includes(sessionId))
              if (workspace === undefined) {
                droppedCount += queue.tasks.length
                continue
              }
              const tasks = queue.tasks.map(task => ({ ...task, target: { kind: 'session', sessionId } }))
              migratedCount += tasks.length
              actions.mergeTasks(workspace.workspaceId, tasks)
            }
            removeLegacyQueues()
            store.showNotice('info', droppedCount > 0
              ? t('notice.migratedPartial', { migrated: migratedCount, dropped: droppedCount })
              : t('notice.migrated', { count: migratedCount }))
          }
          migrate()
          ctx.effect(() => ctx.workspaces.list.subscribe(migrate), 'task-queue: legacy migration')
        }

        const accessProbe = setTimeout(() => {
          if (store.getSnapshot().access === null) {
            store.update(current => (current.access === null ? { ...current, access: false } : current))
          }
        }, 2500)
        ctx.effect(() => () => clearTimeout(accessProbe), 'task-queue: access probe')
      },
    }

    return plugin
  },
})
