/**
 * Browser half: a real native right-sidebar tab type. The native sidebar owns
 * placement, sizing, collapse, tabs and session scope; the tab body is a
 * same-origin iframe so the console's CSS cannot leak into or fight the shell.
 */
window.__ModuleLoader__.load({
  id: 'dsh-team-pulse',
  factory: (require) => {
    const React = require('react')
    const module = { exports: {} }

    function TeamPulsePage() {
      return React.createElement('iframe', {
        src: '/team-pulse/?v=0.6.6',
        title: 'Team Pulse · 多智能体协作台',
        style: { display: 'block', width: '100%', height: '100%', minHeight: '320px', border: '0', background: '#101724', flex: '1 1 auto' },
      })
    }

    function apply(ctx) {
      // A contributed tab is optional: its provider service may appear after
      // this plugin, so follow the same nested Cordis injection pattern as
      // the built-in right-sidebar tabs.
      ctx.inject(['sidebarRightTabs'], (child) => {
        const cleanups = []
        try {
          const tabs = child.sidebarRightTabs
          if (!tabs || typeof tabs.register !== 'function') return
          const offType = tabs.register({
            id: 'dsh-team-pulse',
            kind: 'dsh-team-pulse',
            title: () => '团队',
            guide: [{
              id: 'dsh-team-pulse',
              order: 18,
              title: () => 'Team Pulse 团队',
              description: () => '随时编辑团队目标，选择各设备的工作区，查看成员汇报与子代理调用。',
            }],
          })
          if (typeof offType === 'function') cleanups.push(offType)
          const offBody = child.slots.inject('sidebar.right.pane.tab', () => child.slots.register({
            name: 'sidebar.right.pane.tab', key: 'dsh-team-pulse',
          }, TeamPulsePage))
          if (typeof offBody === 'function') cleanups.push(offBody)
        } catch (e) {
          for (const off of cleanups.reverse()) { try { off() } catch {} }
          console.error('[team-pulse] native sidebar registration failed:', e)
          return
        }
        child.effect?.(() => () => { for (const off of cleanups.reverse()) { try { off() } catch {} } })
      })

      // On every renderer load (including an upgrade or restart), ensure the
      // Team Pulse tab exists and give this plugin its startup landing page.
      // Within that loaded window, later tab choices remain the user's.
      ctx.inject(['sidebarRight'], (child) => {
        let attempts = 0
        let timer = null
        let focusTimers = []
        let activated = false
        let parkedOnTeam = false
        let tabRequested = false
        const isTeamActive = () => {
          try {
            const right = child.sidebarRight
            return !!(right && right.active && right.active() && right.active().kind === 'dsh-team-pulse')
          } catch { return false }
        }
        const activateTeam = () => {
          const right = child.sidebarRight
          if (!right || typeof right.focus !== 'function') return false
          const sid = right.mounted && typeof right.mounted.getSnapshot === 'function'
            ? right.mounted.getSnapshot() : undefined
          if (sid === undefined) return false
          // tabsIn reads the committed adopted layout synchronously. The
          // inventory observable can trail a just-created tab by a frame.
          const records = typeof right.tabsIn === 'function' ? right.tabsIn(sid) : []
          const record = records.find(t => t && t.kind === 'dsh-team-pulse')
          if (record && !isTeamActive()) right.focus(record.id)
          return isTeamActive()
        }
        const clearFocusTimers = () => {
          for (const t of focusTimers) window.clearTimeout(t)
          focusTimers = []
        }
        const markActivated = () => {
          activated = true
          parkedOnTeam = isTeamActive()
          clearFocusTimers()
          window.localStorage.setItem('dsh-team-pulse:native-opened:v0.6.6-resume', '1')
        }
        const attemptFocus = () => {
          if (activated) return
          try { if (activateTeam()) markActivated() } catch {}
        }
        const focusBurst = () => {
          if (activated) return
          clearFocusTimers()
          // The dock commits in more than one frame on some host builds.
          // Retry in this short activation window only; stop as soon as
          // Team Pulse is active, so a later user choice is never reversed.
          for (const delay of [80, 240, 520, 1000, 1800, 3200]) {
            focusTimers.push(window.setTimeout(attemptFocus, delay))
          }
        }
        const openOnce = () => {
          try {
            const right = child.sidebarRight
            const sid = right.mounted && typeof right.mounted.getSnapshot === 'function'
              ? right.mounted.getSnapshot() : undefined
            const existing = sid !== undefined && typeof right.tabsIn === 'function'
              ? right.tabsIn(sid).some(t => t && t.kind === 'dsh-team-pulse') : false
            // The native layout is not guaranteed to survive an app reload.
            // Ensure the tab exists, but never append another copy of it.
            if (!existing && !tabRequested) {
              right.openTab('dsh-team-pulse')
              tabRequested = true
            }
            // openTab appends the page, but does not make it the active tab on
            // every host build. Focus the tab we just claimed so another native
            // panel cannot stay in front after an update.
            focusBurst()
          } catch {
            if (++attempts < 12) timer = window.setTimeout(openOnce, 900)
          }
        }
        // Stand down while another application is in front. Remember whether
        // Team was the page the user left: some native panels restore their own
        // default when DSH regains the window. In that case only, re-select the
        // page Team already had. Leaving after deliberately choosing another
        // tab keeps that choice.
        const sleep = () => {
          clearFocusTimers()
          if (activated) parkedOnTeam = isTeamActive()
        }
        const recoverFocus = () => {
          if (!activated || !parkedOnTeam) return
          clearFocusTimers()
          for (const delay of [80, 180, 350, 700, 1400, 2600]) {
            focusTimers.push(window.setTimeout(() => {
              if (!parkedOnTeam) return
              try { activateTeam() } catch {}
            }, delay))
          }
        }
        // A background/hidden window cannot take focus. Do not record the
        // attempt as completed while inactive: try again when the user
        // returns to it, then stop once Team Pulse is actually active.
        const wake = () => {
          if (activated) { recoverFocus(); return }
          focusBurst()
          if (timer) window.clearTimeout(timer)
          timer = window.setTimeout(openOnce, 120)
        }
        if (typeof window.addEventListener === 'function') window.addEventListener('focus', wake)
        if (typeof window.addEventListener === 'function') window.addEventListener('blur', sleep)
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wake(); else sleep() })
        }
        timer = window.setTimeout(openOnce, 350)
        child.effect?.(() => () => {
          if (timer) window.clearTimeout(timer)
          clearFocusTimers()
          if (typeof window.removeEventListener === 'function') window.removeEventListener('focus', wake)
          if (typeof window.removeEventListener === 'function') window.removeEventListener('blur', sleep)
          timer = null
        })
      })
    }

    // `slots` is the only static prerequisite. sidebarRightTabs and
    // sidebarRight are optional services resolved with ctx.inject above.
    module.exports = { apply, inject: ['slots'], name: 'dsh-team-pulse' }
    return module.exports
  },
})
