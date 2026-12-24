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
        src: '/team-pulse/?v=0.6.4',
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

      // Open the tab once in the active session after install. Later closing/opening
      // is controlled entirely by the native tab bar and guide.
      ctx.inject(['sidebarRight'], (child) => {
        let attempts = 0
        let timer = null
        const openOnce = () => {
          let opened = false
          try {
            if (window.localStorage.getItem('dsh-team-pulse:native-opened:v0.4.0')) return
            child.sidebarRight.openTab('dsh-team-pulse')
            opened = true
            window.localStorage.setItem('dsh-team-pulse:native-opened:v0.4.0', '1')
          } catch {
            if (++attempts < 12) timer = window.setTimeout(openOnce, 900)
          }
          if (opened) timer = null
        }
        timer = window.setTimeout(openOnce, 350)
        child.effect?.(() => () => { if (timer) window.clearTimeout(timer); timer = null })
      })
    }

    // `slots` is the only static prerequisite. sidebarRightTabs and
    // sidebarRight are optional services resolved with ctx.inject above.
    module.exports = { apply, inject: ['slots'], name: 'dsh-team-pulse' }
    return module.exports
  },
})
