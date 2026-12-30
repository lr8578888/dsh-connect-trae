/**
 * @local/dsh-trae — browser half.
 *
 * Contributes one settings section (`settings.section` id `trae`) that manages
 * TRAE CN accounts: start the web login flow, list accounts, enable/disable,
 * refresh tokens, refresh the model catalog, and tweak relay settings.
 *
 * Data is read over the plugin's own same-origin `/api/dsh-trae/*` routes
 * served by the same host process.
 *
 * Hand-written ModuleLoader bundle: no build step, no dependency beyond
 * `react` the shell already provides. Colours come from theme variables.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-trae',
  factory: require => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const { createElement: h, Fragment, useState, useEffect, useRef, useCallback } = React

    const NS = 'settings.trae'
    const inject = ['slots', 'locale']

    const DICT = {
      zh: {
        'meta.title': 'Tree反代',
        'meta.description': '把 TRAE CN / SOLO CN 账号的模型额度接入 DSH 模型菜单（独立插件 dsh-connect-trae）。走官方客户端的 /api/agent/v5/generate 链路并按 CN 口径派生设备号，规避 4011；多账号独立存储、自动刷新、失败轮换。',
        nav: 'Tree反代',
        title: 'Tree反代',
        subtitle: '把 TRAE CN 账号接入 DSH 模型菜单（provider: trae-cn）',
        loading: '正在加载…',
        loadFailed: '无法连接插件后端',
        retry: '重试',
        accounts: '账号',
        noAccounts: '还没有账号 — 点“登录 TRAE”添加',
        addAccount: '登录 TRAE',
        openingLogin: '正在生成登录链接…',
        loginReady: '请在浏览器打开下面的链接完成登录：',
        openLink: '打开登录页',
        copyLink: '复制链接',
        copied: '已复制',
        cancelLogin: '取消登录',
        loginWaiting: '等待登录回调（http://127.0.0.1:18080/authorize）…',
        loginHint: '登录完成后本页会自动刷新；账号凭据只保存在本插件自己的状态文件里，不与其他插件共享。',
        remove: '删除',
        enable: '启用',
        disable: '停用',
        refresh: '刷新 token',
        refreshing: '刷新中…',
        refreshAll: '全部刷新',
        refreshCatalog: '刷新模型目录',
        catalogRefreshing: '拉取中…',
        catalogCount: '模型数',
        settings: '设置',
        defaultAgent: '默认 agent 类型',
        agentAuto: '自动',
        agentLite: 'lite',
        agentRemote: 'remote',
        maxMode: 'Max 模式（mode_type=2）',
        maxModeHint: '仅对支持 Max 的模型生效，会扩大上下文上限。',
        maxAttempts: '失败时最多尝试账号数',
        rotateEveryTurn: '每次对话自动轮换账号',
        rotateEveryTurnHint: '按池内顺序轮流使用账号，避免长期压在同一个账号上。',
        backup: '账号备份与恢复',
        backupExport: '导出备份',
        backupExporting: '导出中…',
        backupImport: '从文件恢复',
        backupImporting: '恢复中…',
        backupHint: '备份包含全部账号凭据（含 refresh_token），文件权限 0600，仅保存在本机插件目录 ~/.dsh/dsh-trae/backups/；恢复时默认合并去重，不覆盖已有账号。',
        backupList: '已有备份文件',
        backupRestore: '恢复',
        noBackups: '暂无备份文件',
        save: '保存设置',
        saved: '已保存',
        cooldown: '冷却中',
        cooldownUntil: '冷却至',
        lastError: '最近错误',
        lastUsed: '最近使用',
        never: '从未',
        expires: '过期时间',
        status: '状态',
        enabledTag: '已启用',
        disabledTag: '已停用',
        refreshableTag: '可刷新',
        importCredential: '导入凭据 JSON',
        importPlaceholder: '{"uid":"…","access_token":"…","refresh_token":"…"}',
        importBtn: '导入',
        importing: '导入中…',
        importHint: '可直接粘贴单账号凭据 JSON；每个账号独立保存，不会覆盖其它账号。',
        invalidJson: '凭据不是合法 JSON',
      },
      en: {
        'meta.title': 'Tree Relay',
        'meta.description': 'Bring TRAE CN / SOLO CN model quota into the DSH model menu. Uses the official client /api/agent/v5/generate channel with CN-derived device ids to avoid 4011, with independent multi-account storage, auto refresh and failover.',
        nav: 'Tree Relay',
        title: 'Tree Relay',
        subtitle: 'Connect TRAE CN accounts to the DSH model menu (provider: trae-cn)',
        loading: 'Loading…',
        loadFailed: 'Cannot reach the plugin backend',
        retry: 'Retry',
        accounts: 'Accounts',
        noAccounts: 'No accounts yet — click "Sign in to TRAE" to add one',
        addAccount: 'Sign in to TRAE',
        openingLogin: 'Generating login link…',
        loginReady: 'Open this link in a browser to finish signing in:',
        openLink: 'Open login page',
        copyLink: 'Copy link',
        copied: 'Copied',
        cancelLogin: 'Cancel',
        loginWaiting: 'Waiting for the login callback (http://127.0.0.1:18080/authorize)…',
        loginHint: 'This page refreshes after login. Credentials live in this plugin\'s own state file and are never shared with other plugins.',
        remove: 'Remove',
        enable: 'Enable',
        disable: 'Disable',
        refresh: 'Refresh token',
        refreshing: 'Refreshing…',
        refreshAll: 'Refresh all',
        refreshCatalog: 'Refresh model catalog',
        catalogRefreshing: 'Fetching…',
        catalogCount: 'Models',
        settings: 'Settings',
        defaultAgent: 'Default agent type',
        agentAuto: 'Auto',
        agentLite: 'lite',
        agentRemote: 'remote',
        maxMode: 'Max mode (mode_type=2)',
        maxModeHint: 'Only applies to Max-capable models; raises the context limit.',
        maxAttempts: 'Max accounts to try on failure',
        rotateEveryTurn: 'Rotate accounts every conversation',
        rotateEveryTurnHint: 'Use pool accounts round-robin to avoid overloading a single account.',
        backup: 'Account backup & restore',
        backupExport: 'Export backup',
        backupExporting: 'Exporting…',
        backupImport: 'Restore from file',
        backupImporting: 'Restoring…',
        backupHint: 'Backups contain all credentials (including refresh_token) with mode 0600, stored under ~/.dsh/dsh-trae/backups/. Restore merges by uid by default without overwriting existing accounts.',
        backupList: 'Existing backups',
        backupRestore: 'Restore',
        noBackups: 'No backup files yet',
        save: 'Save settings',
        saved: 'Saved',
        cooldown: 'Cooling down',
        cooldownUntil: 'Cooling until',
        lastError: 'Last error',
        lastUsed: 'Last used',
        never: 'Never',
        expires: 'Expires',
        status: 'Status',
        enabledTag: 'Enabled',
        disabledTag: 'Disabled',
        refreshableTag: 'Refreshable',
        importCredential: 'Import credential JSON',
        importPlaceholder: '{"uid":"…","access_token":"…","refresh_token":"…"}',
        importBtn: 'Import',
        importing: 'Importing…',
        importHint: 'Paste a single-account credential JSON. Each account is stored independently and never overwrites another.',
        invalidJson: 'Credential is not valid JSON',
      },
    }

    const API = (() => {
      try { return new URL('api/dsh-trae', document.baseURI).pathname }
      catch { return '/api/dsh-trae' }
    })()

    async function api(path, options) {
      const { timeout = 8000, ...fetchOptions } = options ?? {}
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), timeout)
      try {
        const response = await fetch(`${API}${path}`, { ...fetchOptions, redirect: 'error', signal: ctrl.signal })
        const text = await response.text()
        let payload
        try { payload = text === '' ? {} : JSON.parse(text) } catch { payload = { error: text.slice(0, 200) } }
        if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`)
        return payload
      } finally {
        clearTimeout(timer)
      }
    }

    const post = (path, body, timeout) => api(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      timeout,
    })

    function useAsync(loader, deps) {
      const [state, setState] = useState({ status: 'loading', data: undefined, error: '' })
      const owner = useRef(null)
      const latest = useRef(null)
      const run = useCallback(async () => {
        if (owner.current !== run) return
        const request = {}
        latest.current = request
        setState(s => ({ ...s, status: 'loading' }))
        try {
          const data = await loader()
          if (owner.current !== run || latest.current !== request) return
          setState({ status: 'ok', data, error: '' })
        } catch (error) {
          if (owner.current !== run || latest.current !== request) return
          setState({ status: 'error', data: undefined, error: String(error?.message ?? error) })
        }
      }, deps)
      useEffect(() => {
        owner.current = run
        run()
        return () => { owner.current = null }
      }, deps)
      return [state, run]
    }

    const CSS = `
.tr_page{display:flex;flex-direction:column;gap:14px;max-width:860px;padding:4px 0 28px}
.tr_head{display:flex;flex-direction:column;gap:4px}
.tr_head h2{margin:0;font-size:18px;font-weight:700;letter-spacing:-.3px;color:var(--dsw-alias-label-primary)}
.tr_sub{margin:0;font-size:12.5px;color:var(--dsw-alias-label-secondary)}
.tr_card{display:flex;flex-direction:column;gap:14px;padding:18px 20px;border:1px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-layer-2)}
.tr_card h3{margin:0;font-size:14px;font-weight:700;letter-spacing:-.2px;color:var(--dsw-alias-label-primary)}
.tr_row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.tr_row.spread{justify-content:space-between}
.tr_hint{margin:0;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary)}
.tr_btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;margin:0;padding:7px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font-size:12.5px;font-weight:600;line-height:1;cursor:pointer;white-space:nowrap;transition:border-color .15s ease,background .15s ease,transform .1s ease}
.tr_btn:hover:not(:disabled){border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,var(--dsw-alias-border-l2));background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 7%,var(--dsw-alias-bg-layer-3))}
.tr_btn:active:not(:disabled){transform:scale(.97)}
.tr_btn.primary{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-on-accent,#fff)}
.tr_btn.danger:hover:not(:disabled){border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 60%,transparent);color:var(--dsw-alias-state-error-primary)}
.tr_btn:disabled{opacity:.5;cursor:not-allowed}
.tr_btn.mini{padding:4px 9px;font-size:11.5px;border-radius:7px}
.tr_acct{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:11px;background:var(--dsw-alias-bg-layer-3)}
.tr_acct.off{opacity:.62}
.tr_acct_top{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.tr_acct_name{font-size:13px;font-weight:700;color:var(--dsw-alias-label-primary)}
.tr_acct_meta{font-size:11.5px;color:var(--dsw-alias-label-secondary);display:flex;gap:10px;flex-wrap:wrap}
.tr_tag{display:inline-flex;align-items:center;padding:2px 7px;border-radius:999px;font-size:10.5px;font-weight:700;letter-spacing:.2px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent);color:var(--dsw-alias-state-business-primary)}
.tr_tag.err{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 14%,transparent);color:var(--dsw-alias-state-error-primary)}
.tr_tag.mute{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.tr_input,.tr_textarea{width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:12.5px;font-family:inherit;outline:none}
.tr_textarea{min-height:78px;resize:vertical;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px}
.tr_input:focus,.tr_textarea:focus{border-color:var(--dsw-alias-state-business-primary)}
.tr_field{display:flex;flex-direction:column;gap:6px}
.tr_field label{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary)}
.tr_link{font-size:12px;word-break:break-all;color:var(--dsw-alias-state-business-primary)}
.tr_err{margin:0;font-size:12px;color:var(--dsw-alias-state-error-primary);white-space:pre-wrap;word-break:break-word}
.tr_ok{margin:0;font-size:12px;color:var(--dsw-alias-state-success-primary,var(--dsw-alias-label-secondary))}
.tr_rate{font-size:11px;color:var(--dsw-alias-state-business-primary);font-weight:600}
`

    function fmtTime(ms) {
      if (!ms) return ''
      try { return new Date(Number(ms)).toLocaleString() } catch { return String(ms) }
    }

    function AccountCard({ account, t, onToggle, onRemove, onRefresh, busy }) {
      const cooling = (account.cooldownUntil ?? 0) > Date.now()
      return h('div', { className: `tr_acct${account.enabled === false ? ' off' : ''}` },
        h('div', { className: 'tr_acct_top' },
          h('span', { className: 'tr_acct_name' }, account.nickname || account.uid),
          h('span', { className: 'tr_tag' + (account.enabled === false ? ' mute' : '') }, account.enabled === false ? t('disabledTag') : t('enabledTag')),
          account.refreshable ? h('span', { className: 'tr_tag mute' }, t('refreshableTag')) : null,
          cooling ? h('span', { className: 'tr_tag err' }, t('cooldown')) : null,
          h('span', { style: { flex: 1 } }),
          h('button', { type: 'button', className: 'tr_btn mini', disabled: busy, onClick: () => onRefresh(account) }, t('refresh')),
          h('button', { type: 'button', className: 'tr_btn mini', disabled: busy, onClick: () => onToggle(account) }, account.enabled === false ? t('enable') : t('disable')),
          h('button', { type: 'button', className: 'tr_btn mini danger', disabled: busy, onClick: () => onRemove(account) }, t('remove'))),
        h('div', { className: 'tr_acct_meta' },
          h('span', null, `uid ${account.uid}`),
          h('span', null, `${t('expires')}: ${fmtTime(account.expiresAt) || '—'}`),
          h('span', null, `${t('lastUsed')}: ${fmtTime(account.lastUsedAt) || t('never')}`)),
        account.lastError ? h('p', { className: 'tr_err' }, `${t('lastError')}: ${account.lastError}`) : null)
    }

    function SettingsPage({ t }) {
      const [state, reload] = useAsync(() => api('/status'), [])
      const [busy, setBusy] = useState('')
      const [message, setMessage] = useState('')
      const [login, setLogin] = useState(null)
      const [copied, setCopied] = useState(false)
      const [draft, setDraft] = useState(null)
      const [importText, setImportText] = useState('')
      const [backups, setBackups] = useState([])

      const data = state.data

      useEffect(() => {
        if (!data) return
        setDraft(d => d ?? {
          defaultAgentType: data.settings?.defaultAgentType ?? 'auto',
          maxMode: data.settings?.maxMode === true,
          maxAccountAttempts: data.settings?.maxAccountAttempts ?? 3,
          rotateEveryTurn: data.settings?.rotateEveryTurn !== false,
        })
      }, [data])

      // 登录中轮询状态
      useEffect(() => {
        if (!login) return
        let stopped = false
        const timer = setInterval(async () => {
          try {
            const next = await api('/status')
            if (stopped) return
            if (!next.pendingLogin) {
              setLogin(null)
              reload()
            }
          } catch {}
        }, 2500)
        return () => { stopped = true; clearInterval(timer) }
      }, [login])

      const act = async (key, fn) => {
        setBusy(key); setMessage('')
        try { await fn() } catch (error) { setMessage(String(error?.message ?? error)) }
        finally { setBusy('') }
      }

      const startLogin = () => act('login', async () => {
        const result = await post('/login/start', {}, 15000)
        setLogin({ loginUrl: result.loginUrl })
        setCopied(false)
      })

      const cancelLogin = () => act('cancel', async () => {
        await post('/login/cancel')
        setLogin(null)
      })

      const copyLink = async () => {
        try { await navigator.clipboard.writeText(login.loginUrl); setCopied(true) } catch {}
      }

      const importCredential = () => act('import', async () => {
        let parsed
        try { parsed = JSON.parse(importText) } catch { setMessage(t('invalidJson')); return }
        await post('/account/import', { credential: parsed })
        setImportText('')
        reload()
      })

      const refreshCatalog = () => act('catalog', async () => {
        await post('/catalog/refresh', {}, 30000)
        reload()
      })

      const saveSettings = () => act('save', async () => {
        await post('/settings', draft)
        setMessage(t('saved'))
        reload()
      })

      const exportBackup = () => act('backup-export', async () => {
        const result = await post('/backup/export-file')
        setMessage(result.path)
        reload()
      })

      const restoreBackup = name => act('backup-restore', async () => {
        const result = await post('/backup/import-file', { path: name })
        setMessage(`+${result.added} / ~${result.updated} = ${result.total}`)
        setBackups(bs => bs.filter(item => item.name !== name))
        reload()
      })

      useEffect(() => {
        let stopped = false
        api('/backup/list').then(result => { if (!stopped) setBackups(result.files ?? []) }).catch(() => {})
        return () => { stopped = true }
      }, [])

      if (state.status === 'loading' && !data) {
        return h('div', { className: 'tr_page' }, h('div', { className: 'tr_card' }, h('p', { className: 'tr_hint' }, t('loading'))))
      }
      if (state.status === 'error' && !data) {
        return h('div', { className: 'tr_page' }, h('div', { className: 'tr_card' },
          h('p', { className: 'tr_err' }, `${t('loadFailed')}: ${state.error}`),
          h('button', { type: 'button', className: 'tr_btn', onClick: reload }, t('retry'))))
      }

      const accounts = data?.accounts ?? []
      const pending = login ?? data?.pendingLogin

      return h('div', { className: 'tr_page' },
        h('div', { className: 'tr_head' },
          h('h2', null, t('title')),
          h('p', { className: 'tr_sub' }, t('subtitle'))),
        h('div', { className: 'tr_card' },
          h('div', { className: 'tr_row spread' },
            h('h3', null, t('accounts')),
            h('div', { className: 'tr_row' },
              h('span', { className: 'tr_hint' }, `${t('catalogCount')}: ${data?.models ?? 0}`),
              h('span', { className: 'tr_rate' }, '积分倍率已同步'),
              h('button', { type: 'button', className: 'tr_btn mini', disabled: busy === 'catalog', onClick: refreshCatalog }, busy === 'catalog' ? t('catalogRefreshing') : t('refreshCatalog')))),
          accounts.length === 0
            ? h('p', { className: 'tr_hint' }, t('noAccounts'))
            : accounts.map(account => h(AccountCard, {
                key: account.id,
                account,
                t,
                busy: busy !== '',
                onToggle: a => act('toggle', async () => { await post('/account/toggle', { id: a.id, enabled: a.enabled === false }); reload() }),
                onRemove: a => act('remove', async () => { await post('/account/remove', { id: a.id }); reload() }),
                onRefresh: a => act('refresh', async () => { await post('/account/refresh', { id: a.id }, 30000); reload() }),
              })),
          pending
            ? h('div', { className: 'tr_field' },
                h('p', { className: 'tr_hint' }, t('loginReady')),
                h('a', { className: 'tr_link', href: pending.loginUrl, target: '_blank', rel: 'noreferrer' }, pending.loginUrl),
                h('div', { className: 'tr_row' },
                  h('button', { type: 'button', className: 'tr_btn primary mini', onClick: copyLink }, copied ? t('copied') : t('copyLink')),
                  h('button', { type: 'button', className: 'tr_btn mini', disabled: busy === 'cancel', onClick: cancelLogin }, t('cancelLogin'))),
                h('p', { className: 'tr_hint' }, t('loginWaiting')))
            : h('div', { className: 'tr_row' },
                h('button', { type: 'button', className: 'tr_btn primary', disabled: busy === 'login', onClick: startLogin }, busy === 'login' ? t('openingLogin') : t('addAccount')),
                h('button', { type: 'button', className: 'tr_btn', disabled: busy === 'refreshAll', onClick: () => act('refreshAll', async () => { await post('/account/refresh', {}, 60000); reload() }) }, busy === 'refreshAll' ? t('refreshing') : t('refreshAll'))),
          h('p', { className: 'tr_hint' }, t('loginHint'))),
        h('div', { className: 'tr_card' },
          h('h3', null, t('importCredential')),
          h('textarea', {
            className: 'tr_textarea',
            placeholder: t('importPlaceholder'),
            value: importText,
            onChange: event => setImportText(event.target.value),
          }),
          h('div', { className: 'tr_row' },
            h('button', { type: 'button', className: 'tr_btn', disabled: busy === 'import' || importText.trim() === '', onClick: importCredential }, busy === 'import' ? t('importing') : t('importBtn'))),
          h('p', { className: 'tr_hint' }, t('importHint'))),
        h('div', { className: 'tr_card' },
          h('h3', null, t('settings')),
          h('div', { className: 'tr_field' },
            h('label', null, t('defaultAgent')),
            h('select', {
              className: 'tr_input',
              value: draft?.defaultAgentType ?? 'auto',
              onChange: event => setDraft({ ...draft, defaultAgentType: event.target.value }),
            },
              h('option', { value: 'auto' }, t('agentAuto')),
              h('option', { value: 'solo_agent_lite' }, t('agentLite')),
              h('option', { value: 'solo_agent_remote' }, t('agentRemote')))),
          h('div', { className: 'tr_field' },
            h('label', null, t('maxAttempts')),
            h('input', {
              className: 'tr_input',
              type: 'number',
              min: 1,
              max: 20,
              value: draft?.maxAccountAttempts ?? 3,
              onChange: event => setDraft({ ...draft, maxAccountAttempts: Number(event.target.value) }),
            })),
          h('div', { className: 'tr_row' },
            h('label', { className: 'tr_hint' },
              h('input', {
                type: 'checkbox',
                checked: draft?.maxMode === true,
                onChange: event => setDraft({ ...draft, maxMode: event.target.checked }),
              }),
              ' ', t('maxMode')),
            h('span', { className: 'tr_hint' }, t('maxModeHint'))),
          h('div', { className: 'tr_row' },
            h('label', { className: 'tr_hint' },
              h('input', {
                type: 'checkbox',
                checked: draft?.rotateEveryTurn !== false,
                onChange: event => setDraft({ ...draft, rotateEveryTurn: event.target.checked }),
              }),
              ' ', t('rotateEveryTurn')),
            h('span', { className: 'tr_hint' }, t('rotateEveryTurnHint'))),
          h('div', { className: 'tr_row' },
            h('button', { type: 'button', className: 'tr_btn primary', disabled: busy === 'save', onClick: saveSettings }, t('save')))),
        h('div', { className: 'tr_card' },
          h('h3', null, t('backup')),
          h('div', { className: 'tr_row' },
            h('button', { type: 'button', className: 'tr_btn', disabled: busy !== '', onClick: exportBackup }, busy === 'backup-export' ? t('backupExporting') : t('backupExport'))),
          h('p', { className: 'tr_hint' }, t('backupHint')),
          backups.length === 0
            ? h('p', { className: 'tr_hint' }, t('noBackups'))
            : h('div', { className: 'tr_field' },
                h('label', null, t('backupList')),
                backups.map(file => h('div', { key: file.name, className: 'tr_row' },
                  h('span', { className: 'tr_hint' }, `${file.name} (${file.size} B · ${fmtTime(file.mtime)})`),
                  h('button', { type: 'button', className: 'tr_btn mini', disabled: busy !== '', onClick: () => restoreBackup(file.name) }, t('backupRestore')))))),
        message ? h('p', { className: 'tr_err' }, message) : null)
    }

    function localeTag(ctx) {
      try {
        const snapshot = typeof ctx.locale?.getLocale === 'function' ? ctx.locale.getLocale() : ctx.locale?.getSnapshot?.()
        const value = snapshot?.active ?? ctx.locale?.locale
        return typeof value === 'string' ? value : document.documentElement.lang || 'en'
      } catch { return 'en' }
    }

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en }), 'dsh-trae: dictionaries')

      ctx.effect(() => {
        const style = document.createElement('style')
        style.setAttribute('data-plugin', '@local/dsh-trae')
        style.textContent = CSS
        document.head.appendChild(style)
        return () => style.remove()
      }, 'dsh-trae: styles')

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'trae',
        order: 37,
        label: () => t('nav'),
        locale: NS,
      }, props => h(SettingsPage, { ...props, t: Object.assign(x => t(x), { locale: localeTag(ctx) }), ctx })))
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
