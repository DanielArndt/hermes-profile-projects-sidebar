/**
 * Profile Projects Sidebar — adds a dedicated "Projects" view tab in the
 * Hermes Desktop sidebar (SESSIONS | BOTS | PROJECTS) that breaks down
 * workspaces first by Profile, then by Project, and then by Session.
 *
 * Capabilities:
 * - Queries every profile via `profiles.list` and resolves each profile's
 *   explicit (`projects.list`) and tree-grouped (`projects.tree`) projects
 *   and sessions over the gateway without cold-spawning secondary backends.
 * - Renders collapsible Profile headers with full profile avatars
 *   (`profiles.get_asset`, `Blobatar`, vector shapes, or monogram) and counts.
 * - Renders collapsible Project rows under each profile with custom icons,
 *   color swatches, workspace paths, session counts, and nested session rows.
 * - Supports starting a new chat in any (Profile, Project) pair, creating or
 *   editing projects per profile, transferring projects between profiles,
 *   moving sessions between projects (including Home), and live search.
 *
 * Plain ESM loaded at runtime by Hermes Desktop — uses jsx/jsxs from
 * react/jsx-runtime and imports exclusively from @hermes/plugin-sdk.
 */

import {
  ackStoredSessionId,
  atom,
  Blobatar,
  blobatarSvg,
  Button,
  cn,
  coarseElapsed,
  Codicon,
  ColorSwatches,
  compactNumber,
  ConfirmDialog,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DisclosureCaret,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  GlyphSpinner,
  haptic,
  host,
  Input,
  KEYBINDS_AREA,
  ListRow,
  forgetSessionUnread,
  markSessionUnreadFinished,
  PALETTE_AREA,
  PANES_AREA,
  PROFILE_SWATCHES,
  profileColor,
  profileColorSoft,
  queryClient,
  RowButton,
  SearchField,
  SegmentedControl,
  SessionStatusDot,
  SidebarRowLead,
  Tip,
  ToggleRow,
  useQuery,
  useValue
} from '@hermes/plugin-sdk'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Fragment, jsx, jsxs } from 'react/jsx-runtime'

const ID = 'profile-projects-sidebar'
const NO_PROJECT_ID = '__no_project__'
const ALL_PROJECTS = '__all_projects__'
const CANONICAL_CHAT_TITLE = 'Bot Chat'
const PROFILE_SESSION_LIST_LIMIT = 200
const PROJECT_SCOPE_STORAGE_KEY = 'hermes.desktop.projectScope'
const WORKSPACE_CWD_STORAGE_KEY = 'hermes.desktop.workspace-cwd'
const DISMISSED_AUTO_STORAGE_KEY = 'hermes.desktop.dismissedAutoProjects'
const DONE_SESSIONS_STORAGE_KEY = 'hermes.plugin.projects-sidebar.doneSessions'
const DONE_SESSIONS_META_STORAGE_KEY = 'hermes.plugin.projects-sidebar.doneSessionMeta'
const DONE_SESSIONS_EVENT = 'hermes-projects-sidebar:done-changed'
const STARRED_PROJECTS_STORAGE_KEY = 'hermes.plugin.projects-sidebar.starredProjects'
const AUTO_ARCHIVE_SWEEP_MS = 60 * 60 * 1000
const AUTO_ARCHIVE_MIN_GAP_MS = 60 * 1000
const AUTO_ARCHIVE_PAGE_LIMIT = 100
const AUTO_ARCHIVE_MAX_PAGES = 5
const DEFAULT_AUTO_ARCHIVE_DAYS = 3
const COMPOSER_DRAFTS_STORAGE_KEY = 'hermes.plugin.projects-sidebar.composerDrafts'
const FRESH_DRAFT_KEY_STORAGE_KEY = 'hermes.desktop.freshDraftKey'
const DRAFT_POLL_MS = 250
const DRAFT_RESTORE_STABLE_TICKS = 2
const MAX_STORED_COMPOSER_DRAFTS = 50

const DEFAULT_PREFS = {
  showAutoProjects: true,
  showHomeBucket: true,
  showEmptyProfiles: true,
  showEmptyProjects: true,
  showScheduledBucket: true,
  hideEmptyScheduled: false,
  autoArchiveDone: false,
  autoArchiveDoneDays: DEFAULT_AUTO_ARCHIVE_DAYS,
  collapseFinishedSessions: true,
  showPathsOnRows: true,
  showEmptyChatsPlaceholder: true,
  projectSort: 'recent', // 'recent' | 'name' | 'sessions'
  previewLimit: '5', // '3' | '5' | '10' | 'all'
  shapeStyle: 'rounded', // 'rounded' | 'circle'
  profileTint: 'medium' // 'off' | 'subtle' | 'medium' | 'strong'
}

const PROJECT_ICONS = [
  'folder-library',
  'repo',
  'code',
  'terminal',
  'beaker',
  'rocket',
  'shield',
  'database',
  'globe',
  'server',
  'tools',
  'book',
  'briefcase',
  'flame',
  'Lock',
  'star'
].map(i => i.toLowerCase())

const PRIMARY_AVATAR_COLOR = '#8b5cf6'
const AVATAR_SHAPES = ['circle', 'squircle', 'pill', 'triangle', 'hexagon', 'cloud', 'drop']
const BLOB_KINDS = [
  'round',
  'organic',
  'boxy',
  'capsule',
  'nub',
  'cloud',
  'droplet',
  'hexagon',
  'sun',
  'triangle'
]
const BLOB_KIND_TRAIT = {
  round: 0.11,
  organic: 0.35,
  boxy: 0.54,
  capsule: 0.65,
  nub: 0.745,
  cloud: 0.825,
  droplet: 0.8875,
  hexagon: 0.9325,
  sun: 0.965,
  triangle: 0.99
}

const $avatarAssetMap = atom({})
const avatarInflight = new Set()
const $expandedProjectTrees = atom({})
const $openDialogRequest = atom(null)
const $pendingDraftTarget = atom(null)
// Unsent new-chat text kept per (profile, project) so it survives leaving the
// draft for another session. `$composerDrafts` mirrors localStorage; the
// active-draft id marks which sidebar draft row is currently on screen.
const $composerDrafts = atom({})
const $activeDraftId = atom(null)
const $appearanceDigest = atom('')
const $starredProjects = atom(readStarredProjects())
const canonicalChatFlights = new Map()

let cancelPendingWorkspaceApply = null

function normalizeProfile(name) {
  const val = String(name ?? '').trim()
  return val || 'default'
}

function titleize(slug) {
  return String(slug || '')
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ')
}

function normalizePath(raw) {
  let path = String(raw || '')
    .trim()
    .replace(/\\/g, '/')
  if (!path) return ''
  if (path.startsWith('//')) {
    path = '//' + path.slice(2).replace(/\/{2,}/g, '/')
  } else {
    path = path.replace(/\/{2,}/g, '/')
  }
  if (path.length > 1 && path.endsWith('/') && !/^[A-Za-z]:\/$/.test(path)) {
    path = path.replace(/\/+$/, '')
  }
  return path
}

function isWindowsPath(path) {
  return /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\') || path.startsWith('//')
}

function comparisonSegments(path) {
  const clean = String(path || '')
    .replace(/[/\\]+$/, '')
    .split(/[/\\]/)
    .filter(Boolean)
    .map(seg => seg.normalize('NFC'))
  return isWindowsPath(String(path || '')) ? clean.map(s => s.toLowerCase()) : clean
}

function isPathUnder(folder, target) {
  const f = comparisonSegments(folder)
  const t = comparisonSegments(target)
  if (!f.length || f.length > t.length) return false
  return f.every((seg, i) => seg === t[i])
}

function displayPath(raw) {
  const path = normalizePath(raw)
  if (!path) return ''
  if (path === '~' || path.startsWith('~/')) return path

  const match =
    path.match(/^(\/Users\/[^/]+)(?:\/|$)/) ||
    path.match(/^(\/home\/[^/]+)(?:\/|$)/) ||
    path.match(/^([A-Za-z]:\/Users\/[^/]+)(?:\/|$)/)

  if (!match) return path
  const home = match[1]
  if (path.length === home.length) return '~'
  return `~${path.slice(home.length)}`
}

function pathLeaf(raw) {
  const path = normalizePath(raw)
  if (!path || path === '/' || path === '~') return path
  if (/^[A-Za-z]:\/?$/.test(path)) return path.endsWith('/') ? path : `${path}/`
  const leaf = path.split('/').filter(Boolean).pop()
  return leaf || path
}

function formatCompactAge(seconds) {
  if (!seconds || typeof seconds !== 'number') return ''
  const { unit, value } = coarseElapsed(Date.now() - seconds * 1000)
  if (unit === 'second') return 'now'
  const suffix = unit === 'day' ? 'd' : unit === 'hour' ? 'h' : 'm'
  return `${value}${suffix}`
}

function readDismissedAutoProjects() {
  try {
    const raw = window.localStorage.getItem(DISMISSED_AUTO_STORAGE_KEY)
    if (!raw) return new Set()
    const parsed = JSON.parse(raw)
    return new Set(Array.isArray(parsed) ? parsed.filter(x => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

function writeDismissedAutoProjects(set) {
  try {
    window.localStorage.setItem(DISMISSED_AUTO_STORAGE_KEY, JSON.stringify([...set]))
  } catch {
    // Ignore storage errors
  }
}

function projectStarKey(profileKey, projectId) {
  if (!projectId) return ''
  return `${normalizeProfile(profileKey)}::${projectId}`
}

function readStarredProjects() {
  try {
    const raw = window.localStorage.getItem(STARRED_PROJECTS_STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(parsed) ? parsed.filter(x => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

function writeStarredProjects(set) {
  try {
    window.localStorage.setItem(STARRED_PROJECTS_STORAGE_KEY, JSON.stringify([...set]))
  } catch {
    // Ignore storage errors
  }
}

function isProjectStarred(starredProjects, profileKey, project) {
  if (!starredProjects || !project || project.isNoProject || !project.id) return false
  const key = projectStarKey(profileKey || project.profile, project.id)
  return Boolean(key && starredProjects.has(key))
}

function toggleProjectStar(profileKey, project) {
  if (!project || project.isNoProject || !project.id) return false
  const key = projectStarKey(profileKey || project.profile, project.id)
  if (!key) return false
  const next = new Set(readStarredProjects())
  const starred = !next.has(key)
  if (starred) {
    next.add(key)
  } else {
    next.delete(key)
  }
  writeStarredProjects(next)
  $starredProjects.set(next)
  return starred
}

function readDoneSessions() {
  try {
    const raw = window.localStorage.getItem(DONE_SESSIONS_STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(parsed) ? parsed.filter(x => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

// When each chat was marked done, plus whether the auto-archive sweep already
// hid it. Stored separately so existing done markers keep working; entries
// without a timestamp simply get no grace period beyond their last activity.
function readDoneSessionMeta() {
  const meta = new Map()
  try {
    const raw = window.localStorage.getItem(DONE_SESSIONS_META_STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [id, value] of Object.entries(parsed)) {
        if (value && typeof value === 'object') meta.set(id, value)
      }
    }
  } catch {
    // Ignore storage errors
  }
  return meta
}

function writeDoneSessionMeta(meta) {
  try {
    window.localStorage.setItem(
      DONE_SESSIONS_META_STORAGE_KEY,
      JSON.stringify(Object.fromEntries(meta))
    )
  } catch {
    // Ignore storage errors
  }
}

function setSessionDone(id, done) {
  const set = readDoneSessions()
  const meta = readDoneSessionMeta()
  if (done) {
    set.add(id)
    // Re-marking a chat done re-arms auto-archive for it, even after a restore.
    meta.set(id, { at: Date.now() })
  } else {
    set.delete(id)
    meta.delete(id)
  }
  try {
    window.localStorage.setItem(DONE_SESSIONS_STORAGE_KEY, JSON.stringify([...set]))
  } catch {
    // Ignore storage errors
  }
  writeDoneSessionMeta(meta)
  window.dispatchEvent(new Event(DONE_SESSIONS_EVENT))
}

function useSessionDone(id) {
  const [done, setDone] = useState(() => readDoneSessions().has(id))
  useEffect(() => {
    const sync = () => setDone(readDoneSessions().has(id))
    sync()
    window.addEventListener(DONE_SESSIONS_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(DONE_SESSIONS_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [id])
  return done
}

function draftId(profileName, projectId) {
  const scope = !projectId || projectId === ALL_PROJECTS ? NO_PROJECT_ID : projectId
  return `${normalizeProfile(profileName)}::${scope}`
}

function readStoredComposerDrafts() {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY) || '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(
      Object.entries(parsed).filter(([, v]) => v && typeof v.text === 'string' && v.text.trim())
    )
  } catch {
    return {}
  }
}

function writeComposerDrafts(next) {
  let entries = Object.entries(next)
  if (entries.length > MAX_STORED_COMPOSER_DRAFTS) {
    entries = entries
      .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
      .slice(0, MAX_STORED_COMPOSER_DRAFTS)
  }
  const trimmed = Object.fromEntries(entries)
  $composerDrafts.set(trimmed)
  try {
    window.localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify(trimmed))
  } catch {
    // Ignore storage errors
  }
}

function saveComposerDraft(id, text) {
  const current = $composerDrafts.get()
  if (current[id]?.text === text) return
  writeComposerDrafts({ ...current, [id]: { text, updatedAt: Date.now() } })
}

function discardComposerDraft(id) {
  const current = $composerDrafts.get()
  if (!id || !(id in current)) return
  const next = { ...current }
  delete next[id]
  writeComposerDrafts(next)
}

function draftPreview(text) {
  return (
    String(text || '')
      .replace(/\s+/g, ' ')
      .trim() || 'Empty draft'
  )
}

// Keeps the new-chat composer's text per (profile, project). Core only keeps
// one "fresh draft" bucket and rotates it on every New Chat, so the text of an
// abandoned draft is unreachable. This polls the sessionless composer, saves
// its text under the current target, and puts it back when a fresh draft for
// the same target opens empty.
function installComposerDraftKeeper(ctx) {
  $composerDrafts.set(readStoredComposerDrafts())

  let lifecycleKey = null
  let targetId = null
  let stable = 0
  let restored = false
  let ownedId = null
  let inFlight = false
  // Fresh-draft lifecycle whose text was sent. Survives reset(): the app can
  // briefly look "fresh" again while the send re-homes onto its new session
  // (profile/gateway swap), and restoring into that window put the sent text
  // back in the composer.
  let sentKey = null

  const isFresh = () =>
    !host.state.activeSessionId?.get?.() && !host.state.focusedStoredSessionId?.get?.()

  // The app flips busy the moment Enter is pressed on a fresh draft, before
  // session.create returns, so this is the reliable "it was sent" signal.
  const isSending = () => Boolean(host.state.busy?.get?.() || host.state.awaitingResponse?.get?.())

  const markSent = () => {
    if (lifecycleKey === null) return
    discardComposerDraft(ownedId || targetId)
    sentKey = lifecycleKey
    ownedId = null
    restored = true
  }

  const readFreshKey = () => {
    try {
      return window.localStorage.getItem(FRESH_DRAFT_KEY_STORAGE_KEY) || '__new__'
    } catch {
      return '__new__'
    }
  }

  const reset = () => {
    lifecycleKey = null
    targetId = null
    stable = 0
    restored = false
    ownedId = null
    $activeDraftId.set(null)
  }

  const tick = async () => {
    if (inFlight || !host.composer) return
    if (!isFresh()) {
      if (lifecycleKey !== null) reset()
      return
    }
    inFlight = true
    try {
      const key = readFreshKey()
      const id = draftId(host.state.profile?.get?.(), readStoredProjectScope())

      if (key !== lifecycleKey) {
        reset()
        lifecycleKey = key
        targetId = id
        $activeDraftId.set(id)
        return
      }
      if (id !== targetId) {
        targetId = id
        $activeDraftId.set(id)
        if (!restored) stable = 0
      }

      if (isSending()) {
        markSent()
        return
      }

      if (!restored) {
        // Never refill a draft that was already sent.
        if (key === sentKey) {
          restored = true
          return
        }
        if (++stable < DRAFT_RESTORE_STABLE_TICKS) return
        const live = await host.composer.getDraft('new')
        if (live === null || lifecycleKey !== key) {
          stable = DRAFT_RESTORE_STABLE_TICKS - 1
          return
        }
        const saved = $composerDrafts.get()[id]
        // Re-check after the await: a send may have started meanwhile.
        if (isSending() || key === sentKey) {
          restored = true
          return
        }
        if (!live.trim() && saved?.text) {
          if (!(await host.composer.setDraft('new', saved.text))) {
            stable = DRAFT_RESTORE_STABLE_TICKS - 1
            return
          }
          ownedId = id
        }
        restored = true
        return
      }

      const live = await host.composer.getDraft('new')
      if (live === null || lifecycleKey !== key || !isFresh() || key === sentKey) return
      // A send that started during the await: don't re-save the text.
      if (isSending()) {
        markSent()
        return
      }
      if (live.trim()) {
        if (ownedId && ownedId !== id) discardComposerDraft(ownedId)
        saveComposerDraft(id, live)
        ownedId = id
      } else {
        discardComposerDraft(ownedId || id)
        ownedId = null
      }
    } catch {
      // Composer bus unavailable; try again next tick
    } finally {
      inFlight = false
    }
  }

  ctx.setInterval(() => void tick(), DRAFT_POLL_MS)

  // A sent draft must not resurface. The gateway emits no `session.created`
  // event, so watch the app's busy flag instead: it flips on Enter, while the
  // draft is still fresh, which also beats the 250ms poll.
  const onBusy = value => {
    if (value && isFresh()) markSent()
  }
  const unlisten = [host.state.busy, host.state.awaitingResponse]
    .filter(store => typeof store?.listen === 'function')
    .map(store => store.listen(onBusy))

  const onStorage = event => {
    if (event.key === COMPOSER_DRAFTS_STORAGE_KEY) $composerDrafts.set(readStoredComposerDrafts())
  }
  window.addEventListener('storage', onStorage)
  ctx.onDispose?.(() => {
    window.removeEventListener('storage', onStorage)
    unlisten.forEach(stop => stop())
    $activeDraftId.set(null)
  })
}

function readStoredProjectScope() {
  try {
    return window.localStorage.getItem(PROJECT_SCOPE_STORAGE_KEY) || ALL_PROJECTS
  } catch {
    return ALL_PROJECTS
  }
}

function writeStoredProjectScope(projectId) {
  try {
    const val = projectId || ALL_PROJECTS
    window.localStorage.setItem(PROJECT_SCOPE_STORAGE_KEY, val)
  } catch {
    // Ignore
  }
}

function writeStoredWorkspaceCwd(cwd, profileName) {
  try {
    const clean = String(cwd || '').trim()
    const prof = normalizeProfile(profileName)
    const key =
      prof === 'default'
        ? WORKSPACE_CWD_STORAGE_KEY
        : `${WORKSPACE_CWD_STORAGE_KEY}.profile.${encodeURIComponent(prof)}`
    if (clean) {
      window.localStorage.setItem(WORKSPACE_CWD_STORAGE_KEY, clean)
      window.localStorage.setItem(key, clean)
    } else {
      window.localStorage.removeItem(key)
    }
  } catch {
    // Ignore
  }
}

function projectRootCwd(project) {
  if (!project || project.isNoProject) return ''
  const primary = String(project.path || project.primary_path || '').trim()
  if (primary) return primary
  if (Array.isArray(project.repos)) {
    const repoWithPath = project.repos.find(r => String(r?.path || '').trim())
    if (repoWithPath) return String(repoWithPath.path).trim()
  }
  if (Array.isArray(project.folders)) {
    const primaryFolder = project.folders.find(f => f?.is_primary && String(f?.path || '').trim())
    if (primaryFolder) return String(primaryFolder.path).trim()
    const firstFolder = project.folders.find(f => String(f?.path || '').trim())
    if (firstFolder) return String(firstFolder.path).trim()
  }
  return ''
}

// Use a short-lived Desktop PTY so folder actions do not depend on an open
// chat, and the VS Code CLI inherits the desktop's display/keyring environment.
async function openProjectInVSCode(target, profileKey) {
  if (!target) return
  const terminal = window?.hermesDesktop?.terminal
  if (!terminal || ['start', 'attach', 'onExit', 'write', 'dispose'].some(
    method => typeof terminal[method] !== 'function'
  )) {
    throw new Error('VS Code launcher requires Hermes Desktop terminal support')
  }
  const session = await terminal.start({
    connectionId: host.state.connectionId?.get?.() || null,
    cwd: target,
    profile: profileKey
  })
  if (!session?.id) throw new Error('Unable to start a terminal for VS Code')

  let timer
  let unsubscribe = () => {}
  try {
    const exited = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out opening VS Code')), 15_000)
      unsubscribe = terminal.onExit(session.id, resolve)
    })
    if (!(await terminal.attach(session.id))) {
      throw new Error('Unable to attach to the VS Code launcher terminal')
    }
    const quote = value => `'${String(value).replace(/'/g, `'\\''`)}'`
    // Keep the CLI in the foreground until it hands off; an exiting PTY kills
    // background children. Prefer native Wayland when Desktop uses it.
    const command = `set -- ${quote(target)}\nflags=""\n[ -n "$WAYLAND_DISPLAY" ] && flags="--ozone-platform=wayland"\ncode $flags -- "$1"`
    if (!(await terminal.write(session.id, `exec /bin/sh -c ${quote(command)}\n`))) {
      throw new Error('Unable to write to the VS Code launcher terminal')
    }
    const result = await exited
    if (result?.code && result.code !== '0') {
      throw new Error(`VS Code launcher exited with code ${result.code}`)
    }
    if (result?.signal && result.signal !== '0') {
      throw new Error(`VS Code launcher stopped by signal ${result.signal}`)
    }
  } finally {
    clearTimeout(timer)
    if (typeof unsubscribe === 'function') unsubscribe()
    await Promise.resolve(terminal.dispose(session.id)).catch(() => null)
  }
}

function collectProjectPaths(project) {
  if (!project || project.isNoProject) return []
  const paths = []
  if (project.path) paths.push(project.path)
  if (project.primary_path) paths.push(project.primary_path)
  if (Array.isArray(project.folders)) {
    for (const f of project.folders) {
      if (f?.path) paths.push(f.path)
    }
  }
  if (Array.isArray(project.repos)) {
    for (const repo of project.repos) {
      if (repo?.path) paths.push(repo.path)
      if (Array.isArray(repo?.groups)) {
        for (const group of repo.groups) {
          if (group?.path) paths.push(group.path)
        }
      }
    }
  }
  return paths.map(p => String(p || '').trim()).filter(Boolean)
}

function matchProjectForCwd(cwd, projects) {
  const target = String(cwd || '').trim()
  if (!target) return null

  let best = null
  let bestLen = -1
  let bestExplicit = false

  for (const project of projects) {
    if (!project || project.isNoProject || project.archived) continue
    const isExplicit = !project.isAuto
    const paths = collectProjectPaths(project)

    for (const p of paths) {
      if (isPathUnder(p, target)) {
        const len = comparisonSegments(p).length
        if (len > bestLen || (len === bestLen && isExplicit && !bestExplicit)) {
          bestLen = len
          best = project
          bestExplicit = isExplicit
        }
      }
    }
  }

  return best
}

function applyDraftWorkspaceCwd(targetPath, targetId, targetProfile) {
  if (typeof cancelPendingWorkspaceApply === 'function') {
    cancelPendingWorkspaceApply()
    cancelPendingWorkspaceApply = null
  }

  const cwd = String(targetPath || '').trim()
  const prof = normalizeProfile(targetProfile)
  const scopeVal = cwd
    ? targetId && targetId !== ALL_PROJECTS && targetId !== NO_PROJECT_ID
      ? targetId
      : cwd
    : NO_PROJECT_ID

  writeStoredProjectScope(scopeVal)
  writeStoredWorkspaceCwd(cwd, prof)

  let resolvedCwd = cwd
  let disposed = false
  let reapplying = false

  const apply = () => {
    if (disposed || reapplying) return
    if (host.state.activeSessionId?.get?.()) return
    reapplying = true
    try {
      if (typeof host.state.cwd?.set === 'function') {
        const current = String(host.state.cwd?.get?.() ?? '').trim()
        if (current !== resolvedCwd) {
          host.state.cwd.set(resolvedCwd)
        }
      }
      writeStoredWorkspaceCwd(resolvedCwd, prof)
      writeStoredProjectScope(scopeVal)
    } finally {
      reapplying = false
    }
  }

  apply()

  const unlisten =
    typeof host.state.cwd?.listen === 'function'
      ? host.state.cwd.listen(nextVal => {
          if (disposed || reapplying) return
          if (host.state.activeSessionId?.get?.()) return
          const trimmed = String(nextVal ?? '').trim()
          if (trimmed !== resolvedCwd) {
            apply()
          }
        })
      : null

  const timers = [0, 25, 70, 160, 350, 650].map(ms => window.setTimeout(apply, ms))
  const cleanupTimer = window.setTimeout(() => {
    if (typeof cancelPendingWorkspaceApply === 'function') {
      cancelPendingWorkspaceApply()
    }
  }, 850)

  cancelPendingWorkspaceApply = () => {
    if (disposed) return
    disposed = true
    if (typeof unlisten === 'function') unlisten()
    for (const t of timers) window.clearTimeout(t)
    window.clearTimeout(cleanupTimer)
  }

  if (!cwd) return

  void host
    .request('config.get', {
      key: 'project',
      cwd,
      profile: prof
    })
    .then(info => {
      if (disposed) return
      if (info?.cwd && typeof info.cwd === 'string' && info.cwd.trim()) {
        resolvedCwd = info.cwd.trim()
        apply()
      }
    })
    .catch(() => null)
}

// Canonical chats are hidden from core's session lists. Poll at plugin scope,
// not pane scope, and persist observed activity across reloads/offline deliveries.
function installBotChatActivityTracker(ctx) {
  const storageKey = 'bot-chat-seen-activity'
  let seen = {}
  try {
    const stored = ctx.storage.get(storageKey, {})
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      seen = Object.fromEntries(Object.entries(stored).flatMap(([key, value]) => {
        const record = typeof value === 'number' ? { activity: value, pending: false } : value
        return record && Number.isFinite(record.activity) && record.activity > 0
          ? [[key, { activity: record.activity, pending: record.pending === true, tip: record.tip }]]
          : []
      }))
    }
  } catch {
    // Storage may be unavailable; retain an in-memory baseline for this run.
  }
  const persistSeen = () => {
    try {
      ctx.storage.set(storageKey, seen)
    } catch {
      // Storage is best-effort; keep the pending receipt in memory.
    }
  }
  const readStored = () => {
    try {
      const stored = ctx.storage.get(storageKey, {})
      if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {}
      return Object.fromEntries(Object.entries(stored).flatMap(([key, value]) => {
        const record = typeof value === 'number' ? { activity: value, pending: false } : value
        return record && Number.isFinite(record.activity) && record.activity > 0
          ? [[key, { activity: record.activity, pending: record.pending === true, tip: record.tip }]]
          : []
      }))
    } catch {
      return {}
    }
  }
  let busy = false
  let disposed = false
  let snapshot = []
  let snapshotConnection = null
  const announced = new Map()
  const readTickets = new Map()
  const locallyRead = new Set()
  let rerun = false
  let connectionEpoch = 0

  const isFocused = (canonical, profile) => {
    const owner = host.state.focusedSessionOwner?.get?.()
    const connection = host.state.connectionId?.get?.() || 'local'
    if (!owner || owner.connectionId !== connection) return false
    return normalizeProfile(owner.profile) === profile &&
      [canonical.id, canonical.resolved_id || canonical.id].includes(host.state.focusedStoredSessionId?.get?.())
  }

  const acknowledgeFocused = () => {
    const connection = host.state.connectionId?.get?.() || 'local'
    const owner = host.state.focusedSessionOwner?.get?.()
    const id = host.state.focusedStoredSessionId?.get?.()
    if (disposed || !id || !owner || owner.connectionId !== connection) return
    readTickets.set(JSON.stringify([connection, owner.profile, id]), { ...owner, id })
    for (const row of connection === snapshotConnection ? snapshot : []) {
      const canonical = row?.canonical_session
      const profile = normalizeProfile(row?.name)
      if (!canonical?.id || !Number.isFinite(canonical.last_active) || !isFocused(canonical, profile)) continue
      const key = JSON.stringify([connection, profile, canonical.id])
      // Clear known receipts now; reconcile the read against a fresh gateway
      // snapshot below, never mixing client time with gateway activity time.
      seen = { ...seen, [key]: {
        activity: Math.max(seen[key]?.activity || 0, canonical.last_active || 0),
        pending: false, tip: canonical.resolved_id || canonical.id
      } }
      announced.delete(key)
      locallyRead.add(key)
      persistSeen()
      ackStoredSessionId(canonical.resolved_id || canonical.id, profile)
    }
    if (busy) rerun = true
    else void tick()
  }

  const tick = async () => {
    if (disposed || busy || host.state.gateway?.get?.() !== 'open') return
    busy = true
    const reads = new Map(readTickets)
    const requestEpoch = connectionEpoch
    const connection = host.state.connectionId?.get?.() || 'local'
    try {
      const res = await host.request('profiles.list', { include_sessions: true })
      if (
        disposed ||
        requestEpoch !== connectionEpoch ||
        connection !== (host.state.connectionId?.get?.() || 'local')
      ) return
      if (!Array.isArray(res?.profiles)) return
      const persisted = readStored()
      for (const [key, record] of Object.entries(persisted)) {
        const current = seen[key]
        if (locallyRead.has(key)) continue
        seen[key] = current && current.pending
          ? { ...current, activity: Math.max(current.activity, record.activity) }
          : { ...record, activity: Math.max(current?.activity || 0, record.activity) }
      }
      snapshot = res.profiles
      snapshotConnection = connection
      for (const row of snapshot) {
        const canonical = row?.canonical_session
        const ts = canonical?.last_active
        if (!canonical?.id || !Number.isFinite(ts) || ts <= 0) continue
        const profile = normalizeProfile(row.name)
        const key = JSON.stringify([connection, profile, canonical.id])
        const previous = seen[key]
        const storedId = canonical.resolved_id || canonical.id
        const focused = isFocused(canonical, profile) || [...reads.values()].some(read =>
          read.connectionId === connection && normalizeProfile(read.profile) === profile &&
          [canonical.id, storedId].includes(read.id))
        if (focused) ackStoredSessionId(storedId, profile)
        const pending = !focused && Boolean(previous && (previous.pending || ts > previous.activity))
        const activity = Math.max(previous?.activity || 0, ts)
        const oldTip = previous?.tip
        if (pending && oldTip && oldTip !== storedId) {
          forgetSessionUnread([oldTip], profile)
          announced.delete(key)
        }
        const stamp = JSON.stringify([storedId, activity])
        if (pending && announced.get(key) !== stamp) {
          // Hidden rows cannot rehydrate core's persisted markers on their own.
          // Replay outstanding delivery receipts once per tip/activity per run.
          markSessionUnreadFinished(storedId, profile)
          announced.set(key, stamp)
        } else if (!pending) {
          announced.delete(key)
        }
        seen = { ...seen, [key]: { activity, pending, tip: storedId } }
        persistSeen()
      }
      for (const [key, ticket] of reads) {
        if (readTickets.get(key) === ticket) readTickets.delete(key)
      }
    } catch {
      // Offline/older gateways must not erase known watermarks; retry next tick.
    } finally {
      busy = false
      // A disposed poll must not overwrite its replacement's read receipts.
      if (!disposed) persistSeen()
      if (rerun && !disposed) {
        rerun = false
        void tick()
      }
    }
  }

  const wake = () => void tick()
  const connectionChanged = () => {
    connectionEpoch += 1
    wake()
  }
  const unlisten = [
    ...[host.state.focusedStoredSessionId, host.state.focusedSessionProfile, host.state.focusedSessionOwner]
      .map(state => state?.listen?.(acknowledgeFocused)),
    host.state.gateway?.listen?.(wake),
    host.state.connectionId?.listen?.(connectionChanged)
  ].filter(fn => typeof fn === 'function')
  const timer = window.setInterval(wake, 15_000)
  window.addEventListener('focus', wake)
  wake()
  ctx.onDispose?.(() => {
    disposed = true
    window.clearInterval(timer)
    window.removeEventListener('focus', wake)
    for (const stop of unlisten) stop()
  })
}

function isCanonicalBotChatRow(row) {
  const rootTitle = String(row?.root_title || '').trim()
  const title = String(row?.title || '').trim()
  return rootTitle === CANONICAL_CHAT_TITLE || (!rootTitle && title === CANONICAL_CHAT_TITLE)
}

function resolveExpectHistory(summary) {
  if (typeof summary?.live_message_count === 'number' && Number.isFinite(summary.live_message_count)) {
    return summary.live_message_count > 0
  }
  if (typeof summary?.message_count === 'number' && Number.isFinite(summary.message_count)) {
    return summary.message_count > 0
  }
  return true
}

async function openProfileBotChat(profileKey, profileRow, { openTab = false } = {}) {
  const name = normalizeProfile(profileKey)
  const ownerKey = `bot:local:${name}`
  const intent = openTab ? 'tab' : 'in-place'

  $pendingDraftTarget.set(null)

  const openStored = async (storedId, summary) => {
    if (!storedId || typeof host.openSession !== 'function') return null
    await host.openSession(storedId, {
      profile: name,
      intent,
      awaitHydration: true,
      expectHistory: resolveExpectHistory(summary),
      forceResume: true,
      hydrationTimeoutMs: 60_000,
      keepAllProfilesScope: true,
      workspaceMode: 'bots',
      workspaceOwnerKey: ownerKey,
      retryHydrationTimeoutOnce: true,
      tabTitle: CANONICAL_CHAT_TITLE
    })
    return storedId
  }

  let existing = null
  try {
    const res = await host.request(
      'session.list',
      {
        profile: name,
        title: CANONICAL_CHAT_TITLE,
        limit: PROFILE_SESSION_LIST_LIMIT,
        include_hidden: true
      },
      { spawnPriority: 'foreground' }
    )
    const rows = Array.isArray(res?.sessions) ? res.sessions : []
    existing = rows.find(row => isCanonicalBotChatRow(row)) || null
  } catch {
    if (profileRow?.canonical_session?.id) {
      existing = profileRow.canonical_session
    }
  }

  if (!existing && profileRow?.canonical_session?.id) {
    existing = profileRow.canonical_session
  }

  if (existing?.id) {
    const targetSid = existing.resolved_id || existing.id
    return openStored(targetSid, existing)
  }

  const inflight = canonicalChatFlights.get(name)
  if (inflight) {
    return inflight
  }

  const createPromise = (async () => {
    const res = await host.request(
      'session.create',
      {
        profile: name,
        title: CANONICAL_CHAT_TITLE,
        hidden: true,
        follow_profile_config: true
      },
      { spawnPriority: 'foreground' }
    )
    const sid = res?.stored_session_id
    const runtime = res?.session_id

    if (runtime) {
      try {
        await host.request('session.title', {
          session_id: runtime,
          title: CANONICAL_CHAT_TITLE
        })
      } catch {
        // Ignore if already titled or unsupported
      }
    }

    if (sid && typeof host.openSession === 'function') {
      await host.openSession(sid, {
        profile: name,
        intent: openTab ? 'tab' : 'main',
        keepAllProfilesScope: false,
        workspaceMode: 'bots',
        workspaceOwnerKey: ownerKey,
        tabTitle: CANONICAL_CHAT_TITLE
      })
    }

    notifySidebarSessionsChanged()
    void queryClient.invalidateQueries({ queryKey: [ID, 'directory'] })
    return sid || null
  })().finally(() => {
    canonicalChatFlights.delete(name)
  })

  canonicalChatFlights.set(name, createPromise)
  return createPromise
}

// Session writes (rename/archive/delete) are fenced upstream: read the session's
// mutation snapshot, then send request_id + expected_revision (+ generation)
// with the write. Older backends without the snapshot route get the plain write.
async function mutateSessionHttp(api, sessionId, owner, method, payload) {
  const base = `/api/sessions/${encodeURIComponent(sessionId)}`
  const query = owner ? `?profile=${encodeURIComponent(owner)}` : ''
  const route = owner ? { profile: owner } : {}
  let identity = {}
  try {
    const snap = await api({ ...route, path: `${base}/mutation-snapshot${query}` })
    if (snap && snap.exists) {
      identity = {
        request_id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`,
        expected_revision: snap.runtime_revision,
        ...(Number.isSafeInteger(snap.runtime_generation) ? { expected_generation: snap.runtime_generation } : {})
      }
    }
  } catch (err) {
    if (!/404|not found/i.test(String(err?.message ?? err))) throw err
  }
  if (method === 'DELETE') {
    const params = new URLSearchParams(owner ? { profile: owner } : {})
    for (const [k, v] of Object.entries(identity)) params.set(k, String(v))
    const qs = params.toString()
    return api({ ...route, path: qs ? `${base}?${qs}` : base, method })
  }
  return api({ ...route, path: base, method, body: { ...payload, ...identity, ...route } })
}

function notifySidebarSessionsChanged() {
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel('hermes:sessions')
      ch.postMessage(1)
      ch.close()
    }
  } catch {
    // Ignore
  }
}

// ── Auto-archive for done sessions ──────────────────────────────────────────
// Mirrors Hermes' own idle auto-archive sweep, but scoped to chats this plugin
// marks "done": archive once the chat has been inactive for N days (or hours), never
// delete, and leave pinned / running / open chats alone. Nothing is archived
// before the grace period measured from the moment it was marked done, so a
// freshly finished chat is not hidden out from under the user.

function autoArchiveDoneDays(prefs) {
  const days = Number(prefs?.autoArchiveDoneDays)
  return Number.isFinite(days) && days > 0 ? days : DEFAULT_AUTO_ARCHIVE_DAYS
}

// The threshold is stored in days (fractional for sub-day choices, so existing
// prefs keep working); the settings control uses 'Nh' ids for those.
function autoArchiveDoneOptionId(days) {
  return days < 1 ? `${Math.round(days * 24)}h` : String(days)
}

function autoArchiveDoneOptionDays(id) {
  const value = String(id)
  return value.endsWith('h') ? Number(value.slice(0, -1)) / 24 : Number(value)
}

function doneSessionKeyForRow(row, doneIds) {
  const root = row?._lineage_root_id
  if (root && doneIds.has(root)) return root
  return row?.id && doneIds.has(row.id) ? row.id : null
}

function autoArchiveCandidateForRow(row, doneKey, meta, { nowMs, days, focusedIds }) {
  if (!row?.id || isCanonicalBotChatRow(row)) return null
  // Same exemptions as the core sweep (pinned), plus anything still live or
  // currently open: archiving those would yank a chat the user is looking at.
  if (row.archived || row.pinned || row.is_active || row.scheduler_owned || row.running) {
    return null
  }
  if (
    focusedIds?.has(row.id) ||
    (row._lineage_root_id && focusedIds.has(row._lineage_root_id))
  ) {
    return null
  }
  // Already swept once: a deliberate unarchive is respected until the user
  // marks the chat done again (which clears this marker).
  if (meta?.autoArchivedAt) return null
  const markedAtMs = Number(meta?.at) || 0
  const lastActiveMs = Math.max(
    markedAtMs,
    ...['last_active', 'last_activity_at', 'ended_at', 'started_at'].map(
      key => (Number(row[key]) || 0) * 1000
    )
  )
  if (nowMs - lastActiveMs < days * 86_400_000) return null
  return { id: row.id, doneKey }
}

// Dependency-injected so the headless tests can drive it without the host.
// `profiles` are profile keys, `listSessionsPage(profile, offset)` returns a
// REST /api/sessions page, and `archiveSession(candidate)` performs the write.
async function sweepAutoArchiveDone(deps) {
  const { prefs, doneIds, meta, profiles, listSessionsPage, archiveSession } = deps
  const nowMs = deps.nowMs ?? Date.now()
  const focusedIds = deps.focusedIds || new Set()
  const result = { skipped: false, archived: 0, candidates: [] }
  if (prefs?.autoArchiveDone !== true || doneIds.size === 0) {
    result.skipped = true
    return result
  }
  const days = autoArchiveDoneDays(prefs)
  const candidates = []
  // A done id is claimed by the first profile that lists it; ids the current
  // page window never reaches are simply left for a later sweep.
  const claimed = new Set()
  for (const profile of profiles) {
    if (claimed.size >= doneIds.size) break
    for (let pageIndex = 0; pageIndex < AUTO_ARCHIVE_MAX_PAGES; pageIndex += 1) {
      let page
      try {
        page = await listSessionsPage(profile, pageIndex * AUTO_ARCHIVE_PAGE_LIMIT)
      } catch {
        break // Profile offline or store unreadable: try the next one.
      }
      const rows = Array.isArray(page?.sessions) ? page.sessions : []
      for (const row of rows) {
        const doneKey = doneSessionKeyForRow(row, doneIds)
        if (!doneKey || claimed.has(doneKey)) continue
        claimed.add(doneKey)
        const candidate = autoArchiveCandidateForRow(row, doneKey, meta.get(doneKey), {
          nowMs,
          days,
          focusedIds
        })
        if (candidate) candidates.push({ ...candidate, profile })
      }
      if (rows.length < AUTO_ARCHIVE_PAGE_LIMIT || claimed.size >= doneIds.size) break
    }
  }

  const nextMeta = new Map(meta)
  for (const candidate of candidates) {
    result.candidates.push(candidate.id)
    try {
      await archiveSession(candidate)
      nextMeta.set(candidate.doneKey, {
        ...(nextMeta.get(candidate.doneKey) || {}),
        autoArchivedAt: nowMs
      })
      result.archived += 1
    } catch {
      // Leave the marker untouched so the next sweep retries.
    }
  }
  if (result.archived > 0) deps.writeMeta?.(nextMeta)
  return result
}

function installAutoArchiveDone(ctx, prefs, invalidateAll) {
  let running = false
  let lastRunAt = 0

  const tick = async () => {
    if (running) return
    if (Date.now() - lastRunAt < AUTO_ARCHIVE_MIN_GAP_MS) return
    if (prefs.get().autoArchiveDone !== true) return
    if (readDoneSessions().size === 0) return
    if (host.state.gateway?.get?.() !== 'open') return
    const api = typeof window !== 'undefined' ? window.hermesDesktop?.api : null
    if (typeof api !== 'function') return
    running = true
    lastRunAt = Date.now()
    try {
      let rawProfiles = []
      try {
        const rpc = await host.request('profiles.list', {})
        if (Array.isArray(rpc?.profiles) && rpc.profiles.length > 0) rawProfiles = rpc.profiles
      } catch {
        // Fall through to host.profiles.list()
      }
      if (rawProfiles.length === 0) {
        try {
          const res = await host.profiles.list()
          if (Array.isArray(res?.profiles)) rawProfiles = res.profiles
        } catch {
          // Ignore
        }
      }
      if (rawProfiles.length === 0) rawProfiles = [{ name: 'default' }]
      const profiles = [...new Set(rawProfiles.map(p => normalizeProfile(p?.name)))]

      const result = await sweepAutoArchiveDone({
        prefs: prefs.get(),
        doneIds: readDoneSessions(),
        meta: readDoneSessionMeta(),
        profiles,
        focusedIds: new Set(
          [
            host.state.activeSessionId?.get?.(),
            host.state.focusedStoredSessionId?.get?.()
          ].filter(Boolean)
        ),
        listSessionsPage: (profile, offset) =>
          api({
            profile,
            path: `/api/sessions?limit=${AUTO_ARCHIVE_PAGE_LIMIT}&offset=${offset}&order=recent&archived=include&profile=${encodeURIComponent(profile)}`
          }),
        archiveSession: candidate => {
          const owner = candidate.profile && candidate.profile !== 'default' ? candidate.profile : null
          return mutateSessionHttp(api, candidate.id, owner, 'PATCH', { archived: true })
        },
        writeMeta: writeDoneSessionMeta
      })
      if (result.archived > 0) {
        notifySidebarSessionsChanged()
        invalidateAll()
        host.notify({
          durationMs: 4_000,
          kind: 'info',
          message: `Auto-archived ${result.archived} done chat${result.archived === 1 ? '' : 's'}`
        })
      }
    } catch {
      // Housekeeping must never break the sidebar; the next sweep retries.
    } finally {
      running = false
    }
  }

  const interval = window.setInterval(() => void tick(), AUTO_ARCHIVE_SWEEP_MS)
  const onDoneChanged = () => void tick()
  const onFocus = () => void tick()
  window.addEventListener(DONE_SESSIONS_EVENT, onDoneChanged)
  window.addEventListener('focus', onFocus)
  ctx.onDispose?.(() => {
    window.clearInterval(interval)
    window.removeEventListener(DONE_SESSIONS_EVENT, onDoneChanged)
    window.removeEventListener('focus', onFocus)
  })
  if (typeof prefs.listen === 'function') {
    const unsub = prefs.listen((next, previous) => {
      if (
        next.autoArchiveDone !== previous?.autoArchiveDone ||
        next.autoArchiveDoneDays !== previous?.autoArchiveDoneDays
      ) {
        lastRunAt = 0
        void tick()
      }
    })
    ctx.onDispose?.(unsub)
  }
  // Give the gateway a moment to come up before the first sweep.
  const initial = window.setTimeout(() => void tick(), 20_000)
  ctx.onDispose?.(() => window.clearTimeout(initial))
}

// ── Profile Avatar Resolution ────────────────────────────────────────────────

function defaultShapeFor(name) {
  let hash = 0
  const str = String(name || 'agent')
  for (let i = 0; i < str.length; i++) {
    hash = (hash * 31 + str.charCodeAt(i)) >>> 0
  }
  return AVATAR_SHAPES[hash % AVATAR_SHAPES.length]
}

function isDarkColor(color) {
  if (!color || typeof color !== 'string' || !color.startsWith('#')) {
    return false
  }
  try {
    const n = parseInt(color.slice(1), 16)
    const r = (n >> 16) & 255
    const g = (n >> 8) & 255
    const b = n & 255
    return 0.2126 * r + 0.7152 * g + 0.0722 * b < 110
  } catch {
    return false
  }
}

function isBlobShape(shape) {
  return shape === 'blobatar' || (typeof shape === 'string' && shape.startsWith('blobatar:'))
}

function parseBlobShape(shape, name) {
  const parts = typeof shape === 'string' ? shape.split(':') : []
  const seedPart = parts[1] || ''
  const kind = BLOB_KINDS.includes(parts[2]) ? parts[2] : ''
  return {
    seed: seedPart || name || 'agent',
    seedPart,
    kind
  }
}

function readLiveBotMeta(profileName, profileRow) {
  const key = normalizeProfile(profileName)
  const serverMeta =
    profileRow?.ui_meta?.['hermes-bots'] && typeof profileRow.ui_meta['hermes-bots'] === 'object'
      ? profileRow.ui_meta['hermes-bots']
      : {}

  let rosterMeta = {}
  try {
    const queries = queryClient.getQueriesData?.({ queryKey: ['hermes-bots', 'roster'] }) || []
    for (const [, data] of queries) {
      const list = Array.isArray(data?.profiles) ? data.profiles : []
      const match = list.find(p => normalizeProfile(p?.name) === key)
      if (match?.ui_meta?.['hermes-bots'] && typeof match.ui_meta['hermes-bots'] === 'object') {
        rosterMeta = { ...rosterMeta, ...match.ui_meta['hermes-bots'] }
      }
    }
  } catch {
    // Ignore query cache read errors
  }

  let localMeta = {}
  try {
    const rawV1 = window.localStorage.getItem('hermes.plugin.hermes-bots.bot-meta')
    if (rawV1) {
      const parsed = JSON.parse(rawV1)
      if (parsed && typeof parsed[key] === 'object' && parsed[key]) {
        localMeta = { ...localMeta, ...parsed[key] }
      }
    }
    const rawV2 = window.localStorage.getItem('hermes.plugin.hermes-bots.bot-meta-v2')
    if (rawV2) {
      const parsed = JSON.parse(rawV2)
      if (parsed && typeof parsed === 'object') {
        if (parsed[key] && typeof parsed[key] === 'object') {
          localMeta = { ...localMeta, ...parsed[key] }
        }
        const connId = String(host.state.connectionId?.get?.() || 'local').trim()
        if (parsed[`${connId}::${key}`] && typeof parsed[`${connId}::${key}`] === 'object') {
          localMeta = { ...localMeta, ...parsed[`${connId}::${key}`] }
        }
        for (const [k, v] of Object.entries(parsed)) {
          if (k.endsWith(`::${key}`) && v && typeof v === 'object') {
            localMeta = { ...localMeta, ...v }
          }
        }
      }
    }
  } catch {
    // Ignore storage read errors
  }

  return {
    ...serverMeta,
    ...rosterMeta,
    ...localMeta
  }
}

function resolveDisplayName(profileRow, fallbackName) {
  const key = normalizeProfile(profileRow?.name || fallbackName)
  const liveMeta = readLiveBotMeta(key, profileRow)
  const botTitle = String(
    liveMeta?.title ||
      profileRow?.bot_title ||
      profileRow?.ui_meta?.['hermes-bots']?.title ||
      profileRow?.title ||
      ''
  ).trim()
  if (botTitle) return botTitle

  const displayName = String(profileRow?.display_name || '').trim()
  if (displayName) return displayName

  return key === 'default' ? 'Hermes' : titleize(key)
}

function resolveAppearance(profileName, profileRow, assetUrl) {
  const key = normalizeProfile(profileName)
  const meta = readLiveBotMeta(key, profileRow)
  const isPrimary = key.toLowerCase() === 'default'
  const userCustomized = Boolean(meta?.custom || meta?.color || meta?.shape)

  if (isPrimary && !userCustomized) {
    return {
      shape: 'squircle',
      color: PRIMARY_AVATAR_COLOR,
      image: assetUrl || null
    }
  }

  const shape = meta.shape || defaultShapeFor(key)

  // The server-side avatar for a vector blobatar is a 160px raster of the face
  // as it looked when first pushed. It is never refreshed after re-randomizing
  // or locking a new seed, so it would mask the live face. Prefer the live
  // blobatar unless the user explicitly chose a photo.
  const isPhoto = meta.imageKind === 'photo' || Boolean(meta.image) || Boolean(meta.pet)
  const image = isBlobShape(shape) && !isPhoto ? null : assetUrl || null

  return {
    shape,
    color: meta.color || profileColor(key) || PRIMARY_AVATAR_COLOR,
    image
  }
}

function resolveProfileTintColor(profileName, profileRow, assetUrl) {
  const key = normalizeProfile(profileName)
  const { color } = resolveAppearance(key, profileRow, assetUrl)

  const meta = readLiveBotMeta(key, profileRow)
  if (typeof meta?.color === 'string' && meta.color.trim()) {
    return meta.color.trim()
  }

  try {
    const rawOverrides = window.localStorage.getItem('hermes.desktop.profileColors')
    if (rawOverrides) {
      const parsed = JSON.parse(rawOverrides)
      if (parsed && typeof parsed[key] === 'string' && parsed[key].trim()) {
        return parsed[key].trim()
      }
    }
  } catch {
    // Ignore storage read errors
  }

  return color || profileColor(key) || PRIMARY_AVATAR_COLOR
}

function ensureProfileAvatarAsset(profileName) {
  const key = normalizeProfile(profileName)
  const current = $avatarAssetMap.get()
  if (key in current || avatarInflight.has(key)) {
    return
  }
  if (host.state.gateway?.get?.() !== 'open') {
    return
  }

  avatarInflight.add(key)
  host
    .request('profiles.get_asset', { name: key, asset: 'avatar' })
    .then(res => {
      const url = res?.found && typeof res.data === 'string' && res.data ? res.data : null
      $avatarAssetMap.set({ ...$avatarAssetMap.get(), [key]: url })
    })
    .catch(() => {
      // Do not negative-cache transient RPC errors
    })
    .finally(() => {
      avatarInflight.delete(key)
    })
}

function StaticMathFace({ shape, color, size }) {
  const eyeFill = isDarkColor(color) ? 'rgba(232,220,195,0.95)' : 'rgba(0,0,0,0.85)'
  const hlFill = isDarkColor(color) ? 'rgba(0,0,0,0.6)' : 'rgba(255,255,255,0.85)'
  const eyeY = shape === 'cloud' ? 22 : 17.5

  let bodyNode
  switch (shape) {
    case 'squircle':
      bodyNode = jsx('rect', { fill: color, height: 34, rx: 11, width: 34, x: 3, y: 3 })
      break
    case 'pill':
      bodyNode = jsx('rect', { fill: color, height: 28, rx: 14, width: 36, x: 2, y: 6 })
      break
    case 'triangle':
    case 'tetrahedron':
      bodyNode = jsx('path', {
        d: 'M20 5.5 L36 33.5 L4 33.5 Z',
        fill: color,
        stroke: color,
        strokeLinejoin: 'round',
        strokeWidth: 5
      })
      break
    case 'hexagon':
    case 'icosahedron':
    case 'dodecahedron':
      bodyNode = jsx('path', {
        d: 'M20 3.5 L34.5 11.75 L34.5 28.25 L20 36.5 L5.5 28.25 L5.5 11.75 Z',
        fill: color,
        stroke: color,
        strokeLinejoin: 'round',
        strokeWidth: 4
      })
      break
    case 'cloud':
      bodyNode = jsx('path', {
        d: 'M11 32 a7.5 7.5 0 0 1 -1 -14.9 A9.5 9.5 0 0 1 29 12.5 A7 7 0 0 1 30 32 Z',
        fill: color
      })
      break
    case 'drop':
      bodyNode = jsx('path', {
        d: 'M20 3 C20 3 6 20 6 27 a14 13.5 0 0 0 28 0 C34 20 20 3 20 3 Z',
        fill: color
      })
      break
    default:
      bodyNode = jsx('circle', { cx: 20, cy: 20, fill: color, r: 17.5 })
      break
  }

  return jsxs('svg', {
    'aria-hidden': 'true',
    className: 'block shrink-0 overflow-visible',
    height: size,
    viewBox: '0 0 40 40',
    width: size,
    children: [
      bodyNode,
      jsxs('g', {
        children: [
          jsx('ellipse', { cx: 15.2, cy: eyeY, fill: eyeFill, rx: 2.3, ry: 2.5 }),
          jsx('ellipse', { cx: 24.8, cy: eyeY, fill: eyeFill, rx: 2.3, ry: 2.5 }),
          jsx('circle', { cx: 14.5, cy: eyeY - 0.7, fill: hlFill, r: 0.7 }),
          jsx('circle', { cx: 24.1, cy: eyeY - 0.7, fill: hlFill, r: 0.7 })
        ]
      })
    ]
  })
}

function ProfileAvatarGraphic({ profileName, profileRow, assetUrl, size = 16, shapeStyle = 'rounded' }) {
  useValue($appearanceDigest)
  const { shape, color, image } = resolveAppearance(profileName, profileRow, assetUrl)
  const radiusClass = shapeStyle === 'circle' ? 'rounded-full' : 'rounded-[24%]'

  if (image) {
    return jsx('img', {
      alt: '',
      'aria-hidden': 'true',
      className: cn('block shrink-0 object-cover', radiusClass),
      src: image,
      style: { width: size, height: size }
    })
  }

  if (isBlobShape(shape)) {
    const { seed, kind } = parseBlobShape(shape, profileName)
    const traits = kind && BLOB_KIND_TRAIT[kind] !== undefined ? { shape: BLOB_KIND_TRAIT[kind] } : undefined

    if (typeof blobatarSvg === 'function') {
      try {
        const svgMarkup = blobatarSvg(seed, { size, ...(traits ? { traits } : {}) })
        if (svgMarkup) {
          return jsx('span', {
            'aria-hidden': 'true',
            className: cn('inline-block shrink-0 overflow-hidden', radiusClass),
            dangerouslySetInnerHTML: { __html: svgMarkup },
            style: { width: size, height: size, lineHeight: 0 }
          })
        }
      } catch {
        // Fall through
      }
    }

    if (typeof Blobatar === 'function') {
      return jsx('span', {
        'aria-hidden': 'true',
        className: cn('inline-flex shrink-0 items-center justify-center overflow-hidden', radiusClass),
        style: { width: size, height: size, lineHeight: 0 },
        children: jsx(Blobatar, { name: seed, id: seed, size, ...(traits ? { traits } : {}) })
      })
    }
  }

  if (shape) {
    return jsx(StaticMathFace, { shape, color, size })
  }

  const initial = String(profileName || 'H')
    .trim()
    .charAt(0)
    .toUpperCase()

  return jsx('span', {
    'aria-hidden': 'true',
    className: cn(
      'inline-grid shrink-0 place-items-center font-semibold uppercase leading-none',
      radiusClass
    ),
    style: {
      width: size,
      height: size,
      fontSize: Math.max(8, Math.round(size * 0.55)),
      backgroundColor: profileColorSoft(color, 22),
      color
    },
    children: initial
  })
}

function ProjectGlyph({ project, size = '0.8125rem' }) {
  const color = project?.color || null
  const iconName =
    project?.icon ||
    (project?.isNoProject ? 'home' : project?.isAuto ? 'repo' : 'folder-library')

  if (color && !project?.icon && !project?.isNoProject) {
    return jsx('span', {
      'aria-hidden': 'true',
      className: 'inline-flex shrink-0 items-center justify-center',
      style: { color },
      children: jsx(Codicon, { className: 'shrink-0', name: iconName, size })
    })
  }

  return jsx(Codicon, {
    className: cn('shrink-0', !color && 'text-(--ui-text-tertiary)'),
    name: iconName,
    size,
    style: color ? { color } : undefined
  })
}

// ── Data Fetching: Profiles -> Projects -> Sessions ──────────────────────────

function extractHydratedSessions(projectNode, profileKey) {
  const byId = new Map()
  const add = s => {
    if (!s || !s.id || s.archived) return
    if (!byId.has(s.id)) {
      byId.set(s.id, { ...s, profile: profileKey })
    }
  }

  if (Array.isArray(projectNode?.previewSessions)) {
    for (const s of projectNode.previewSessions) add(s)
  }
  if (Array.isArray(projectNode?.repos)) {
    for (const repo of projectNode.repos) {
      if (Array.isArray(repo?.groups)) {
        for (const group of repo.groups) {
          if (Array.isArray(group?.sessions)) {
            for (const s of group.sessions) add(s)
          }
        }
      }
    }
  }

  return [...byId.values()].sort(
    (a, b) => (b.last_active || b.started_at || 0) - (a.last_active || a.started_at || 0)
  )
}

async function fetchProfileProjectsData(gatewayState) {
  let rawProfiles = []

  try {
    if (gatewayState === 'open') {
      const rpc = await host.request('profiles.list', { include_sessions: true })
      if (Array.isArray(rpc?.profiles) && rpc.profiles.length > 0) {
        rawProfiles = rpc.profiles
      }
    }
  } catch {
    // Fall through to host.profiles.list()
  }

  if (rawProfiles.length === 0) {
    try {
      const res = await host.profiles.list()
      if (Array.isArray(res?.profiles)) {
        rawProfiles = res.profiles
      }
    } catch {
      // Ignore
    }
  }

  if (rawProfiles.length === 0) {
    rawProfiles = [{ name: 'default', is_default: true }]
  }

  for (const p of rawProfiles) {
    if (p?.has_avatar) {
      ensureProfileAvatarAsset(normalizeProfile(p.name))
    }
  }

  const sortedProfiles = [...rawProfiles].sort((a, b) => {
    const aDef = Boolean(a?.is_default || normalizeProfile(a?.name) === 'default')
    const bDef = Boolean(b?.is_default || normalizeProfile(b?.name) === 'default')
    if (aDef !== bDef) return aDef ? -1 : 1
    return resolveDisplayName(a, a?.name).localeCompare(resolveDisplayName(b, b?.name))
  })

  if (gatewayState !== 'open') {
    return sortedProfiles.map(p => {
      const key = normalizeProfile(p.name)
      return {
        key,
        displayName: resolveDisplayName(p, key),
        profileRow: p,
        activeId: null,
        projects: [],
        cronJobs: [],
        explicitCount: 0,
        totalSessions: 0,
        totalTokens: 0,
        totalCostUsd: 0
      }
    })
  }

  const dismissed = readDismissedAutoProjects()

  const perProfile = await Promise.all(
    sortedProfiles.map(async profileRow => {
      const key = normalizeProfile(profileRow.name)
      const [treeRes, listRes, cronRes] = await Promise.all([
        host
          .request('projects.tree', { profile: key, preview_limit: 40 })
          .catch(() => null),
        host
          .request('projects.list', { profile: key })
          .catch(() => null),
        (typeof window !== 'undefined' && window.hermesDesktop?.api
          ? window.hermesDesktop.api({
              profile: key,
              path: `/api/cron/jobs?profile=${encodeURIComponent(key)}`
            })
          : Promise.resolve(null)
        ).catch(() => null)
      ])

      const cronJobs = Array.isArray(cronRes)
        ? cronRes
        : Array.isArray(cronRes?.jobs)
          ? cronRes.jobs
          : []

      const explicitById = new Map()
      if (Array.isArray(listRes?.projects)) {
        for (const p of listRes.projects) {
          if (p && p.id && !p.archived) {
            explicitById.set(p.id, p)
          }
        }
      }

      const merged = []
      const seenIds = new Set()
      const treeNodes = Array.isArray(treeRes?.projects) ? treeRes.projects : []

      for (const node of treeNodes) {
        if (!node || !node.id || node.archived) continue
        if (node.isAuto && dismissed.has(node.id)) continue
        // Auto-discovered repos without sessions in this profile are disk-scan
        // entries rather than profile-owned work; filter them out to match core.
        if (node.isAuto && !node.isNoProject && (node.sessionCount || 0) <= 0) {
          continue
        }
        if (!node.isNoProject && !node.isAuto && !explicitById.has(node.id)) {
          continue
        }

        const explicit = explicitById.get(node.id)
        const sessions = extractHydratedSessions(node, key)
        const rootPath =
          node.path ||
          explicit?.primary_path ||
          explicit?.folders?.[0]?.path ||
          null

        const item = {
          id: node.id,
          profile: key,
          label: node.isNoProject
            ? 'Home'
            : String(node.label || explicit?.name || pathLeaf(rootPath) || node.id),
          description: explicit?.description || null,
          path: rootPath,
          primary_path: explicit?.primary_path || rootPath,
          color: node.color ?? explicit?.color ?? null,
          icon: node.icon ?? explicit?.icon ?? null,
          isAuto: Boolean(node.isAuto),
          isNoProject: Boolean(node.isNoProject),
          sessionCount:
            typeof node.sessionCount === 'number' ? node.sessionCount : sessions.length,
          lastActive: typeof node.lastActive === 'number' ? node.lastActive : 0,
          totalTokens: typeof node.totalTokens === 'number' ? node.totalTokens : 0,
          totalCostUsd: typeof node.totalCostUsd === 'number' ? node.totalCostUsd : 0,
          repos: Array.isArray(node.repos) ? node.repos : [],
          folders: Array.isArray(explicit?.folders) ? explicit.folders : [],
          sessionIds: Array.isArray(node.sessionIds) ? node.sessionIds : [],
          previewSessions: sessions
        }

        seenIds.add(item.id)
        merged.push(item)
      }

      for (const [id, p] of explicitById.entries()) {
        if (seenIds.has(id)) continue
        const rootPath = p.primary_path || p.folders?.[0]?.path || null
        merged.push({
          id: p.id,
          profile: key,
          label: String(p.name || pathLeaf(rootPath) || p.id),
          description: p.description || null,
          path: rootPath,
          primary_path: p.primary_path || rootPath,
          color: p.color ?? null,
          icon: p.icon ?? null,
          isAuto: false,
          isNoProject: false,
          sessionCount: 0,
          lastActive: p.updated_at || p.created_at || 0,
          totalTokens: 0,
          totalCostUsd: 0,
          repos: [],
          folders: Array.isArray(p.folders) ? p.folders : [],
          sessionIds: [],
          previewSessions: []
        })
      }

      // Ensure a synthetic Home bucket exists if there are none yet
      if (!merged.some(p => p.isNoProject)) {
        merged.push({
          id: NO_PROJECT_ID,
          profile: key,
          label: 'Home',
          description: null,
          path: null,
          primary_path: null,
          color: null,
          icon: 'home',
          isAuto: false,
          isNoProject: true,
          sessionCount: 0,
          lastActive: 0,
          totalTokens: 0,
          totalCostUsd: 0,
          repos: [],
          folders: [],
          sessionIds: [],
          previewSessions: []
        })
      }

      const activeId = treeRes?.active_id ?? listRes?.active_id ?? null
      const explicitCount = merged.filter(p => !p.isNoProject && !p.isAuto).length
      const totalSessions = merged.reduce((acc, p) => acc + (p.sessionCount || 0), 0)
      const totalTokens = merged.reduce((acc, p) => acc + (p.totalTokens || 0), 0)
      const totalCostUsd = merged.reduce((acc, p) => acc + (p.totalCostUsd || 0), 0)

      return {
        key,
        displayName: resolveDisplayName(profileRow, key),
        profileRow,
        activeId,
        projects: merged,
        cronJobs,
        explicitCount,
        totalSessions,
        totalTokens,
        totalCostUsd
      }
    })
  )

  return perProfile
}

function useProfileProjectsDirectory() {
  const gatewayState = useValue(host.state.gateway)

  return useQuery({
    queryKey: [ID, 'directory', gatewayState],
    queryFn: () => fetchProfileProjectsData(gatewayState),
    staleTime: 8_000,
    refetchInterval: 15_000
  })
}

function sortProfileProjects(projects, activeId, prefs, starredProjects = null, profileKey = null) {
  const showAuto = prefs.showAutoProjects !== false
  const showHome = prefs.showHomeBucket !== false
  const showEmpty = prefs.showEmptyProjects !== false
  const sortMode = prefs.projectSort || 'recent'

  const filtered = projects.filter(p => {
    if (!p) return false
    if (p.isNoProject) {
      return Boolean(showHome)
    }
    const starred =
      typeof isProjectStarred === 'function' &&
      isProjectStarred(starredProjects, profileKey || p.profile, p)
    if (p.isAuto) {
      return showAuto && ((p.sessionCount || 0) > 0 || starred)
    }
    if (!showEmpty && (p.sessionCount || 0) <= 0 && !starred) {
      return false
    }
    return true
  })

  return [...filtered].sort((a, b) => {
    // "Home" always sits FIRST at the top of each profile's project list
    if (a.isNoProject !== b.isNoProject) return a.isNoProject ? -1 : 1

    // Explicit projects before auto-discovered repos
    if (!a.isAuto !== !b.isAuto) return a.isAuto ? 1 : -1

    const aActive = Boolean(activeId && a.id === activeId && !a.isAuto)
    const bActive = Boolean(activeId && b.id === activeId && !b.isAuto)
    if (aActive !== bActive) return aActive ? -1 : 1

    if (sortMode === 'name') {
      return String(a.label || '').localeCompare(String(b.label || ''), undefined, {
        sensitivity: 'base'
      })
    }

    if (sortMode === 'sessions') {
      const byCount = (b.sessionCount || 0) - (a.sessionCount || 0)
      if (byCount !== 0) return byCount
    }

    const byTime = (b.lastActive || 0) - (a.lastActive || 0)
    if (byTime !== 0) return byTime

    return String(a.label || '').localeCompare(String(b.label || ''), undefined, {
      sensitivity: 'base'
    })
  })
}

function filterProfileProjectsForPicker(projects, activeId, prefs, query) {
  const sorted = sortProfileProjects(projects || [], activeId, {
    ...(prefs || {}),
    showEmptyProjects: true
  })
  const q = String(query || '').trim().toLowerCase()
  if (!q) return sorted
  return sorted.filter(proj => {
    const rootPath = projectRootCwd(proj)
    const fmtPath = rootPath ? displayPath(rootPath) : ''
    return (
      String(proj.label || '').toLowerCase().includes(q) ||
      fmtPath.toLowerCase().includes(q) ||
      String(rootPath || '').toLowerCase().includes(q)
    )
  })
}

// ── Dialogs (Create / Edit Project, Confirm Delete) ──────────────────────────

function ProjectEditorDialog({ state, onClose, profiles, onSaved }) {
  const open = Boolean(state)
  const isEdit = state?.mode === 'edit'
  const [profile, setProfile] = useState(state?.profile || 'default')
  const [name, setName] = useState(state?.project?.label || '')
  const [folder, setFolder] = useState(state?.project?.path || '')
  const [color, setColor] = useState(state?.project?.color || null)
  const [icon, setIcon] = useState(state?.project?.icon || 'folder-library')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!state) return
    setProfile(state.profile || 'default')
    setName(state.project?.label || '')
    setFolder(state.project?.path || '')
    setColor(state.project?.color || null)
    setIcon(state.project?.icon || 'folder-library')
    setSaving(false)
  }, [state])

  const handleBrowse = async () => {
    const selectPaths = window.hermesDesktop?.selectPaths
    if (typeof selectPaths !== 'function') {
      host.notify({
        kind: 'warning',
        message: 'Native folder picker is unavailable in this environment.'
      })
      return
    }
    try {
      const picked = await selectPaths({
        directories: true,
        multiple: false,
        profile
      })
      const chosen = Array.isArray(picked) && picked[0] ? String(picked[0]).trim() : ''
      if (chosen) {
        setFolder(chosen)
        if (!name.trim()) {
          setName(pathLeaf(chosen) || chosen)
        }
      }
    } catch (err) {
      host.notifyError?.(err, 'Failed to pick folder')
    }
  }

  const handleSubmit = async event => {
    event?.preventDefault?.()
    if (saving) return

    const trimmedName = name.trim() || pathLeaf(folder) || ''
    const trimmedFolder = folder.trim()

    if (!trimmedName) {
      host.notify({ kind: 'warning', message: 'Please enter a project name.' })
      return
    }
    if (!isEdit && !trimmedFolder) {
      host.notify({ kind: 'warning', message: 'Please choose a project folder.' })
      return
    }

    setSaving(true)
    try {
      const targetProf = normalizeProfile(profile)
      if (isEdit && state?.project?.id) {
        const sourceProf = normalizeProfile(state.profile)
        const pid = state.project.id

        if (sourceProf !== targetProf) {
          // Transfer project to the newly selected profile
          const foldersToCopy =
            Array.isArray(state.project.folders) && state.project.folders.length > 0
              ? state.project.folders.map(f => f.path).filter(Boolean)
              : trimmedFolder
                ? [trimmedFolder]
                : []
          if (trimmedFolder && !foldersToCopy.includes(trimmedFolder)) {
            foldersToCopy.unshift(trimmedFolder)
          }

          await host.request('projects.create', {
            name: trimmedName,
            folders: foldersToCopy,
            primary_path: trimmedFolder || state.project.path || undefined,
            color: color || null,
            icon: icon || null,
            use: true,
            profile: targetProf
          })
          await host.request('projects.delete', {
            id: pid,
            profile: sourceProf
          })
          host.notify({
            durationMs: 2_500,
            kind: 'success',
            message: `Moved "${trimmedName}" to ${targetProf}`
          })
        } else {
          await host.request('projects.update', {
            id: pid,
            name: trimmedName,
            color: color || null,
            icon: icon || null,
            profile: targetProf
          })
          if (trimmedFolder && trimmedFolder !== state.project.path) {
            await host
              .request('projects.add_folder', {
                id: pid,
                path: trimmedFolder,
                is_primary: true,
                profile: targetProf
              })
              .catch(() => null)
            await host
              .request('projects.set_primary', {
                id: pid,
                path: trimmedFolder,
                profile: targetProf
              })
              .catch(() => null)
          }
          host.notify({
            durationMs: 2_000,
            kind: 'success',
            message: `Updated project "${trimmedName}"`
          })
        }
      } else {
        await host.request('projects.create', {
          name: trimmedName,
          folders: [trimmedFolder],
          primary_path: trimmedFolder,
          color: color || null,
          icon: icon || null,
          use: true,
          profile: targetProf
        })
        host.notify({
          durationMs: 2_000,
          kind: 'success',
          message: `Created project "${trimmedName}" in ${targetProf}`
        })
      }

      onSaved?.(targetProf)
      onClose()
    } catch (err) {
      host.notifyError?.(err, isEdit ? 'Failed to update project' : 'Failed to create project')
    } finally {
      setSaving(false)
    }
  }

  return jsx(Dialog, {
    open,
    onOpenChange: nextOpen => {
      if (!nextOpen) onClose()
    },
    children: jsx(DialogContent, {
      className: 'sm:max-w-md',
      children: jsxs('form', {
        onSubmit: handleSubmit,
        className: 'flex flex-col gap-4',
        children: [
          jsxs(DialogHeader, {
            children: [
              jsx(DialogTitle, {
                children: isEdit ? 'Edit Project' : 'New Project'
              }),
              jsx(DialogDescription, {
                children: isEdit
                  ? 'Update project name, appearance, workspace folder, or owning profile.'
                  : 'Create a project workspace scoped to a specific Hermes profile.'
              })
            ]
          }),
          jsxs('div', {
            className: 'flex flex-col gap-3',
            children: [
              // Profile selector
              jsxs('div', {
                className: 'flex flex-col gap-1.5',
                children: [
                  jsx('label', {
                    className: 'text-xs font-medium text-(--ui-text-secondary)',
                    children: 'Owning Profile'
                  }),
                  jsx('div', {
                    className: 'flex flex-wrap gap-1.5',
                    children: profiles.map(prof => {
                      const selected = prof.key === normalizeProfile(profile)
                      return jsx(
                        Button,
                        {
                          type: 'button',
                          size: 'sm',
                          variant: selected ? 'secondary' : 'ghost',
                          className: cn(
                            'h-7 gap-1.5 px-2.5 text-xs',
                            selected &&
                              'border border-(--ui-stroke-secondary) bg-(--ui-control-active-background) font-medium text-foreground'
                          ),
                          onClick: () => setProfile(prof.key),
                          children: jsxs('span', {
                            className: 'flex items-center gap-1.5',
                            children: [
                              jsx(ProfileAvatarGraphic, {
                                profileName: prof.key,
                                profileRow: prof.profileRow,
                                assetUrl: $avatarAssetMap.get()[prof.key] || null,
                                size: 14,
                                shapeStyle: 'rounded'
                              }),
                              jsx('span', { children: prof.displayName })
                            ]
                          })
                        },
                        prof.key
                      )
                    })
                  })
                ]
              }),
              // Folder path
              jsxs('div', {
                className: 'flex flex-col gap-1.5',
                children: [
                  jsx('label', {
                    className: 'text-xs font-medium text-(--ui-text-secondary)',
                    children: 'Workspace Folder'
                  }),
                  jsxs('div', {
                    className: 'flex items-center gap-1.5',
                    children: [
                      jsx(Input, {
                        value: folder,
                        onChange: e => {
                          const val = e.target.value
                          setFolder(val)
                          if (!isEdit && !name.trim() && val.trim()) {
                            setName(pathLeaf(val.trim()))
                          }
                        },
                        placeholder: '/path/to/workspace',
                        className: 'flex-1 font-mono text-xs'
                      }),
                      jsx(Button, {
                        type: 'button',
                        variant: 'secondary',
                        size: 'sm',
                        onClick: () => void handleBrowse(),
                        children: jsxs('span', {
                          className: 'flex items-center gap-1.5',
                          children: [
                            jsx(Codicon, { name: 'folder-opened', size: '0.8rem' }),
                            jsx('span', { children: 'Browse…' })
                          ]
                        })
                      })
                    ]
                  })
                ]
              }),
              // Project name
              jsxs('div', {
                className: 'flex flex-col gap-1.5',
                children: [
                  jsx('label', {
                    className: 'text-xs font-medium text-(--ui-text-secondary)',
                    children: 'Project Name'
                  }),
                  jsx(Input, {
                    value: name,
                    onChange: e => setName(e.target.value),
                    placeholder: 'My Project',
                    autoFocus: true,
                    maxLength: 100,
                    className: 'text-xs'
                  })
                ]
              }),
              // Icon selector
              jsxs('div', {
                className: 'flex flex-col gap-1.5',
                children: [
                  jsx('label', {
                    className: 'text-xs font-medium text-(--ui-text-secondary)',
                    children: 'Icon'
                  }),
                  jsx('div', {
                    className: 'flex flex-wrap gap-1',
                    children: PROJECT_ICONS.map(ic => {
                      const active = (icon || 'folder-library') === ic
                      return jsx(
                        Button,
                        {
                          type: 'button',
                          size: 'icon-xs',
                          variant: active ? 'secondary' : 'ghost',
                          className: cn(
                            'size-7 rounded-md',
                            active &&
                              'border border-(--ui-stroke-secondary) bg-(--ui-control-active-background) text-foreground'
                          ),
                          onClick: () => setIcon(ic),
                          children: jsx(Codicon, {
                            name: ic,
                            size: '0.875rem',
                            style: color ? { color } : undefined
                          })
                        },
                        ic
                      )
                    })
                  })
                ]
              }),
              // Color swatches
              typeof ColorSwatches === 'function' &&
                Array.isArray(PROFILE_SWATCHES) &&
                jsxs('div', {
                  className: 'flex flex-col gap-1.5',
                  children: [
                    jsx('label', {
                      className: 'text-xs font-medium text-(--ui-text-secondary)',
                      children: 'Color'
                    }),
                    jsx(ColorSwatches, {
                      swatches: PROFILE_SWATCHES,
                      value: color,
                      clearLabel: 'Default color',
                      onChange: nextColor => setColor(nextColor || null)
                    })
                  ]
                })
            ]
          }),
          jsxs(DialogFooter, {
            children: [
              jsx(Button, {
                type: 'button',
                variant: 'ghost',
                onClick: onClose,
                children: 'Cancel'
              }),
              jsx(Button, {
                type: 'submit',
                disabled: saving,
                children: saving ? 'Saving…' : isEdit ? 'Save Changes' : 'Create Project'
              })
            ]
          })
        ]
      })
    })
  })
}

function ProjectSearchDialog({
  profileGroup,
  onClose,
  onStartChatInProject,
  prefs,
  assetUrl
}) {
  const open = Boolean(profileGroup)
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const inputRef = useRef(null)

  useEffect(() => {
    if (!open) return
    setQuery('')
    setSelectedIndex(0)
    const timer = setTimeout(() => inputRef.current?.focus(), 0)
    return () => clearTimeout(timer)
  }, [open, profileGroup?.key])

  const filteredProjects = useMemo(
    () =>
      profileGroup
        ? filterProfileProjectsForPicker(
            profileGroup.projects,
            profileGroup.activeId,
            prefs,
            query
          )
        : [],
    [profileGroup, prefs, query]
  )

  const activeIndex =
    filteredProjects.length > 0
      ? Math.max(0, Math.min(selectedIndex, filteredProjects.length - 1))
      : -1

  const handleSelectProject = project => {
    if (!project || !profileGroup) return
    haptic('selection')
    onClose()
    void onStartChatInProject(profileGroup.key, project, false)
  }

  const handleKeyDown = event => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (filteredProjects.length > 0) {
        setSelectedIndex(i => (i + 1) % filteredProjects.length)
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (filteredProjects.length > 0) {
        setSelectedIndex(i => (i - 1 + filteredProjects.length) % filteredProjects.length)
      }
    } else if (event.key === 'Enter') {
      if (activeIndex >= 0 && filteredProjects[activeIndex]) {
        event.preventDefault()
        handleSelectProject(filteredProjects[activeIndex])
      }
    }
  }

  const displayName = profileGroup?.displayName || ''

  return jsx(Dialog, {
    open,
    onOpenChange: nextOpen => {
      if (!nextOpen) onClose()
    },
    children: jsx(DialogContent, {
      className: 'sm:max-w-md',
      children: jsxs('div', {
        className: 'flex flex-col gap-3',
        children: [
          jsxs(DialogHeader, {
            children: [
              jsxs(DialogTitle, {
                className: 'flex items-center gap-2',
                children: [
                  profileGroup &&
                    jsx(ProfileAvatarGraphic, {
                      profileName: profileGroup.key,
                      profileRow: profileGroup.profileRow,
                      assetUrl,
                      size: 18,
                      shapeStyle: prefs?.shapeStyle || 'rounded'
                    }),
                  jsx('span', { children: `Search projects in ${displayName}` })
                ]
              }),
              jsx(DialogDescription, {
                children: 'Pick a project to start a new session in it.'
              })
            ]
          }),
          jsx(SearchField, {
            variant: 'box',
            inputRef,
            'aria-label': `Search projects in ${displayName}`,
            placeholder: 'Filter by project name or path…',
            value: query,
            onChange: next => {
              setQuery(next)
              setSelectedIndex(0)
            },
            onKeyDown: handleKeyDown
          }),
          jsx('div', {
            role: 'listbox',
            'aria-label': `Projects in ${displayName}`,
            className: 'flex max-h-72 flex-col gap-0.5 overflow-y-auto pr-0.5',
            children:
              filteredProjects.length === 0
                ? jsx('div', {
                    className:
                      'rounded-md px-3 py-6 text-center text-xs text-(--ui-text-tertiary)',
                    children: query.trim()
                      ? `No projects matching "${query.trim()}"`
                      : 'No projects in this profile.'
                  })
                : filteredProjects.map((proj, idx) => {
                    const isActive = idx === activeIndex
                    const rootPath = projectRootCwd(proj)
                    const fmtPath = rootPath ? displayPath(rootPath) : ''
                    return jsxs(
                      'button',
                      {
                        type: 'button',
                        role: 'option',
                        'aria-selected': isActive,
                        className: cn(
                          'flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors',
                          isActive
                            ? 'bg-(--ui-control-active-background) text-foreground'
                            : 'text-(--ui-text-secondary) hover:bg-(--ui-control-hover-background) hover:text-foreground'
                        ),
                        onMouseEnter: () => setSelectedIndex(idx),
                        onClick: () => handleSelectProject(proj),
                        children: [
                          jsxs('div', {
                            className: 'flex min-w-0 flex-1 items-center gap-2',
                            children: [
                              jsx(ProjectGlyph, { project: proj, size: '0.875rem' }),
                              jsxs('div', {
                                className: 'flex min-w-0 flex-1 flex-col',
                                children: [
                                  jsxs('div', {
                                    className: 'flex min-w-0 items-center gap-1',
                                    children: [
                                      jsx('span', {
                                        className: 'truncate font-medium',
                                        children: proj.label
                                      }),
                                      proj.isAuto &&
                                        jsx('span', {
                                          className:
                                            'shrink-0 rounded bg-(--ui-control-active-background) px-1 py-px text-[0.5625rem] text-(--ui-text-tertiary)',
                                          children: 'repo'
                                        })
                                    ]
                                  }),
                                  fmtPath &&
                                    jsx('span', {
                                      className:
                                        'truncate font-mono text-[0.625rem] text-(--ui-text-quaternary)',
                                      children: fmtPath
                                    })
                                ]
                              })
                            ]
                          }),
                          jsxs('div', {
                            className: 'flex shrink-0 items-center gap-1.5 text-(--ui-text-tertiary)',
                            children: [
                              proj.sessionCount > 0 &&
                                jsx('span', {
                                  className: 'text-[0.625rem] tabular-nums text-(--ui-text-quaternary)',
                                  children: String(proj.sessionCount)
                                }),
                              jsx(Codicon, { name: 'comment', size: '0.75rem' })
                            ]
                          })
                        ]
                      },
                      proj.id
                    )
                  })
          })
        ]
      })
    })
  })
}

// ── Session Row inside a Project ─────────────────────────────────────────────

function ProjectDraftRow({ draft, draftKey, profileTintColor, onOpen }) {
  const isActive = useValue($activeDraftId) === draftKey
  const preview = draftPreview(draft.text)

  return jsxs('div', {
    style:
      isActive && profileTintColor
        ? {
            backgroundColor: profileColorSoft(profileTintColor, 20),
            boxShadow: `inset 0 0 0 1px ${profileColorSoft(profileTintColor, 36)}`
          }
        : undefined,
    className: cn(
      'group relative flex min-h-6 w-full items-center justify-between gap-1.5 rounded-md pr-1.5 pl-1 text-xs transition-colors duration-100',
      isActive
        ? cn(!profileTintColor && 'bg-(--ui-control-active-background)', 'font-medium text-foreground')
        : 'text-(--ui-text-secondary) hover:bg-(--ui-control-hover-background) hover:text-foreground'
    ),
    children: [
      jsxs(RowButton, {
        className: 'flex min-w-0 flex-1 items-center gap-1.5 bg-transparent py-1 text-left',
        onClick: () => onOpen(),
        children: [
          jsx(SidebarRowLead, {
            className: 'size-4 shrink-0',
            children: jsx(Codicon, { name: 'edit', size: '0.75rem' })
          }),
          jsx('span', {
            className: 'min-w-0 flex-1 truncate text-[0.78125rem] leading-tight italic',
            title: draft.text,
            children: preview
          }),
          jsx('span', {
            className: 'shrink-0 text-[0.625rem] text-(--ui-text-quaternary)',
            children: 'Draft'
          })
        ]
      }),
      jsx(Tip, {
        label: 'Discard draft',
        side: 'top',
        children: jsx(Button, {
          'aria-label': 'Discard draft',
          size: 'icon-xs',
          variant: 'ghost',
          className:
            'size-5 shrink-0 rounded-[4px] text-(--ui-text-tertiary) opacity-0 transition-opacity group-hover:opacity-100 hover:bg-(--ui-control-active-background) hover:text-foreground',
          onClick: event => {
            event.stopPropagation()
            discardComposerDraft(draftKey)
            if (isActive) void host.composer?.setDraft('new', '')
          },
          onPointerDown: e => e.stopPropagation(),
          children: jsx(Codicon, { name: 'close', size: '0.75rem' })
        })
      })
    ]
  })
}

// The SDK owns live state (including unread clearing on focus). Observe only
// the dot inside our own row; its class names encode the host's resolved state.
function useSessionDotState(sessionId, visible = true) {
  const dotWrapRef = useRef(null)
  const [dotState, setDotState] = useState('idle')

  useEffect(() => {
    const el = dotWrapRef.current
    if (!el || typeof MutationObserver === 'undefined') return undefined

    const sync = () => {
      const statusSpan = el.querySelector('[role="status"]')
      if (!statusSpan) {
        setDotState('idle')
        return
      }
      const cls = String(statusSpan.className || '')
      if (cls.includes('bg-amber-500')) {
        setDotState('needs-input')
      } else if (cls.includes('border-(--ui-accent)')) {
        setDotState('stalled')
      } else if (cls.includes('bg-(--ui-accent)')) {
        setDotState('working')
      } else if (cls.includes('border-(--ui-text-tertiary)')) {
        setDotState('background')
      } else if (cls.includes('bg-(--ui-success)')) {
        setDotState('unread')
      } else {
        setDotState('idle')
      }
    }

    sync()
    const obs = new MutationObserver(sync)
    obs.observe(el, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'role']
    })
    return () => obs.disconnect()
  }, [sessionId, visible])

  return { dotWrapRef, dotState }
}

function ProjectSessionRow({
  session,
  profileKey,
  projectColor,
  profileTintColor,
  isSelected,
  siblingProjects,
  project,
  onStartChatInProject,
  onRefresh
}) {
  // After archiving/deleting the open chat, land the replacement draft in the
  // same project. A bare host.newChat() falls back to the profile's default
  // directory, which files the next chat under an unrelated auto-project.
  const startReplacementChat = () => {
    if (project && typeof onStartChatInProject === 'function') {
      void onStartChatInProject(profileKey, project, false)
    } else {
      host.newChat?.(profileKey)
    }
  }

  const title =
    String(session.title || '').trim() ||
    String(session.preview || '')
      .replace(/\s+/g, ' ')
      .trim() ||
    'Untitled chat'
  const age = formatCompactAge(session.last_active || session.started_at)

  const handleOpen = event => {
    haptic('selection')
    if (event?.shiftKey && !event?.altKey && !event?.metaKey && !event?.ctrlKey) {
      const pinId = session._lineage_root_id || session.id
      host.sessions?.pin?.(pinId, true)
      host.notify({ durationMs: 1_800, kind: 'info', message: 'Pinned chat' })
      return
    }
    const inTab = Boolean(event?.metaKey || event?.ctrlKey || event?.button === 1)
    void host.openSession(session.id, {
      profile: profileKey,
      intent: inTab ? 'tab' : 'in-place'
    })
  }

  const handleMoveSessionToProject = async targetProject => {
    const isHome = Boolean(targetProject?.isNoProject || targetProject?.id === NO_PROJECT_ID)
    const targetCwd = isHome ? '~' : projectRootCwd(targetProject)
    if (!targetCwd) return

    haptic('selection')
    try {
      await host.request('session.workspace.move', {
        session_key: session._lineage_root_id || session.id,
        cwd: targetCwd,
        profile: profileKey
      })
      notifySidebarSessionsChanged()
      onRefresh?.()
      host.notify({
        durationMs: 2_000,
        kind: 'info',
        message: `Moved chat to ${isHome ? 'Home' : targetProject.label}`
      })
    } catch (err) {
      host.notifyError?.(err, 'Failed to move chat to project')
    }
  }

  const [archivedOptimistic, setArchivedOptimistic] = useState(false)
  const doneKey = session._lineage_root_id || session.id
  const isDone = useSessionDone(doneKey)

  const handleToggleDone = event => {
    event?.preventDefault?.()
    haptic('selection')
    setSessionDone(doneKey, !isDone)
  }

  const handleArchiveSession = async event => {
    event?.preventDefault?.()
    event?.stopPropagation?.()
    haptic('selection')
    const targetId = session.id
    const owner = profileKey && profileKey !== 'default' ? profileKey : null
    setArchivedOptimistic(true)
    if (isSelected) {
      startReplacementChat()
    }
    try {
      const api = window.hermesDesktop?.api
      if (api) {
        await mutateSessionHttp(api, targetId, owner, 'PATCH', { archived: true, pinned: false })
      } else {
        await host.request('session.archive', {
          session_id: targetId,
          archived: true,
          ...(owner ? { profile: owner } : {})
        })
      }
      notifySidebarSessionsChanged()
      onRefresh?.()
      host.notify({
        action: {
          label: 'Undo',
          onClick: () => void handleUndoArchive(targetId, owner)
        },
        durationMs: 6_000,
        kind: 'success',
        message: 'Chat archived'
      })
    } catch (err) {
      setArchivedOptimistic(false)
      host.notifyError?.(err, 'Failed to archive chat')
    }
  }

  // Not tied to row state: the row may have unmounted by the time Undo is clicked.
  const handleUndoArchive = async (targetId, owner) => {
    try {
      const api = window.hermesDesktop?.api
      if (api) {
        await mutateSessionHttp(api, targetId, owner, 'PATCH', { archived: false })
      } else {
        await host.request('session.archive', {
          session_id: targetId,
          archived: false,
          ...(owner ? { profile: owner } : {})
        })
      }
      setArchivedOptimistic(false)
      notifySidebarSessionsChanged()
      onRefresh?.()
      host.notify({ durationMs: 1_800, kind: 'info', message: 'Chat restored' })
    } catch (err) {
      host.notifyError?.(err, 'Failed to undo archive')
    }
  }

  const [deleteOpen, setDeleteOpen] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)
  const [renameValue, setRenameValue] = useState(title)
  const [renaming, setRenaming] = useState(false)
  const renameInputRef = useRef(null)
  const suppressCloseFocusRef = useRef(false)

  useEffect(() => {
    if (!renameOpen) return undefined
    setRenameValue(title)
    const timer = window.setTimeout(() => renameInputRef.current?.select(), 0)
    return () => window.clearTimeout(timer)
  }, [renameOpen, title])

  const handleDeleteSession = async () => {
    const targetId = session.id
    const owner = profileKey && profileKey !== 'default' ? profileKey : null
    const api = window.hermesDesktop?.api
    if (!api) throw new Error('Desktop API unavailable')
    // Scope to the owning profile in the URL as well (see host deleteSession).
    await mutateSessionHttp(api, targetId, owner, 'DELETE', {})
    setArchivedOptimistic(true)
    if (isSelected) {
      startReplacementChat()
    }
    notifySidebarSessionsChanged()
    onRefresh?.()
    host.notify({ durationMs: 2_000, kind: 'success', message: 'Chat deleted' })
  }

  const handleRenameSession = async () => {
    const nextTitle = renameValue.trim()
    if (renaming) return
    if (nextTitle === title.trim()) {
      setRenameOpen(false)
      return
    }

    setRenaming(true)
    try {
      const owner = profileKey && profileKey !== 'default' ? profileKey : null
      const api = window.hermesDesktop?.api
      if (!api) throw new Error('Desktop API unavailable')
      await mutateSessionHttp(api, session.id, owner, 'PATCH', { title: nextTitle })
      notifySidebarSessionsChanged()
      onRefresh?.()
      host.notify({ durationMs: 2_000, kind: 'success', message: 'Chat renamed' })
      setRenameOpen(false)
    } catch (err) {
      host.notifyError?.(err, 'Failed to rename chat')
    } finally {
      setRenaming(false)
    }
  }

  const sessionWithColor = useMemo(
    () => (projectColor && !session.color ? { ...session, color: projectColor } : session),
    [session, projectColor]
  )

  const { dotWrapRef, dotState } = useSessionDotState(session.id)
  const isBusy = useValue(host.state.busy)

  // The arc is an action cue, not a running indicator. Keep live-turn styling
  // independent so done markers still cannot mask work or pending input.
  const showsArc = dotState === 'unread' || dotState === 'needs-input'
  const liveTurn =
    dotState === 'working' ||
    dotState === 'stalled' ||
    dotState === 'background' ||
    dotState === 'needs-input' ||
    Boolean(session.running) ||
    Boolean(isSelected && isBusy)

  const selectedStyle =
    isSelected && profileTintColor
      ? {
          backgroundColor: profileColorSoft(profileTintColor, 20),
          boxShadow: `inset 0 0 0 1px ${profileColorSoft(profileTintColor, 36)}`
        }
      : undefined

  const rowElement = jsxs('div', {
    'data-working': liveTurn ? 'true' : undefined,
    style: selectedStyle,
    className: cn(
      'group relative flex min-h-6 w-full items-center justify-between gap-1.5 rounded-md pr-1.5 pl-1 text-xs transition-colors duration-100',
      isSelected
        ? cn(
            !profileTintColor && 'bg-(--ui-control-active-background)',
            'font-medium',
            isDone && !liveTurn ? 'text-(--ui-text-tertiary)' : 'text-foreground'
          )
        : isDone && !liveTurn
          ? 'text-(--ui-text-quaternary) hover:bg-(--ui-control-hover-background) hover:text-(--ui-text-secondary)'
          : liveTurn
          ? 'text-foreground hover:bg-(--ui-control-hover-background)'
          : 'text-(--ui-text-secondary) hover:bg-(--ui-control-hover-background) hover:text-foreground'
    ),
    children: [
      showsArc &&
        jsx('span', {
          'aria-hidden': 'true',
          className: 'arc-border arc-row',
          style: { '--arc-c1': dotState === 'needs-input' ? '#ef4444' : 'var(--ui-success)' }
        }),
      jsxs(RowButton, {
        className: 'flex min-w-0 flex-1 items-center gap-1.5 bg-transparent py-1 text-left',
        onClick: handleOpen,
        onAuxClick: e => {
          if (e.button === 1) {
            e.preventDefault()
            handleOpen(e)
          }
        },
        children: [
          jsx(SidebarRowLead, {
            className: 'size-4 shrink-0',
            children: jsx('span', {
              ref: dotWrapRef,
              className: 'inline-flex items-center justify-center',
              'data-session-done': isDone && !liveTurn ? '' : undefined,
              children:
                typeof SessionStatusDot === 'function'
                  ? jsx(SessionStatusDot, {
                      storedSessionId: session.id,
                      session: sessionWithColor
                    })
                  : jsx('span', {
                      className: 'size-1.5 rounded-full bg-(--ui-text-quaternary)',
                      style: projectColor ? { backgroundColor: projectColor } : undefined
                    })
            })
          }),
          jsx('span', {
            className: cn(
              'min-w-0 flex-1 truncate text-[0.78125rem] leading-tight',
              isDone && 'opacity-60'
            ),
            title,
            children: title
          }),
          isDone &&
            jsx(Codicon, {
              'aria-label': 'Done',
              className: 'shrink-0 text-emerald-500/80',
              name: 'check',
              size: '0.8rem'
            })
        ]
      }),
      jsxs('div', {
        className: 'flex shrink-0 items-center gap-0.5',
        'data-row-actions': '',
        children: [
          age &&
            jsx('span', {
              className:
                'min-w-4 pr-0.5 text-right text-[0.625rem] tabular-nums text-(--ui-text-quaternary)',
              children: age
            }),
          jsx(Tip, {
            label: isDone ? 'Mark as not done' : 'Mark as done',
            side: 'top',
            children: jsx(Button, {
              'aria-label': isDone ? 'Mark as not done' : 'Mark as done',
              size: 'icon-xs',
              variant: 'ghost',
              className:
                'size-5 shrink-0 rounded-[4px] text-(--ui-text-tertiary) hover:bg-(--ui-control-active-background) hover:text-foreground',
              onClick: handleToggleDone,
              onPointerDown: e => e.stopPropagation(),
              children: jsx(Codicon, { name: isDone ? 'discard' : 'check', size: '0.75rem' })
            })
          }),
          jsx(Tip, {
            label: 'Archive chat',
            side: 'top',
            children: jsx(Button, {
              'aria-label': 'Archive chat',
              size: 'icon-xs',
              variant: 'ghost',
              className:
                'size-5 shrink-0 rounded-[4px] text-(--ui-text-tertiary) hover:bg-(--ui-control-active-background) hover:text-foreground',
              onClick: handleArchiveSession,
              onPointerDown: e => e.stopPropagation(),
              children: jsx(Codicon, { name: 'archive', size: '0.75rem' })
            })
          })
        ]
      })
    ]
  })

  if (archivedOptimistic) {
    return null
  }

  return jsx(ContextMenu, {
    children: [
      jsx(
        ContextMenuTrigger,
        {
          asChild: true,
          children: rowElement
        },
        'trigger'
      ),
      jsxs(
        ContextMenuContent,
        {
          className: 'min-w-48',
          onCloseAutoFocus: event => {
            if (suppressCloseFocusRef.current) {
              suppressCloseFocusRef.current = false
              event.preventDefault()
            }
          },
          children: [
            jsx(ContextMenuItem, {
              onSelect: () => handleOpen({}),
              children: jsxs('span', {
                className: 'flex items-center gap-2',
                children: [
                  jsx(Codicon, { name: 'comment', size: '0.8rem' }),
                  jsx('span', { children: 'Open chat' })
                ]
              })
            }),
            jsx(ContextMenuItem, {
              onSelect: () => handleOpen({ metaKey: true }),
              children: jsxs('span', {
                className: 'flex items-center gap-2',
                children: [
                  jsx(Codicon, { name: 'split-horizontal', size: '0.8rem' }),
                  jsx('span', { children: 'Open in new tab' })
                ]
              })
            }),
            !isCanonicalBotChatRow(session) &&
              jsx(ContextMenuItem, {
                onSelect: () => {
                  haptic('selection')
                  suppressCloseFocusRef.current = true
                  setRenameOpen(true)
                },
                children: jsxs('span', {
                  className: 'flex items-center gap-2',
                  children: [
                    jsx(Codicon, { name: 'edit', size: '0.8rem' }),
                    jsx('span', { children: 'Rename session…' })
                  ]
                })
              }),
            jsx(ContextMenuItem, {
              onSelect: () => {
                const pinId = session._lineage_root_id || session.id
                host.sessions?.pin?.(pinId, true)
                host.notify({ durationMs: 1_800, kind: 'info', message: 'Pinned chat' })
              },
              children: jsxs('span', {
                className: 'flex items-center gap-2',
                children: [
                  jsx(Codicon, { name: 'pinned', size: '0.8rem' }),
                  jsx('span', { children: 'Pin chat' })
                ]
              })
            }),
            jsx(ContextMenuItem, {
              onSelect: () => handleToggleDone(),
              children: jsxs('span', {
                className: 'flex items-center gap-2',
                children: [
                  jsx(Codicon, { name: isDone ? 'discard' : 'check', size: '0.8rem' }),
                  jsx('span', { children: isDone ? 'Mark as not done' : 'Mark as done' })
                ]
              })
            }),
            Array.isArray(siblingProjects) &&
              siblingProjects.length > 1 &&
              jsxs(ContextMenuSub, {
                children: [
                  jsx(ContextMenuSubTrigger, {
                    children: jsxs('span', {
                      className: 'flex items-center gap-2',
                      children: [
                        jsx(Codicon, { name: 'folder-library', size: '0.8rem' }),
                        jsx('span', { children: 'Move to project' })
                      ]
                    })
                  }),
                  jsx(ContextMenuSubContent, {
                    className: 'min-w-44 max-h-72 overflow-y-auto',
                    children: siblingProjects.map(proj =>
                      jsx(
                        ContextMenuItem,
                        {
                          onSelect: () => void handleMoveSessionToProject(proj),
                          children: jsxs('span', {
                            className: 'flex items-center gap-2 truncate',
                            children: [
                              jsx(ProjectGlyph, { project: proj, size: '0.75rem' }),
                              jsx('span', { className: 'truncate', children: proj.label })
                            ]
                          })
                        },
                        proj.id
                      )
                    )
                  })
                ]
              }),
            jsx(ContextMenuSeparator, {}),
            jsx(ContextMenuItem, {
              onSelect: () => void handleArchiveSession(),
              children: jsxs('span', {
                className: 'flex items-center gap-2 text-(--ui-text-secondary)',
                children: [
                  jsx(Codicon, { name: 'archive', size: '0.8rem' }),
                  jsx('span', { children: 'Archive chat' })
                ]
              })
            }),
            jsx(ContextMenuItem, {
              onSelect: () => setDeleteOpen(true),
              children: jsxs('span', {
                className: 'flex items-center gap-2 text-red-500',
                children: [
                  jsx(Codicon, { name: 'trash', size: '0.8rem' }),
                  jsx('span', { children: 'Delete session…' })
                ]
              })
            })
          ]
        },
        'content'
      ),
      typeof ConfirmDialog === 'function' &&
        jsx(
          ConfirmDialog,
          {
            open: deleteOpen,
            onClose: () => setDeleteOpen(false),
            title: `Delete "${title}"?`,
            description: 'This permanently deletes the session and its messages. This cannot be undone.',
            confirmLabel: 'Delete',
            destructive: true,
            dismissOnConfirm: true,
            onConfirm: () => handleDeleteSession()
          },
          'delete-dialog'
        ),
      !isCanonicalBotChatRow(session) &&
        jsx(
          Dialog,
          {
            open: renameOpen,
            onOpenChange: setRenameOpen,
            children: jsx(DialogContent, {
              className: 'sm:max-w-md',
              children: jsxs('form', {
                onSubmit: event => {
                  event.preventDefault()
                  void handleRenameSession()
                },
                className: 'flex flex-col gap-4',
                children: [
                  jsxs(DialogHeader, {
                    children: [
                      jsx(DialogTitle, { children: 'Rename session' }),
                      jsx(DialogDescription, {
                        children: 'Leave empty to clear the custom title.'
                      })
                    ]
                  }),
                  jsx(Input, {
                    autoFocus: true,
                    disabled: renaming,
                    onChange: event => setRenameValue(event.target.value),
                    placeholder: 'Untitled chat',
                    ref: renameInputRef,
                    value: renameValue
                  }),
                  jsxs(DialogFooter, {
                    children: [
                      jsx(Button, {
                        type: 'button',
                        variant: 'ghost',
                        disabled: renaming,
                        onClick: () => setRenameOpen(false),
                        children: 'Cancel'
                      }),
                      jsx(Button, {
                        type: 'submit',
                        disabled: renaming,
                        children: renaming ? 'Saving…' : 'Save'
                      })
                    ]
                  })
                ]
              })
            })
          },
          'rename-dialog'
        )
    ]
  })
}

// ── Scheduled (Cron) Helpers & Rows ──────────────────────────────────────────

function isJobRunning(job) {
  if (!job) return false
  if (job.state === 'running') return true
  if (job.live_execution && job.live_execution.status === 'running') return true
  if (job.latest_execution && job.latest_execution.status === 'running') return true
  return false
}

function jobTitle(job) {
  if (!job) return 'Scheduled Task'
  const name = String(job.name || '').trim()
  if (name) return name
  const prompt = String(job.prompt || '').trim()
  if (prompt) return prompt.length > 40 ? `${prompt.slice(0, 40)}…` : prompt
  return String(job.id || 'Scheduled Task')
}

function formatCronNextRun(job, nowMs = Date.now()) {
  if (!job || job.enabled === false || job.state === 'disabled') return 'disabled'
  if (job.state === 'paused') return 'paused'
  if (!job.next_run_at) return '—'
  const at = Date.parse(job.next_run_at)
  if (Number.isNaN(at)) return '—'
  const diffMs = at - nowMs
  if (diffMs < -15 * 60 * 1000) return 'overdue'
  if (diffMs <= 0) return 'due'
  const min = Math.round(diffMs / 60000)
  if (min < 60) return `in ${min}m`
  const hr = Math.round(min / 60)
  if (hr < 24) return `in ${hr}h`
  const days = Math.round(hr / 24)
  return `in ${days}d`
}

function formatRunTime(seconds) {
  if (!seconds || typeof seconds !== 'number') return '—'
  const date = new Date(seconds * 1000)
  if (Number.isNaN(date.valueOf())) return '—'
  const now = new Date()
  const isToday =
    date.getDate() === now.getDate() &&
    date.getMonth() === now.getMonth() &&
    date.getFullYear() === now.getFullYear()
  const timeStr = date.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    hour12: false
  })
  if (isToday) return `Today ${timeStr}`
  const monthStr = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  return `${monthStr} ${timeStr}`
}

function CronJobRunRow({ run, profileKey, profileTintColor, focusedStoredId, onRefresh }) {
  const isSelected = Boolean(focusedStoredId && run.id === focusedStoredId)
  const isRunning = Boolean(run.is_active || run.scheduler_owned)
  const [archivedOptimistic, setArchivedOptimistic] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const { dotWrapRef, dotState } = useSessionDotState(run.id)
  const showsArc = dotState === 'unread' || dotState === 'needs-input'

  if (archivedOptimistic) return null

  const timeLabel = formatRunTime(run.last_active || run.started_at)
  const age = formatCompactAge(run.last_active || run.started_at)
  const runTitle = String(run.title || '').trim()

  const handleOpen = event => {
    haptic('selection')
    const inTab = Boolean(event?.metaKey || event?.ctrlKey || event?.button === 1)
    void host.openSession(run.id, {
      profile: profileKey,
      intent: inTab ? 'tab' : 'in-place'
    })
  }

  const handleDeleteRun = async () => {
    const api = window.hermesDesktop?.api
    if (!api) return
    setArchivedOptimistic(true)
    try {
      await mutateSessionHttp(api, run.id, profileKey, 'DELETE', {})
      host.notify?.({ durationMs: 2000, kind: 'info', message: 'Deleted run session' })
      notifySidebarSessionsChanged()
      onRefresh?.()
    } catch (err) {
      setArchivedOptimistic(false)
      host.notifyError?.(err, 'Failed to delete run session')
    }
  }

  const selectedStyle =
    isSelected && profileTintColor
      ? {
          backgroundColor: profileColorSoft(profileTintColor, 20),
          boxShadow: `inset 0 0 0 1px ${profileColorSoft(profileTintColor, 36)}`
        }
      : undefined

  return jsxs('div', {
    style: selectedStyle,
    className: cn(
      'group relative flex min-h-6 w-full items-center justify-between gap-1.5 rounded-md pr-1.5 pl-1 text-xs transition-colors duration-100',
      isSelected
        ? cn(!profileTintColor && 'bg-(--ui-control-active-background)', 'font-medium text-foreground')
        : 'text-(--ui-text-secondary) hover:bg-(--ui-control-hover-background) hover:text-foreground'
    ),
    children: [
      showsArc &&
        jsx('span', {
          'aria-hidden': 'true',
          className: 'arc-border arc-row',
          style: { '--arc-c1': dotState === 'needs-input' ? '#ef4444' : 'var(--ui-success)' }
        }),
      jsxs(RowButton, {
        className: 'flex min-w-0 flex-1 items-center gap-1.5 bg-transparent py-0.5 text-left',
        onClick: handleOpen,
        onAuxClick: e => {
          if (e.button === 1) {
            e.preventDefault()
            handleOpen(e)
          }
        },
        children: [
          jsx('span', {
            ref: dotWrapRef,
            className: 'inline-flex size-2 shrink-0 items-center justify-center',
            children:
              typeof SessionStatusDot === 'function'
                ? jsx(SessionStatusDot, { storedSessionId: run.id })
                : jsx('span', {
                    'aria-hidden': 'true',
                    className: cn(
                      'size-1.5 shrink-0 rounded-full',
                      isRunning ? 'bg-(--ui-accent) animate-pulse' : 'bg-(--ui-text-quaternary)'
                    )
                  })
          }),
          jsx('span', {
            className: 'truncate text-[0.75rem] tabular-nums leading-tight font-mono',
            children: timeLabel
          }),
          runTitle &&
            jsx('span', {
              className: 'truncate text-[0.6875rem] text-(--ui-text-tertiary)',
              children: `· ${runTitle}`
            })
        ]
      }),
      jsxs('div', {
        className: 'flex shrink-0 items-center gap-0.5',
        children: [
          age &&
            jsx('span', {
              className: 'text-[0.625rem] tabular-nums text-(--ui-text-quaternary) group-hover:hidden',
              children: age
            }),
          jsx(ContextMenu, {
            children: [
              jsx(
                ContextMenuTrigger,
                {
                  asChild: true,
                  children: jsx(Button, {
                    'aria-label': 'Run actions',
                    size: 'icon-xs',
                    variant: 'ghost',
                    className:
                      'size-5 shrink-0 rounded-[4px] text-(--ui-text-tertiary) hover:bg-(--ui-control-active-background) hover:text-foreground hidden group-hover:inline-flex',
                    onClick: e => e.stopPropagation(),
                    children: jsx(Codicon, { name: 'ellipsis', size: '0.75rem' })
                  })
                },
                'trigger'
              ),
              jsxs(
                ContextMenuContent,
                {
                  align: 'end',
                  className: 'min-w-40',
                  children: [
                    jsx(ContextMenuItem, {
                      onSelect: () => handleOpen({}),
                      children: jsxs('span', {
                        className: 'flex items-center gap-2',
                        children: [
                          jsx(Codicon, { name: 'comment', size: '0.8rem' }),
                          jsx('span', { children: 'Open run chat' })
                        ]
                      })
                    }),
                    jsx(ContextMenuItem, {
                      onSelect: () => handleOpen({ metaKey: true }),
                      children: jsxs('span', {
                        className: 'flex items-center gap-2',
                        children: [
                          jsx(Codicon, { name: 'split-horizontal', size: '0.8rem' }),
                          jsx('span', { children: 'Open in new tab' })
                        ]
                      })
                    }),
                    jsx(ContextMenuSeparator, {}),
                    jsx(ContextMenuItem, {
                      onSelect: () => setConfirmDelete(true),
                      className: 'text-red-500 hover:text-red-600',
                      children: jsxs('span', {
                        className: 'flex items-center gap-2',
                        children: [
                          jsx(Codicon, { name: 'trash', size: '0.8rem' }),
                          jsx('span', { children: 'Delete run session…' })
                        ]
                      })
                    })
                  ]
                },
                'content'
              )
            ]
          })
        ]
      }),
      confirmDelete &&
        typeof ConfirmDialog === 'function' &&
        jsx(
          ConfirmDialog,
          {
            open: true,
            onOpenChange: setConfirmDelete,
            title: `Delete run session?`,
            description: 'This permanently deletes this scheduled run session.',
            confirmLabel: 'Delete',
            destructive: true,
            dismissOnConfirm: true,
            onConfirm: () => handleDeleteRun()
          },
          'delete-run-dialog'
        )
    ]
  })
}

function CronJobRunsPeek({
  jobId,
  profileKey,
  profileTintColor,
  focusedStoredId,
  triggerTick,
  onRefresh
}) {
  const [runs, setRuns] = useState(null)
  const [loading, setLoading] = useState(true)

  const fetchRuns = async () => {
    try {
      const api = window.hermesDesktop?.api
      if (!api) {
        setRuns([])
        setLoading(false)
        return
      }
      const res = await api({
        profile: profileKey,
        path: `/api/cron/jobs/${encodeURIComponent(jobId)}/runs?limit=5&profile=${encodeURIComponent(profileKey)}`
      })
      const runsList = Array.isArray(res) ? res : Array.isArray(res?.runs) ? res.runs : []
      setRuns(runsList)
    } catch {
      setRuns([])
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void fetchRuns()

    let ch = null
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        ch = new BroadcastChannel('hermes:sessions')
        ch.addEventListener('message', () => void fetchRuns())
      }
    } catch {
      // Ignore
    }

    // Poll every 3 seconds while peek is open so newly triggered or running tasks update live
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchRuns()
      }
    }, 3000)

    return () => {
      window.clearInterval(interval)
      try {
        ch?.close?.()
      } catch {
        // Ignore
      }
    }
  }, [jobId, profileKey, triggerTick])

  if (loading && runs === null) {
    return jsx('div', {
      className: 'flex items-center gap-1.5 py-1 pl-4 text-[0.6875rem] text-(--ui-text-tertiary)',
      children: [
        jsx(GlyphSpinner, { className: 'text-[0.75rem]' }),
        jsx('span', { children: 'Loading runs…' })
      ]
    })
  }

  if (!runs || runs.length === 0) {
    return jsx('div', {
      className: 'py-1 pl-4 text-[0.6875rem] text-(--ui-text-tertiary)',
      children: 'No runs recorded yet'
    })
  }

  return jsxs('div', {
    className: 'mb-0.5 ml-3 flex flex-col gap-0.5 border-l border-(--ui-stroke-tertiary) pl-1 pt-0.5',
    style: profileTintColor ? { borderColor: profileColorSoft(profileTintColor, 20) } : undefined,
    children: runs.map(run =>
      jsx(
        CronJobRunRow,
        {
          run,
          profileKey,
          profileTintColor,
          focusedStoredId,
          onRefresh: () => {
            void fetchRuns()
            onRefresh?.()
          }
        },
        run.id
      )
    )
  })
}

function ProfileCronJobRow({
  job,
  profileKey,
  profileTintColor,
  profileGuideColor,
  focusedStoredId,
  searchQuery,
  onRefresh,
  nowMs
}) {
  const running = isJobRunning(job)
  const [isPeekOpen, setIsPeekOpen] = useState(Boolean(searchQuery) || running)
  const [busy, setBusy] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [triggerTick, setTriggerTick] = useState(0)

  const title = jobTitle(job)
  const isPaused = job.state === 'paused'
  const isError = Boolean(job.last_error)
  const nextInfo = formatCronNextRun(job, nowMs)

  const handleTrigger = async e => {
    e?.stopPropagation?.()
    if (busy) return
    setBusy(true)
    haptic('tap')
    try {
      const api = window.hermesDesktop?.api
      if (api) {
        await api({
          profile: profileKey,
          path: `/api/cron/jobs/${encodeURIComponent(job.id)}/trigger?profile=${encodeURIComponent(profileKey)}`,
          method: 'POST'
        })
        host.notify?.({ durationMs: 2500, kind: 'info', message: `Triggered "${title}"` })
        setIsPeekOpen(true)
        setTriggerTick(prev => prev + 1)
        setTimeout(() => setTriggerTick(prev => prev + 1), 600)
        setTimeout(() => setTriggerTick(prev => prev + 1), 1600)
        setTimeout(() => setTriggerTick(prev => prev + 1), 3200)
        onRefresh?.()
      }
    } catch (err) {
      host.notifyError?.(err, `Failed to trigger "${title}"`)
    } finally {
      setBusy(false)
    }
  }

  const handleTogglePause = async () => {
    haptic('selection')
    const endpoint = isPaused ? 'resume' : 'pause'
    try {
      const api = window.hermesDesktop?.api
      if (api) {
        await api({
          profile: profileKey,
          path: `/api/cron/jobs/${encodeURIComponent(job.id)}/${endpoint}?profile=${encodeURIComponent(profileKey)}`,
          method: 'POST'
        })
        host.notify?.({ durationMs: 2000, kind: 'info', message: `${isPaused ? 'Resumed' : 'Paused'} "${title}"` })
        onRefresh?.()
      }
    } catch (err) {
      host.notifyError?.(err, `Failed to ${endpoint} "${title}"`)
    }
  }

  const handleDeleteJob = async () => {
    try {
      const api = window.hermesDesktop?.api
      if (api) {
        await api({
          profile: profileKey,
          path: `/api/cron/jobs/${encodeURIComponent(job.id)}?profile=${encodeURIComponent(profileKey)}`,
          method: 'DELETE'
        })
        host.notify?.({ durationMs: 2000, kind: 'info', message: `Deleted "${title}"` })
        onRefresh?.()
      }
    } catch (err) {
      host.notifyError?.(err, `Failed to delete "${title}"`)
    }
  }

  const jobRow = jsxs('div', {
    className: cn(
      'group relative flex min-h-6 w-full items-center justify-between gap-1 rounded-md pr-1.5 pl-1 text-xs transition-colors duration-100',
      'text-(--ui-text-secondary) hover:bg-(--ui-control-hover-background) hover:text-foreground'
    ),
    children: [
      jsxs(RowButton, {
        'aria-expanded': isPeekOpen,
        className: 'flex min-w-0 flex-1 items-center gap-1.5 bg-transparent py-0.5 text-left',
        onClick: () => {
          haptic('tap')
          setIsPeekOpen(prev => !prev)
        },
        children: [
          jsx('span', {
            'aria-hidden': 'true',
            className: cn(
              'size-1.5 shrink-0 rounded-full',
              running
                ? 'bg-(--ui-accent) animate-pulse'
                : isError
                  ? 'bg-destructive'
                  : isPaused || job.enabled === false
                    ? 'bg-(--ui-text-quaternary)'
                    : 'bg-primary'
            )
          }),
          jsx('span', {
            className: 'truncate text-[0.8125rem] font-medium leading-tight text-foreground',
            children: title
          }),
          jsx(DisclosureCaret, {
            className: cn(
              'shrink-0 text-(--ui-text-tertiary) transition',
              isPeekOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
            ),
            open: isPeekOpen
          })
        ]
      }),
      jsxs('div', {
        className: 'flex shrink-0 items-center gap-0.5',
        children: [
          jsx('span', {
            className: 'text-[0.625rem] tabular-nums text-(--ui-text-quaternary) group-hover:hidden',
            children: nextInfo
          }),
          jsx(Tip, {
            label: `Trigger "${title}" now`,
            side: 'top',
            children: jsx(Button, {
              'aria-label': `Trigger ${title} now`,
              size: 'icon-xs',
              variant: 'ghost',
              className:
                'size-5 shrink-0 rounded-[4px] text-(--ui-text-tertiary) hover:bg-(--ui-control-active-background) hover:text-foreground hidden group-hover:inline-flex',
              disabled: busy,
              onClick: handleTrigger,
              children: busy
                ? jsx(GlyphSpinner, { className: 'text-[0.7rem]' })
                : jsx(Codicon, { name: 'zap', size: '0.75rem' })
            })
          })
        ]
      })
    ]
  })

  return jsxs('div', {
    className: 'flex flex-col',
    children: [
      jsx(ContextMenu, {
        children: [
          jsx(ContextMenuTrigger, { asChild: true, children: jobRow }, 'trigger'),
          jsxs(
            ContextMenuContent,
            {
              align: 'start',
              className: 'min-w-44',
              children: [
                jsx(ContextMenuItem, {
                  onSelect: () => void handleTrigger(),
                  children: jsxs('span', {
                    className: 'flex items-center gap-2',
                    children: [
                      jsx(Codicon, { name: 'zap', size: '0.8rem' }),
                      jsx('span', { children: 'Trigger now' })
                    ]
                  })
                }),
                jsx(ContextMenuItem, {
                  onSelect: () => void handleTogglePause(),
                  children: jsxs('span', {
                    className: 'flex items-center gap-2',
                    children: [
                      jsx(Codicon, { name: isPaused ? 'play' : 'debug-pause', size: '0.8rem' }),
                      jsx('span', { children: isPaused ? 'Resume schedule' : 'Pause schedule' })
                    ]
                  })
                }),
                jsx(ContextMenuSeparator, {}),
                jsx(ContextMenuItem, {
                  onSelect: () => setConfirmDelete(true),
                  className: 'text-red-500 hover:text-red-600',
                  children: jsxs('span', {
                    className: 'flex items-center gap-2',
                    children: [
                      jsx(Codicon, { name: 'trash', size: '0.8rem' }),
                      jsx('span', { children: 'Delete scheduled job…' })
                    ]
                  })
                })
              ]
            },
            'content'
          )
        ]
      }),
      isPeekOpen &&
        jsx(CronJobRunsPeek, {
          jobId: job.id,
          profileKey,
          profileTintColor,
          focusedStoredId,
          triggerTick,
          onRefresh
        }),
      confirmDelete &&
        typeof ConfirmDialog === 'function' &&
        jsx(
          ConfirmDialog,
          {
            open: true,
            onOpenChange: setConfirmDelete,
            title: `Delete scheduled job "${title}"?`,
            description: 'This permanently removes this scheduled job.',
            confirmLabel: 'Delete',
            destructive: true,
            dismissOnConfirm: true,
            onConfirm: () => handleDeleteJob()
          },
          'delete-job-dialog'
        )
    ]
  })
}

function ProfileScheduledBucket({
  profileKey,
  displayName,
  cronJobs,
  isOpen,
  onToggleOpen,
  profileTintColor,
  profileGuideColor,
  focusedStoredId,
  searchQuery,
  onRefresh
}) {
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    if (!isOpen) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 15000)
    return () => window.clearInterval(timer)
  }, [isOpen])

  const filteredJobs = useMemo(() => {
    if (!searchQuery) return cronJobs
    const q = searchQuery.toLowerCase()
    return (cronJobs || []).filter(job => {
      const name = (job.name || '').toLowerCase()
      const prompt = (job.prompt || '').toLowerCase()
      const id = (job.id || '').toLowerCase()
      return name.includes(q) || prompt.includes(q) || id.includes(q)
    })
  }, [cronJobs, searchQuery])

  const hasRunning = useMemo(() => {
    return (cronJobs || []).some(isJobRunning)
  }, [cronJobs])

  const count = filteredJobs.length

  const bucketHeader = jsxs('div', {
    className: cn(
      'group relative flex min-h-6.5 w-full items-center justify-between gap-1 rounded-md px-1 py-0.5 text-xs transition-colors duration-100',
      'text-(--ui-text-secondary) hover:bg-(--ui-control-hover-background) hover:text-foreground'
    ),
    children: [
      jsxs(RowButton, {
        'aria-expanded': isOpen,
        className: 'flex min-w-0 flex-1 items-center gap-1.5 bg-transparent py-0.5 text-left',
        onClick: () => {
          haptic('tap')
          onToggleOpen()
        },
        children: [
          jsx(Codicon, {
            name: 'history',
            size: '0.8125rem',
            className: 'shrink-0 text-(--ui-text-tertiary)'
          }),
          jsx('span', {
            className: 'truncate text-[0.8125rem] font-medium leading-tight',
            children: 'Scheduled'
          }),
          hasRunning &&
            jsx('span', {
              'aria-hidden': 'true',
              className: 'size-1.5 shrink-0 rounded-full bg-(--ui-accent) animate-pulse',
              title: 'Scheduled task running'
            }),
          jsx(DisclosureCaret, {
            className: 'shrink-0 text-(--ui-text-tertiary) opacity-60 transition group-hover:opacity-100',
            open: isOpen
          })
        ]
      }),
      jsxs('div', {
        className: 'flex shrink-0 items-center gap-0.5',
        children: [
          count > 0 &&
            jsx('span', {
              className:
                'min-w-3.5 pr-0.5 text-right text-[0.625rem] tabular-nums text-(--ui-text-quaternary)',
              title: `${count} scheduled task${count === 1 ? '' : 's'}`,
              children: `${count}j`
            })
        ]
      })
    ]
  })

  return jsxs('div', {
    className: 'flex flex-col',
    children: [
      bucketHeader,
      isOpen &&
        jsxs('div', {
          className:
            'ml-2 flex flex-col gap-0.5 border-l border-(--ui-stroke-tertiary) pl-1 pt-0.5',
          style: profileGuideColor ? { borderColor: profileGuideColor } : undefined,
          children:
            count > 0
              ? filteredJobs.map(job =>
                  jsx(
                    ProfileCronJobRow,
                    {
                      job,
                      profileKey,
                      profileTintColor,
                      profileGuideColor,
                      focusedStoredId,
                      searchQuery,
                      onRefresh,
                      nowMs
                    },
                    job.id
                  )
                )
              : [
                  jsx(
                    'div',
                    {
                      className: 'py-1 pl-2 text-[0.6875rem] text-(--ui-text-tertiary)',
                      children: searchQuery
                        ? 'No matching scheduled tasks'
                        : 'No scheduled tasks'
                    },
                    'empty-cron'
                  )
                ]
        })
    ]
  })
}

// ── Project Row inside a Profile ─────────────────────────────────────────────

function ProfileProjectRow({
  project,
  profileKey,
  profileDisplayName,
  profileTintColor,
  profileGuideColor,
  allProfiles,
  siblingProjects,
  isOpen,
  onToggleOpen,
  isCurrentWorkspace,
  focusedStoredId,
  prefs,
  searchQuery,
  onEditProject,
  onDeleteProject,
  onStartChatInProject,
  onMoveCurrentChatHere,
  canMoveCurrentChat,
  onTransferProject,
  isStarred = false,
  onToggleStar,
  onRefresh,
  os
}) {
  const expandedMap = useValue($expandedProjectTrees)
  const composerDrafts = useValue($composerDrafts)
  const projectDraftKey = draftId(
    profileKey,
    project?.isNoProject || project?.id === NO_PROJECT_ID ? NO_PROJECT_ID : project?.id
  )
  const projectDraft = composerDrafts[projectDraftKey] || null
  const expandKey = `${profileKey}::${project.id}`
  const hydratedTree = expandedMap[expandKey] || null
  const [hydrating, setHydrating] = useState(false)
  const [showFinishedSessions, setShowFinishedSessions] = useState(false)
  const [doneSessions, setDoneSessions] = useState(readDoneSessions)
  useEffect(() => {
    const sync = () => setDoneSessions(readDoneSessions())
    sync()
    window.addEventListener(DONE_SESSIONS_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(DONE_SESSIONS_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])

  const rootPath = projectRootCwd(project)
  const formattedPath = rootPath ? displayPath(rootPath) : ''
  const isExplicit = !project.isNoProject && !project.isAuto

  const allSessions = useMemo(() => {
    const base = hydratedTree
      ? extractHydratedSessions(hydratedTree, profileKey)
      : project.previewSessions || []

    if (!searchQuery) return base
    const q = searchQuery.toLowerCase()
    const projMatches =
      String(project.label || '')
        .toLowerCase()
        .includes(q) ||
      formattedPath.toLowerCase().includes(q)
    if (projMatches) return base

    return base.filter(
      s =>
        String(s.title || '')
          .toLowerCase()
          .includes(q) ||
        String(s.preview || '')
          .toLowerCase()
          .includes(q) ||
        String(s.git_branch || '')
          .toLowerCase()
          .includes(q)
    )
  }, [hydratedTree, project, profileKey, searchQuery, formattedPath])

  const numericLimit =
    prefs.previewLimit === 'all' || hydratedTree || searchQuery
      ? Infinity
      : Math.max(1, parseInt(prefs.previewLimit || '5', 10) || 5)

  const finishedSessions = allSessions.filter(session =>
    doneSessions.has(session._lineage_root_id || session.id)
  )
  const groupFinishedSessions =
    prefs.collapseFinishedSessions !== false && !searchQuery && finishedSessions.length > 1
  const unfinishedSessions = groupFinishedSessions
    ? allSessions.filter(session => !doneSessions.has(session._lineage_root_id || session.id))
    : allSessions
  const visibleSessions = unfinishedSessions.slice(0, numericLimit)
  const totalCount = Math.max(project.sessionCount || 0, allSessions.length)
  const canExpand = totalCount > 0 || Boolean(projectDraft) || prefs.showEmptyChatsPlaceholder !== false
  const hiddenCount = Math.max(
    0,
    totalCount - visibleSessions.length - (groupFinishedSessions ? finishedSessions.length : 0)
  )

  const renderSessionRow = session => {
    const isSelected =
      Boolean(focusedStoredId) &&
      (session.id === focusedStoredId || session._lineage_root_id === focusedStoredId)
    return jsx(
      ProjectSessionRow,
      {
        session,
        profileKey,
        projectColor: project.color,
        profileTintColor,
        isSelected,
        siblingProjects,
        project,
        onStartChatInProject,
        onRefresh
      },
      `${profileKey}::${session.id}`
    )
  }

  const handleExpandAllSessions = async event => {
    event?.stopPropagation?.()
    if (hydrating) return

    if (allSessions.length >= totalCount) {
      $expandedProjectTrees.set({
        ...$expandedProjectTrees.get(),
        [expandKey]: project
      })
      return
    }

    setHydrating(true)
    try {
      const res = await host.request('projects.project_sessions', {
        profile: profileKey,
        project_id: project.id
      })
      if (res?.project) {
        $expandedProjectTrees.set({
          ...$expandedProjectTrees.get(),
          [expandKey]: res.project
        })
      } else {
        $expandedProjectTrees.set({
          ...$expandedProjectTrees.get(),
          [expandKey]: project
        })
      }
    } catch {
      $expandedProjectTrees.set({
        ...$expandedProjectTrees.get(),
        [expandKey]: project
      })
    } finally {
      setHydrating(false)
    }
  }

  const handleDismissAutoRepo = () => {
    const set = readDismissedAutoProjects()
    set.add(project.id)
    writeDismissedAutoProjects(set)
    onRefresh?.()
    host.notify({
      durationMs: 2_500,
      kind: 'info',
      message: `Hidden auto-discovered repo "${project.label}"`
    })
  }

  const handleOpenInVSCode = async () => {
    try {
      await openProjectInVSCode(rootPath, profileKey)
    } catch (err) {
      host.notifyError?.(err, 'Failed to open project in VS Code')
    }
  }

  const renderMenuItems = MenuItemComponent => {
    const starred = typeof isStarred !== 'undefined' && Boolean(isStarred)
    return [
      jsx(
        MenuItemComponent,
        {
          onSelect: () => onStartChatInProject(profileKey, project, false),
          children: jsxs('span', {
            className: 'flex items-center gap-2',
            children: [
              jsx(Codicon, { name: 'add', size: '0.8rem' }),
              jsx('span', { children: `New chat in ${project.label}` })
            ]
          })
        },
        'new-chat'
      ),
      jsx(
        MenuItemComponent,
        {
          onSelect: () => onStartChatInProject(profileKey, project, true),
          children: jsxs('span', {
            className: 'flex items-center gap-2',
            children: [
              jsx(Codicon, { name: 'split-horizontal', size: '0.8rem' }),
              jsx('span', { children: 'New chat in current draft' })
            ]
          })
        },
        'switch-draft'
      ),
      canMoveCurrentChat &&
        jsx(
          MenuItemComponent,
          {
            onSelect: () => onMoveCurrentChatHere(profileKey, project),
            children: jsxs('span', {
              className: 'flex items-center gap-2',
              children: [
                jsx(Codicon, { name: 'arrow-right', size: '0.8rem' }),
                jsx('span', { children: 'Move current chat here' })
              ]
            })
          },
          'move-chat'
        ),
      isExplicit &&
        jsx(
          MenuItemComponent,
          {
            onSelect: () => onEditProject(profileKey, project),
            children: jsxs('span', {
              className: 'flex items-center gap-2',
              children: [
                jsx(Codicon, { name: 'edit', size: '0.8rem' }),
                jsx('span', { children: 'Edit project…' })
              ]
            })
          },
          'edit'
        ),
      !project.isNoProject &&
        jsx(
          MenuItemComponent,
          {
            onSelect: () => {
              haptic('selection')
              onToggleStar?.(profileKey, project)
            },
            children: jsxs('span', {
              className: 'flex items-center gap-2',
              children: [
                jsx(Codicon, {
                  name: starred ? 'star-full' : 'star-empty',
                  size: '0.8rem'
                }),
                jsx('span', { children: starred ? 'Unstar project' : 'Star project' })
              ]
            })
          },
          'toggle-star'
        ),
      rootPath &&
        jsx(
          MenuItemComponent,
          {
            onSelect: () => {
              void os?.writeClipboard?.(rootPath)
              host.notify({ durationMs: 1_800, kind: 'info', message: 'Copied folder path' })
            },
            children: jsxs('span', {
              className: 'flex items-center gap-2',
              children: [
                jsx(Codicon, { name: 'copy', size: '0.8rem' }),
                jsx('span', { children: 'Copy folder path' })
              ]
            })
          },
          'copy-path'
        ),
      rootPath &&
        jsx(
          MenuItemComponent,
          {
            onSelect: handleOpenInVSCode,
            children: jsxs('span', {
              className: 'flex items-center gap-2',
              children: [
                jsx(Codicon, { name: 'code', size: '0.8rem' }),
                jsx('span', { children: 'Open In VS Code' })
              ]
            })
          },
          'open-vscode'
        ),
      rootPath &&
        jsx(
          MenuItemComponent,
          {
            onSelect: () => {
              void os?.revealPath?.(rootPath)
            },
            children: jsxs('span', {
              className: 'flex items-center gap-2',
              children: [
                jsx(Codicon, { name: 'folder-opened', size: '0.8rem' }),
                jsx('span', { children: 'Reveal in File Manager' })
              ]
            })
          },
          'reveal-path'
        ),
      isExplicit &&
        jsx(
          MenuItemComponent,
          {
            onSelect: () => onDeleteProject(profileKey, project),
            children: jsxs('span', {
              className: 'flex items-center gap-2 text-(--ui-text-secondary)',
              children: [
                jsx(Codicon, { name: 'trash', size: '0.8rem' }),
                jsx('span', { children: 'Delete project…' })
              ]
            })
          },
          'delete'
        ),
      project.isAuto &&
        jsx(
          MenuItemComponent,
          {
            onSelect: handleDismissAutoRepo,
            children: jsxs('span', {
              className: 'flex items-center gap-2 text-(--ui-text-secondary)',
              children: [
                jsx(Codicon, { name: 'eye-closed', size: '0.8rem' }),
                jsx('span', { children: 'Hide auto-discovered repo' })
              ]
            })
          },
          'dismiss-auto'
        )
    ].filter(Boolean)
  }

  const otherProfiles = allProfiles.filter(p => p.key !== profileKey)

  const headerRow = jsxs('div', {
    style:
      isCurrentWorkspace && profileTintColor
        ? { backgroundColor: profileColorSoft(profileTintColor, 11) }
        : undefined,
    className: cn(
      'group relative flex min-h-6.5 w-full items-center justify-between gap-1 rounded-md px-1.5 py-0.5 text-xs transition-colors duration-100',
      isCurrentWorkspace
        ? cn(!profileTintColor && 'bg-(--ui-control-active-background)/70', 'text-foreground')
        : 'text-(--ui-text-secondary) hover:bg-(--ui-control-hover-background) hover:text-foreground'
    ),
    children: [
      jsxs(canExpand ? RowButton : 'div', {
        'aria-expanded': canExpand ? isOpen : undefined,
        className: 'flex min-w-0 flex-1 items-center gap-1.5 bg-transparent py-0.5 text-left',
        onClick: canExpand
          ? () => {
              haptic('tap')
              onToggleOpen()
            }
          : undefined,
        children: [
          jsx(ProjectGlyph, { project, size: '0.8125rem' }),
          jsxs('div', {
            className: 'flex min-w-0 flex-1 flex-col',
            children: [
              jsxs('div', {
                className: 'flex min-w-0 items-center gap-1',
                children: [
                  jsx('span', {
                    className: cn(
                      'truncate text-[0.8125rem] leading-tight',
                      isCurrentWorkspace ? 'font-semibold text-foreground' : 'font-medium'
                    ),
                    title: formattedPath ? `${project.label} (${formattedPath})` : project.label,
                    children: project.label
                  }),
                  isStarred &&
                    jsx(Codicon, {
                      name: 'star-full',
                      size: '0.6875rem',
                      className: 'shrink-0 text-(--ui-text-tertiary)',
                      'aria-label': 'Starred project'
                    }),
                  project.isAuto &&
                    jsx('span', {
                      className:
                        'shrink-0 rounded bg-(--ui-control-active-background) px-1 py-px text-[0.5625rem] text-(--ui-text-tertiary)',
                      children: 'repo'
                    }),
                  canExpand &&
                    jsx(DisclosureCaret, {
                      className:
                        'shrink-0 text-(--ui-text-tertiary) opacity-60 transition group-hover:opacity-100',
                      open: isOpen
                    })
                ]
              }),
              prefs.showPathsOnRows !== false &&
                formattedPath &&
                jsx('span', {
                  className: 'truncate font-mono text-[0.625rem] leading-tight text-(--ui-text-quaternary)',
                  children: formattedPath
                })
            ]
          })
        ]
      }),
      jsxs('div', {
        className: 'flex shrink-0 items-center gap-0.5',
        'data-row-actions': '',
        children: [
          totalCount > 0 &&
            jsx('span', {
              className:
                'min-w-3.5 pr-0.5 text-right text-[0.625rem] tabular-nums text-(--ui-text-quaternary)',
              title: `${totalCount} chat${totalCount === 1 ? '' : 's'}`,
              children: String(totalCount)
            }),
          !project.isNoProject &&
            jsx(DropdownMenu, {
              children: [
                jsx(
                  Tip,
                  {
                    label: `Project actions (${project.label})`,
                    side: 'top',
                    children: jsx(DropdownMenuTrigger, {
                      asChild: true,
                      children: jsx(Button, {
                        'aria-label': `Project actions for ${project.label}`,
                        size: 'icon-xs',
                        variant: 'ghost',
                        className:
                          'size-5 shrink-0 rounded-[4px] text-(--ui-text-tertiary) hover:bg-(--ui-control-active-background) hover:text-foreground',
                        onClick: e => e.stopPropagation(),
                        children: jsx(Codicon, { name: 'ellipsis', size: '0.75rem' })
                      })
                    })
                  },
                  'trigger'
                ),
                jsx(
                  DropdownMenuContent,
                  {
                    align: 'end',
                    className: 'min-w-48',
                    children: renderMenuItems(DropdownMenuItem)
                  },
                  'content'
                )
              ]
            }),
          jsx(Tip, {
            label: `New session in ${project.label} (${profileDisplayName})`,
            side: 'top',
            children: jsx(Button, {
              'aria-label': `New session in ${project.label} (${profileDisplayName})`,
              size: 'icon-xs',
              variant: 'ghost',
              className:
                'size-5 shrink-0 rounded-[4px] text-(--ui-text-tertiary) hover:bg-(--ui-control-active-background) hover:text-foreground',
              onClick: e => {
                e.stopPropagation()
                onStartChatInProject(profileKey, project, false)
              },
              children: jsx(Codicon, { name: 'add', size: '0.75rem' })
            })
          })
        ]
      })
    ]
  })

  return jsxs('div', {
    className: 'flex flex-col',
    'data-profile-project': `${profileKey}:${project.id}`,
    children: [
      jsx(ContextMenu, {
        children: [
          jsx(
            ContextMenuTrigger,
            {
              asChild: true,
              children: headerRow
            },
            'trigger'
          ),
          jsxs(
            ContextMenuContent,
            {
              className: 'min-w-52',
              children: [
                ...renderMenuItems(ContextMenuItem),
                isExplicit &&
                  otherProfiles.length > 0 &&
                  jsxs(Fragment, {
                    children: [
                      jsx(ContextMenuSeparator, {}),
                      jsxs(ContextMenuSub, {
                        children: [
                          jsx(ContextMenuSubTrigger, {
                            children: jsxs('span', {
                              className: 'flex items-center gap-2',
                              children: [
                                jsx(Codicon, { name: 'arrow-swap', size: '0.8rem' }),
                                jsx('span', { children: 'Transfer to profile' })
                              ]
                            })
                          }),
                          jsx(ContextMenuSubContent, {
                            className: 'min-w-44',
                            children: otherProfiles.map(targetProf =>
                              jsx(
                                ContextMenuItem,
                                {
                                  onSelect: () =>
                                    void onTransferProject(profileKey, targetProf.key, project),
                                  children: jsxs('span', {
                                    className: 'flex items-center gap-2',
                                    children: [
                                      jsx(ProfileAvatarGraphic, {
                                        profileName: targetProf.key,
                                        profileRow: targetProf.profileRow,
                                        assetUrl: $avatarAssetMap.get()[targetProf.key] || null,
                                        size: 14,
                                        shapeStyle: prefs.shapeStyle || 'rounded'
                                      }),
                                      jsx('span', {
                                        className: 'truncate',
                                        children: targetProf.displayName
                                      })
                                    ]
                                  })
                                },
                                targetProf.key
                              )
                            )
                          })
                        ]
                      })
                    ]
                  })
              ]
            },
            'content'
          )
        ]
      }),
      canExpand && isOpen &&
        jsxs('div', {
          className: 'ml-2.5 flex flex-col gap-px border-l border-(--ui-stroke-tertiary) py-0.5 pl-1.5',
          style: profileGuideColor ? { borderColor: profileGuideColor } : undefined,
          children: [
            projectDraft &&
              jsx(
                ProjectDraftRow,
                {
                  draft: projectDraft,
                  draftKey: projectDraftKey,
                  profileTintColor,
                  onOpen: () => onStartChatInProject(profileKey, project, false)
                },
                `draft::${projectDraftKey}`
              ),
            allSessions.length > 0
              ? visibleSessions.map(renderSessionRow)
              : prefs.showEmptyChatsPlaceholder !== false &&
                jsxs('button', {
                  type: 'button',
                  className:
                    'flex items-center gap-1.5 rounded-md px-2 py-1 text-left text-[0.71875rem] text-(--ui-text-quaternary) transition-colors hover:bg-(--ui-control-hover-background) hover:text-(--ui-text-secondary)',
                  onClick: () => onStartChatInProject(profileKey, project, false),
                  children: [
                    jsx(Codicon, { name: 'add', size: '0.7rem' }),
                    jsx('span', { children: 'No chats yet — start a chat' })
                  ]
                }),
            groupFinishedSessions &&
              jsxs('button', {
                type: 'button',
                'aria-expanded': showFinishedSessions,
                className:
                  'flex items-center gap-1.5 rounded-md px-2 py-1 text-left text-[0.6875rem] font-medium text-(--ui-text-tertiary) transition-colors hover:bg-(--ui-control-hover-background) hover:text-foreground',
                onClick: event => {
                  event.stopPropagation()
                  setShowFinishedSessions(value => !value)
                },
                children: [
                  jsx(Codicon, {
                    name: showFinishedSessions ? 'chevron-up' : 'chevron-down',
                    size: '0.7rem'
                  }),
                  jsx('span', {
                    children: `${showFinishedSessions ? 'Hide' : 'Show'} ${finishedSessions.length} finished sessions`
                  })
                ]
              }),
            groupFinishedSessions && showFinishedSessions && finishedSessions.map(renderSessionRow),
            hiddenCount > 0 &&
              jsxs('button', {
                type: 'button',
                disabled: hydrating,
                className:
                  'flex items-center gap-1.5 rounded-md px-2 py-1 text-left text-[0.6875rem] font-medium text-(--ui-text-tertiary) transition-colors hover:bg-(--ui-control-hover-background) hover:text-foreground',
                onClick: handleExpandAllSessions,
                children: [
                  hydrating
                    ? jsx(GlyphSpinner, { className: 'text-[0.6875rem]' })
                    : jsx(Codicon, { name: 'chevron-down', size: '0.7rem' }),
                  jsx('span', {
                    children: hydrating ? 'Loading chats…' : `Show ${hiddenCount} more…`
                  })
                ]
              }),
            hydratedTree &&
              allSessions.length > 5 &&
              jsxs('button', {
                type: 'button',
                className:
                  'flex items-center gap-1.5 rounded-md px-2 py-0.5 text-left text-[0.6875rem] text-(--ui-text-quaternary) transition-colors hover:text-(--ui-text-secondary)',
                onClick: () => {
                  const next = { ...$expandedProjectTrees.get() }
                  delete next[expandKey]
                  $expandedProjectTrees.set(next)
                },
                children: [
                  jsx(Codicon, { name: 'chevron-up', size: '0.7rem' }),
                  jsx('span', { children: 'Show fewer' })
                ]
              })
          ]
        })
    ]
  })
}

// ── Profile Section (Level 1) ────────────────────────────────────────────────

function ProfileProjectsSection({
  profGroup,
  allProfiles,
  isOpen,
  onToggleOpen,
  isProjectOpen,
  onToggleProjectOpen,
  isScheduledOpen,
  onToggleScheduledOpen,
  onSetAllProjectsInProfile,
  activeProfileKey,
  rawCwd,
  focusedStoredId,
  prefs,
  searchQuery,
  assetUrl,
  onCreateProjectInProfile,
  onSearchProjectInProfile,
  onOpenFolderInProfile,
  onEditProject,
  onDeleteProject,
  onStartChatInProject,
  onOpenBotChat,
  onMoveCurrentChatHere,
  onTransferProject,
  starredProjects: starredProjectsProp,
  onToggleStar,
  onRefresh,
  os
}) {
  const { key: profileKey, displayName, profileRow, activeId, projects } = profGroup
  const isFocusedProfile = profileKey === activeProfileKey
  const starredFromAtom = useValue(typeof $starredProjects !== 'undefined' ? $starredProjects : null)
  const starredProjects = starredProjectsProp || starredFromAtom

  const canonical = profileRow?.canonical_session
  const canonicalTipId = canonical?.resolved_id || canonical?.id || null
  const { dotWrapRef: botDotWrapRef, dotState: botDotState } = useSessionDotState(canonicalTipId, isOpen)
  const isBotChatSelected = Boolean(
    focusedStoredId &&
      canonical &&
      [canonical.id, canonical.resolved_id]
        .filter(Boolean)
        .map(String)
        .includes(String(focusedStoredId))
  )

  const sortedProjects = useMemo(() => {
    const base = sortProfileProjects(projects, activeId, prefs, starredProjects, profileKey)
    if (!searchQuery) return base
    const q = searchQuery.toLowerCase()
    const profileMatches =
      displayName.toLowerCase().includes(q) || profileKey.toLowerCase().includes(q)
    if (profileMatches) return base

    return base.filter(proj => {
      const rootPath = projectRootCwd(proj)
      const fmtPath = rootPath ? displayPath(rootPath) : ''
      if (
        String(proj.label || '')
          .toLowerCase()
          .includes(q) ||
        fmtPath.toLowerCase().includes(q)
      ) {
        return true
      }
      return (proj.previewSessions || []).some(
        s =>
          String(s.title || '')
            .toLowerCase()
            .includes(q) ||
          String(s.preview || '')
            .toLowerCase()
            .includes(q) ||
          String(s.git_branch || '')
            .toLowerCase()
            .includes(q)
      )
    })
  }, [projects, activeId, prefs, starredProjects, searchQuery, displayName, profileKey])

  const [showEmptyProjects, setShowEmptyProjects] = useState(false)
  const emptyProjects = sortedProjects.filter(
    project =>
      !project.isNoProject &&
      !(project.sessionCount > 0) &&
      !(project.previewSessions?.length > 0) &&
      !(typeof isProjectStarred === 'function' && isProjectStarred(starredProjects, profileKey, project))
  )
  const groupEmptyProjects = !searchQuery && emptyProjects.length > 0
  const visibleProjects = groupEmptyProjects
    ? sortedProjects.filter(project => !emptyProjects.includes(project))
    : sortedProjects

  const activeProjectForFocus = useMemo(() => {
    if (!isFocusedProfile) return null
    if (rawCwd) {
      const matched = matchProjectForCwd(rawCwd, projects)
      if (matched) return matched.id
    }
    try {
      if (window.localStorage.getItem(PROJECT_SCOPE_STORAGE_KEY) === NO_PROJECT_ID) {
        return NO_PROJECT_ID
      }
    } catch {
      // Ignore
    }
    return activeId || NO_PROJECT_ID
  }, [isFocusedProfile, rawCwd, projects, activeId])

  const nonHomeCount = sortedProjects.filter(p => !p.isNoProject).length
  const totalSessions = sortedProjects.reduce((acc, p) => acc + (p.sessionCount || 0), 0)

  const appearanceDigest = useValue($appearanceDigest)
  const tintColor = useMemo(
    () => resolveProfileTintColor(profileKey, profileRow, assetUrl),
    [profileKey, profileRow, assetUrl, appearanceDigest]
  )

  const handleSetProfileColor = async nextColor => {
    const clean = typeof nextColor === 'string' && nextColor.trim() ? nextColor.trim() : null
    haptic('selection')
    try {
      // 1. Update localStorage hermes.desktop.profileColors
      const rawColors = window.localStorage.getItem('hermes.desktop.profileColors')
      const parsedColors = rawColors ? JSON.parse(rawColors) : {}
      if (clean) {
        parsedColors[profileKey] = clean
      } else {
        delete parsedColors[profileKey]
      }
      window.localStorage.setItem('hermes.desktop.profileColors', JSON.stringify(parsedColors))

      // 2. Update localStorage hermes.plugin.hermes-bots.bot-meta-v2 / bot-meta
      const connId = String(host.state.connectionId?.get?.() || 'local').trim()
      const scopedKey = `${connId}::${profileKey}`
      const rawV2 = window.localStorage.getItem('hermes.plugin.hermes-bots.bot-meta-v2')
      if (rawV2) {
        const parsedV2 = JSON.parse(rawV2)
        if (parsedV2 && typeof parsedV2 === 'object') {
          const targetKey = scopedKey in parsedV2 ? scopedKey : profileKey
          parsedV2[targetKey] = {
            ...(parsedV2[targetKey] || {}),
            color: clean || undefined,
            custom: true
          }
          window.localStorage.setItem(
            'hermes.plugin.hermes-bots.bot-meta-v2',
            JSON.stringify(parsedV2)
          )
        }
      }

      $appearanceDigest.set(`${Date.now()}:${profileKey}:${clean || ''}`)

      // 3. Persist to server profile.yaml ui_meta
      const currentMeta = readLiveBotMeta(profileKey, profileRow)
      const { image: _img, pet: _pet, chat: _chat, ...restMeta } = currentMeta
      await host
        .request('profiles.configure', {
          name: profileKey,
          ui_meta: {
            'hermes-bots': {
              ...restMeta,
              color: clean || undefined,
              custom: true
            }
          }
        })
        .catch(() => null)

      void queryClient.invalidateQueries({ queryKey: [ID, 'directory'] })
      void queryClient.invalidateQueries({ queryKey: ['hermes-bots', 'roster'] })
      onRefresh?.()
    } catch {
      // Ignore storage errors
    }
  }
  const tintMode = prefs.profileTint || 'medium'
  const tintConfig =
    tintMode === 'off'
      ? null
      : tintMode === 'subtle'
        ? { fill: isFocusedProfile ? 3.5 : 2, border: isFocusedProfile ? 12 : 7, guide: 18 }
        : tintMode === 'strong'
          ? { fill: isFocusedProfile ? 9 : 6, border: isFocusedProfile ? 22 : 14, guide: 28 }
          : { fill: isFocusedProfile ? 5.5 : 3.5, border: isFocusedProfile ? 15 : 9, guide: 22 }

  const sectionTintStyle = tintColor
    ? {
        '--ui-control-hover-background': profileColorSoft(tintColor, 10),
        '--ui-control-active-background': profileColorSoft(tintColor, 18),
        '--chrome-action-hover': profileColorSoft(tintColor, 14),
        '--sidebar-accent': profileColorSoft(tintColor, 18),
        ...(tintConfig
          ? {
              backgroundColor: profileColorSoft(tintColor, tintConfig.fill),
              border: `1px solid ${profileColorSoft(tintColor, tintConfig.border)}`
            }
          : {})
      }
    : undefined

  const handleNewChatInProfile = event => {
    event?.stopPropagation?.()
    haptic('selection')
    // A bare host.newChat() resolves its cwd from core's in-memory project
    // scope, which plugins cannot update (they only write localStorage). With
    // Home selected in the project switcher that can be a stale "last project".
    // Route through the explicit Home flow so the draft is pinned detached.
    if (readStoredProjectScope() === NO_PROJECT_ID && typeof onStartChatInProject === 'function') {
      void onStartChatInProject(profileKey, { id: NO_PROJECT_ID, isNoProject: true }, false)
      return
    }
    // Otherwise pin the draft to the project the user is working in (selected
    // project scope, else the one owning the live cwd). Bare host.newChat()
    // would fall back to the profile's default directory and the session would
    // surface under an unrelated auto-discovered project.
    if (isFocusedProfile && typeof onStartChatInProject === 'function') {
      const scopeId = readStoredProjectScope()
      const target =
        projects.find(p => p.id === scopeId && !p.isNoProject) ||
        (rawCwd ? matchProjectForCwd(rawCwd, projects) : null)
      if (target && projectRootCwd(target)) {
        void onStartChatInProject(profileKey, target, false)
        return
      }
    }
    host.newChat(profileKey)
  }

  const profileHeader = jsxs('div', {
    'data-focused': isFocusedProfile ? 'true' : undefined,
    style:
      isFocusedProfile && tintColor
        ? {
            backgroundImage: `linear-gradient(90deg, ${profileColorSoft(tintColor, 14)} 0%, ${profileColorSoft(tintColor, 5)} 60%, transparent 100%)`
          }
        : undefined,
    className: cn(
      'group flex min-h-7 w-full items-center justify-between gap-1.5 rounded-md px-1.5 py-1 transition-colors duration-100',
      isFocusedProfile
        ? cn(!tintColor && 'bg-(--ui-control-active-background)', 'text-foreground')
        : 'hover:bg-(--ui-control-hover-background)'
    ),
    onPointerEnter: () => {
      host.warmProfile?.(profileKey)
    },
    children: [
      jsxs('div', {
        className: 'flex min-w-0 flex-1 items-center gap-1.5',
        children: [
          jsxs(RowButton, {
            'aria-expanded': isOpen,
            className: 'flex min-w-0 items-center gap-2 bg-transparent text-left',
            onClick: () => {
              haptic('tap')
              onToggleOpen()
            },
            children: [
              jsx(ProfileAvatarGraphic, {
                profileName: profileKey,
                profileRow,
                assetUrl,
                size: 18,
                shapeStyle: prefs.shapeStyle || 'rounded'
              }),
              jsxs('div', {
                className: 'flex min-w-0 items-center gap-1.5',
                children: [
                  jsx('span', {
                    className: 'truncate text-[0.8125rem] font-semibold text-foreground',
                    children: displayName
                  }),
                  displayName.toLowerCase() !== profileKey.toLowerCase() &&
                    jsx('span', {
                      className: 'truncate font-mono text-[0.625rem] text-(--ui-text-tertiary)',
                      children: `@${profileKey}`
                    }),
                  jsx(DisclosureCaret, {
                    className:
                      'shrink-0 text-(--ui-text-tertiary) opacity-60 transition group-hover:opacity-100',
                    open: isOpen
                  })
                ]
              })
            ]
          })
        ]
      }),
      jsxs('div', {
        className: 'flex shrink-0 items-center gap-0.5',
        'data-row-actions': '',
        children: [
          jsx('span', {
            className: 'pr-0.5 text-[0.625rem] tabular-nums text-(--ui-text-quaternary)',
            title: [
              `${nonHomeCount} project${nonHomeCount === 1 ? '' : 's'}`,
              `${totalSessions} chat${totalSessions === 1 ? '' : 's'}`,
              profGroup.totalTokens > 0 ? `${compactNumber(profGroup.totalTokens)} tokens` : null
            ]
              .filter(Boolean)
              .join(' · '),
            children:
              nonHomeCount > 0
                ? `${nonHomeCount}p · ${totalSessions}c`
                : totalSessions > 0
                  ? `${totalSessions}c`
                  : '0p'
          }),
          jsx(Tip, {
            label: `Search projects in ${displayName}`,
            side: 'top',
            children: jsx(Button, {
              'aria-label': `Search projects in ${displayName}`,
              size: 'icon-xs',
              variant: 'ghost',
              className:
                'size-5 shrink-0 rounded-[4px] text-(--ui-text-tertiary) hover:bg-(--ui-control-active-background) hover:text-foreground',
              onClick: e => {
                e.stopPropagation()
                onSearchProjectInProfile?.(profileKey)
              },
              children: jsx(Codicon, { name: 'search', size: '0.75rem' })
            })
          }),
          jsx(Tip, {
            label: `New project in ${displayName}`,
            side: 'top',
            children: jsx(Button, {
              'aria-label': `New project in ${displayName}`,
              size: 'icon-xs',
              variant: 'ghost',
              className:
                'size-5 shrink-0 rounded-[4px] text-(--ui-text-tertiary) hover:bg-(--ui-control-active-background) hover:text-foreground',
              onClick: e => {
                e.stopPropagation()
                onCreateProjectInProfile(profileKey)
              },
              children: jsx(Codicon, { name: 'new-folder', size: '0.75rem' })
            })
          })
        ]
      })
    ]
  })

  const openBotChat = e => {
    haptic('tap')
    void onOpenBotChat?.(profileKey, profileRow, {
      openTab: Boolean(e?.metaKey || e?.ctrlKey || e?.shiftKey || e?.button === 1)
    })
  }

  const botChatRow = jsx(
    'div',
    {
      style:
        isBotChatSelected && tintColor
          ? {
              backgroundColor: profileColorSoft(tintColor, 18),
              boxShadow: `inset 0 0 0 1px ${profileColorSoft(tintColor, 36)}`
            }
          : undefined,
      className: cn(
        'group relative flex min-h-6.5 w-full items-center rounded-md px-1.5 py-0.5 text-xs transition-colors duration-100',
        isBotChatSelected
          ? cn(!tintColor && 'bg-(--ui-control-active-background)', 'text-foreground')
          : 'text-(--ui-text-secondary) hover:bg-(--ui-control-hover-background) hover:text-foreground'
      ),
      children: [
        (botDotState === 'unread' || botDotState === 'needs-input') &&
          jsx('span', {
            'aria-hidden': 'true',
            className: 'arc-border arc-row',
            style: { '--arc-c1': botDotState === 'needs-input' ? '#ef4444' : 'var(--ui-success)' }
          }),
        jsxs(RowButton, {
          'aria-label': `Open ${displayName} Bot Chat`,
          className: 'flex min-w-0 flex-1 items-center gap-1.5 bg-transparent py-0.5 text-left',
          onClick: openBotChat,
          onAuxClick: e => {
            if (e.button === 1) {
              e.preventDefault()
              openBotChat(e)
            }
          },
          children: [
            jsx(SidebarRowLead, {
              className: 'size-4 shrink-0',
              children: jsx('span', {
                ref: botDotWrapRef,
                className: 'inline-flex items-center justify-center',
                children:
                  canonicalTipId && typeof SessionStatusDot === 'function'
                    ? jsx(SessionStatusDot, { storedSessionId: canonicalTipId })
                    : jsx(Codicon, { name: 'hubot', size: '0.8125rem', className: 'shrink-0 text-(--ui-text-tertiary)' })
              })
            }),
            jsx('span', {
              className: cn(
                'truncate text-[0.8125rem] leading-tight',
                isBotChatSelected ? 'font-semibold text-foreground' : 'font-medium'
              ),
              children: 'Bot Chat'
            })
          ]
        })
      ]
    },
    'bot-chat'
  )

  const renderProjectRow = project => {
    const projOpen = Boolean(searchQuery) || isProjectOpen(profileKey, project)
    const isCurrentWorkspace =
      isFocusedProfile && activeProjectForFocus === project.id
    const canMoveCurrentChat =
      isFocusedProfile &&
      Boolean(focusedStoredId || host.state.focusedSessionId?.get?.()) &&
      !isCurrentWorkspace

    return jsx(
      ProfileProjectRow,
      {
        project,
        profileKey,
        profileDisplayName: displayName,
        profileTintColor: tintColor,
        profileGuideColor:
          tintConfig && tintColor ? profileColorSoft(tintColor, tintConfig.guide) : undefined,
        allProfiles,
        siblingProjects: projects,
        isOpen: projOpen,
        onToggleOpen: () => onToggleProjectOpen(profileKey, project),
        isCurrentWorkspace,
        focusedStoredId,
        prefs,
        searchQuery,
        onEditProject,
        onDeleteProject,
        onStartChatInProject,
        onMoveCurrentChatHere,
        canMoveCurrentChat,
        onTransferProject,
        isStarred:
          typeof isProjectStarred === 'function' &&
          isProjectStarred(starredProjects, profileKey, project),
        onToggleStar:
          onToggleStar ||
          ((profKey, proj) => {
            if (typeof toggleProjectStar === 'function') {
              toggleProjectStar(profKey, proj)
            }
          }),
        onRefresh,
        os
      },
      `${profileKey}::${project.id}`
    )
  }

  const cronJobs = profGroup?.cronJobs || []
  const showScheduled = prefs.showScheduledBucket !== false
  const hideWhenEmpty = prefs.hideEmptyScheduled === true
  const shouldRenderScheduled =
    showScheduled &&
    (cronJobs.length > 0 || (!hideWhenEmpty && !searchQuery))

  const isSchedOpen =
    Boolean(searchQuery) ||
    (typeof isScheduledOpen === 'function' ? isScheduledOpen(profileKey) : false)

  const scheduledBucketRow = shouldRenderScheduled
    ? jsx(
        ProfileScheduledBucket,
        {
          profileKey,
          displayName,
          cronJobs,
          isOpen: isSchedOpen,
          onToggleOpen: () => onToggleScheduledOpen?.(profileKey),
          profileTintColor: tintColor,
          profileGuideColor:
            tintConfig && tintColor ? profileColorSoft(tintColor, tintConfig.guide) : undefined,
          focusedStoredId,
          searchQuery,
          onRefresh
        },
        'scheduled-bucket'
      )
    : null

  return jsxs('div', {
    className: cn(
      'flex flex-col transition-colors duration-150',
      tintConfig && tintColor ? 'mb-1 rounded-lg px-1 py-1' : 'pb-1'
    ),
    style: sectionTintStyle,
    'data-profile-section': profileKey,
    children: [
      jsx(ContextMenu, {
        children: [
          jsx(
            ContextMenuTrigger,
            {
              asChild: true,
              children: profileHeader
            },
            'trigger'
          ),
          jsxs(
            ContextMenuContent,
            {
              className: 'min-w-52',
              children: [
                jsx(ContextMenuItem, {
                  onSelect: () => void onOpenBotChat?.(profileKey, profileRow, { openTab: false }),
                  children: jsxs('span', {
                    className: 'flex items-center gap-2',
                    children: [
                      jsx(Codicon, { name: 'hubot', size: '0.8rem' }),
                      jsx('span', { children: `Open ${displayName} Bot Chat` })
                    ]
                  })
                }),
                jsx(ContextMenuSeparator, {}),
                jsx(ContextMenuItem, {
                  onSelect: () => onCreateProjectInProfile(profileKey),
                  children: jsxs('span', {
                    className: 'flex items-center gap-2',
                    children: [
                      jsx(Codicon, { name: 'new-folder', size: '0.8rem' }),
                      jsx('span', { children: `New project in ${displayName}…` })
                    ]
                  })
                }),
                jsx(ContextMenuItem, {
                  onSelect: () => void onOpenFolderInProfile(profileKey),
                  children: jsxs('span', {
                    className: 'flex items-center gap-2',
                    children: [
                      jsx(Codicon, { name: 'folder-opened', size: '0.8rem' }),
                      jsx('span', { children: `Open folder as project in ${displayName}…` })
                    ]
                  })
                }),
                jsx(ContextMenuItem, {
                  onSelect: () => handleNewChatInProfile(),
                  children: jsxs('span', {
                    className: 'flex items-center gap-2',
                    children: [
                      jsx(Codicon, { name: 'comment', size: '0.8rem' }),
                      jsx('span', { children: `New chat with ${displayName}` })
                    ]
                  })
                }),
                jsx(ContextMenuSeparator, {}),
                jsx(ContextMenuItem, {
                  onSelect: () =>
                    onSetAllProjectsInProfile(
                      profileKey,
                      sortedProjects.map(p => p.id),
                      true
                    ),
                  children: jsxs('span', {
                    className: 'flex items-center gap-2',
                    children: [
                      jsx(Codicon, { name: 'expand-all', size: '0.8rem' }),
                      jsx('span', { children: 'Expand all projects' })
                    ]
                  })
                }),
                jsx(ContextMenuItem, {
                  onSelect: () =>
                    onSetAllProjectsInProfile(
                      profileKey,
                      sortedProjects.map(p => p.id),
                      false
                    ),
                  children: jsxs('span', {
                    className: 'flex items-center gap-2',
                    children: [
                      jsx(Codicon, { name: 'collapse-all', size: '0.8rem' }),
                      jsx('span', { children: 'Collapse all projects' })
                    ]
                  })
                }),
                jsx(ContextMenuSeparator, {}),
                typeof ColorSwatches === 'function' &&
                  jsxs(ContextMenuSub, {
                    children: [
                      jsx(ContextMenuSubTrigger, {
                        children: jsxs('span', {
                          className: 'flex items-center gap-2',
                          children: [
                            jsx('span', {
                              className: 'size-2.5 shrink-0 rounded-full ring-1 ring-black/20',
                              style: { backgroundColor: tintColor || PRIMARY_AVATAR_COLOR }
                            }),
                            jsx('span', { children: 'Profile color' })
                          ]
                        })
                      }),
                      jsx(ContextMenuSubContent, {
                        className: 'p-2',
                        children: jsx(ColorSwatches, {
                          swatches: PROFILE_SWATCHES,
                          value: tintColor || null,
                          clearLabel: 'Default color',
                          onChange: nextColor => void handleSetProfileColor(nextColor)
                        })
                      })
                    ]
                  }),
                jsx(ContextMenuItem, {
                  onSelect: () => host.navigate('/profiles'),
                  children: jsxs('span', {
                    className: 'flex items-center gap-2 text-(--ui-text-secondary)',
                    children: [
                      jsx(Codicon, { name: 'settings-gear', size: '0.8rem' }),
                      jsx('span', { children: 'Manage profiles…' })
                    ]
                  })
                })
              ]
            },
            'content'
          )
        ]
      }),
      isOpen &&
        jsxs('div', {
          className: 'ml-2.5 flex flex-col gap-0.5 border-l border-(--ui-stroke-tertiary) pt-0.5 pl-1.5',
          style:
            tintConfig && tintColor
              ? { borderColor: profileColorSoft(tintColor, tintConfig.guide) }
              : undefined,
          children: [
            botChatRow,
            scheduledBucketRow,
            ...(sortedProjects.length > 0
              ? visibleProjects.map(renderProjectRow)
              : [
                  jsxs(
                    'button',
                    {
                      type: 'button',
                      className:
                        'flex items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs text-(--ui-text-quaternary) transition-colors hover:bg-(--ui-control-hover-background) hover:text-(--ui-text-secondary)',
                      onClick: () => onCreateProjectInProfile(profileKey),
                      children: [
                        jsx(Codicon, { name: 'new-folder', size: '0.75rem' }),
                        jsx('span', { children: `Create a project in ${displayName}…` })
                      ]
                    },
                    'empty-create'
                  )
                ]),
            groupEmptyProjects &&
              jsxs('button', {
                type: 'button',
                'aria-expanded': showEmptyProjects,
                className:
                  'flex items-center gap-1.5 rounded-md px-2 py-1 text-left text-[0.6875rem] font-medium text-(--ui-text-tertiary) transition-colors hover:bg-(--ui-control-hover-background) hover:text-foreground',
                onClick: event => {
                  event.stopPropagation()
                  setShowEmptyProjects(value => !value)
                },
                children: [
                  jsx(Codicon, {
                    name: showEmptyProjects ? 'chevron-up' : 'chevron-down',
                    size: '0.7rem'
                  }),
                  jsx('span', {
                    children: `${showEmptyProjects ? 'Hide' : 'Show'} ${emptyProjects.length} project${emptyProjects.length === 1 ? '' : 's'} without sessions`
                  })
                ]
              }),
            groupEmptyProjects && showEmptyProjects && emptyProjects.map(renderProjectRow)
          ]
        })
    ]
  })
}

// ── Main Sidebar View Component ──────────────────────────────────────────────

function ProfileProjectsPane({ prefsAtom, updatePrefs, storage, os }) {
  const prefs = useValue(prefsAtom)
  const assetMap = useValue($avatarAssetMap)
  const starredProjects = useValue($starredProjects)
  const focusedProfile = useValue(host.state.focusedSessionProfile)
  const gatewayProfile = useValue(host.state.profile)
  const rawCwd = useValue(host.state.cwd)
  const focusedStoredId = useValue(host.state.focusedStoredSessionId)
  const focusedRuntimeId = useValue(host.state.focusedSessionId)
  const activeRuntimeId = useValue(host.state.activeSessionId)
  const externalDialogReq = useValue($openDialogRequest)

  const activeProfileKey = normalizeProfile(focusedProfile || gatewayProfile)

  const { data: profileGroups = [], isLoading, refetch } = useProfileProjectsDirectory()

  const [searchQuery, setSearchQuery] = useState('')
  const [editorState, setEditorState] = useState(null)
  const [deleteConfirm, setDeleteConfirm] = useState(null)
  const [projectSearchProfileKey, setProjectSearchProfileKey] = useState(null)

  const projectSearchProfile = useMemo(
    () =>
      projectSearchProfileKey
        ? profileGroups.find(p => p.key === projectSearchProfileKey) || null
        : null,
    [projectSearchProfileKey, profileGroups]
  )

  const [profileOpenMap, setProfileOpenMap] = useState(() =>
    storage.get('profileOpenMap', {})
  )
  const [projectOpenMap, setProjectOpenMap] = useState(() =>
    storage.get('projectOpenMap', {})
  )
  const [scheduledOpenMap, setScheduledOpenMap] = useState(() =>
    storage.get('scheduledOpenMap', {})
  )

  useEffect(() => {
    if (externalDialogReq) {
      setEditorState(externalDialogReq)
      $openDialogRequest.set(null)
    }
  }, [externalDialogReq])

  useEffect(() => {
    const sync = event => {
      if (!event || event.key === STARRED_PROJECTS_STORAGE_KEY) {
        $starredProjects.set(readStarredProjects())
      }
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])

  const isProfileOpen = profileKey => {
    if (searchQuery.trim()) return true
    if (profileKey in profileOpenMap) return Boolean(profileOpenMap[profileKey])
    return true
  }

  const toggleProfileOpen = profileKey => {
    setProfileOpenMap(prev => {
      const current = profileKey in prev ? Boolean(prev[profileKey]) : true
      const next = { ...prev, [profileKey]: !current }
      storage.set('profileOpenMap', next)
      return next
    })
  }

  const isScheduledOpen = profileKey => {
    if (profileKey in scheduledOpenMap) return Boolean(scheduledOpenMap[profileKey])
    const prof = (profileGroups || []).find(p => p.key === profileKey)
    return Boolean((prof?.cronJobs?.length || 0) > 0)
  }

  const toggleScheduledOpen = profileKey => {
    setScheduledOpenMap(prev => {
      const current = isScheduledOpen(profileKey)
      const next = { ...prev, [profileKey]: !current }
      storage.set('scheduledOpenMap', next)
      return next
    })
  }

  const isProjectOpen = (profileKey, project) => {
    const key = `${profileKey}::${project.id}`
    if (key in projectOpenMap) return Boolean(projectOpenMap[key])
    // Default explicit projects with sessions open, Home collapsed unless active
    if (project.isNoProject) return false
    return (project.sessionCount || 0) > 0
  }

  const toggleProjectOpen = (profileKey, project) => {
    const key = `${profileKey}::${project.id}`
    setProjectOpenMap(prev => {
      const current =
        key in prev
          ? Boolean(prev[key])
          : !project.isNoProject && (project.sessionCount || 0) > 0
      const next = { ...prev, [key]: !current }
      storage.set('projectOpenMap', next)
      return next
    })
  }

  const setAllProjectsInProfile = (profileKey, projectIds, openVal) => {
    setProjectOpenMap(prev => {
      const next = { ...prev }
      for (const pid of projectIds) {
        next[`${profileKey}::${pid}`] = Boolean(openVal)
      }
      storage.set('projectOpenMap', next)
      return next
    })
    if (openVal) {
      setProfileOpenMap(prev => {
        const next = { ...prev, [profileKey]: true }
        storage.set('profileOpenMap', next)
        return next
      })
    }
  }

  const trimmedQuery = searchQuery.trim()

  const visibleProfileGroups = useMemo(() => {
    return profileGroups.filter(group => {
      const projects = sortProfileProjects(
        group.projects,
        group.activeId,
        prefs,
        starredProjects,
        group.key
      )
      if (trimmedQuery) {
        const q = trimmedQuery.toLowerCase()
        if (
          group.displayName.toLowerCase().includes(q) ||
          group.key.toLowerCase().includes(q)
        ) {
          return true
        }
        const matchedProj = projects.some(proj => {
          const rootPath = projectRootCwd(proj)
          const fmtPath = rootPath ? displayPath(rootPath) : ''
          if (
            String(proj.label || '')
              .toLowerCase()
              .includes(q) ||
            fmtPath.toLowerCase().includes(q)
          ) {
            return true
          }
          return (proj.previewSessions || []).some(
            s =>
              String(s.title || '')
                .toLowerCase()
                .includes(q) ||
              String(s.preview || '')
                .toLowerCase()
                .includes(q) ||
              String(s.git_branch || '')
                .toLowerCase()
                .includes(q)
          )
        })

        if (matchedProj) return true

        if (
          Array.isArray(group.cronJobs) &&
          group.cronJobs.some(
            job =>
              String(job.name || '')
                .toLowerCase()
                .includes(q) ||
              String(job.prompt || '')
                .toLowerCase()
                .includes(q) ||
              String(job.id || '')
                .toLowerCase()
                .includes(q)
          )
        ) {
          return true
        }

        return matchedProj
      }

      if (prefs.showEmptyProfiles === false && projects.length === 0) {
        return false
      }
      return true
    })
  }, [profileGroups, prefs, starredProjects, trimmedQuery])

  const allProfilesCollapsed =
    visibleProfileGroups.length > 0 &&
    visibleProfileGroups.every(g => !isProfileOpen(g.key))

  const handleToggleCollapseAll = () => {
    haptic('tap')
    const targetOpen = allProfilesCollapsed
    const nextProf = { ...profileOpenMap }
    const nextProj = { ...projectOpenMap }

    for (const g of visibleProfileGroups) {
      nextProf[g.key] = targetOpen
      for (const p of g.projects) {
        nextProj[`${g.key}::${p.id}`] = targetOpen && !p.isNoProject
      }
    }

    setProfileOpenMap(nextProf)
    setProjectOpenMap(nextProj)
    storage.set('profileOpenMap', nextProf)
    storage.set('projectOpenMap', nextProj)
  }

  const handleOpenBotChat = async (targetProfileKey, profileRow, options = {}) => {
    haptic('selection')
    try {
      await openProfileBotChat(targetProfileKey, profileRow, options)
    } catch (err) {
      host.notifyError?.(
        err,
        `Failed to open Bot Chat for "${resolveDisplayName(profileRow, targetProfileKey)}"`
      )
    }
  }

  const handleStartChatInProject = async (targetProfileKey, project, draftOnly = false) => {
    haptic('selection')
    const prof = normalizeProfile(targetProfileKey)
    const isHome = Boolean(project?.isNoProject || project?.id === NO_PROJECT_ID)
    const targetId = isHome ? NO_PROJECT_ID : project.id
    const targetPath = isHome ? '' : projectRootCwd(project)

    try {
      $pendingDraftTarget.set({
        profile: prof,
        cwd: targetPath,
        projectId: targetId,
        isHome,
        armedAt: Date.now()
      })

      // Set cwd & projectScope BEFORE calling host.newChat(prof) so core's
      // useFreshSessionRequest reads the target workspace immediately.
      applyDraftWorkspaceCwd(targetPath, targetId, prof)

      if (isHome) {
        await host
          .request('projects.set_active', { id: null, profile: prof })
          .catch(() => null)
      } else if (String(targetId).startsWith('p_')) {
        await host
          .request('projects.set_active', { id: targetId, profile: prof })
          .catch(() => null)
      }

      // `workspaceTarget` is a one-shot cwd for just this draft (null = Home,
      // detached). Newer desktops honour it directly; older ones ignore the
      // option and the cwd pinning above/below still applies.
      const newChatOptions = { workspaceTarget: isHome ? null : targetPath || undefined }

      if (!draftOnly || focusedStoredId || focusedRuntimeId || activeRuntimeId) {
        host.newChat(prof, newChatOptions)
      } else if (prof !== activeProfileKey) {
        host.newChat(prof, newChatOptions)
      }

      // Re-arm after host.newChat(prof) so async profile-switch effects
      // (leaveForeignProjectScope, gateway scope refresh) keep the target cwd/scope.
      applyDraftWorkspaceCwd(targetPath, targetId, prof)

      void queryClient.invalidateQueries({ queryKey: [ID, 'directory'] })
      void queryClient.invalidateQueries({ queryKey: ['project-switcher-pill', 'projects'] })
      void queryClient.invalidateQueries({ queryKey: ['profile-switcher-pill', 'profiles'] })
    } catch (err) {
      host.notifyError?.(err, `Failed to start chat in "${project?.label || targetId}"`)
    }
  }

  const handleMoveCurrentChatHere = async (targetProfileKey, project) => {
    haptic('selection')
    const prof = normalizeProfile(targetProfileKey)
    const isHome = Boolean(project?.isNoProject || project?.id === NO_PROJECT_ID)
    const moveCwd = isHome ? '~' : projectRootCwd(project)
    if (!moveCwd) return

    const storedId = focusedStoredId || null
    const runtimeId = focusedRuntimeId || activeRuntimeId || null

    try {
      let moved = false
      if (storedId) {
        try {
          const res = await host.request('session.workspace.move', {
            session_key: storedId,
            cwd: moveCwd,
            profile: prof
          })
          const resolved = res?.cwd || moveCwd
          if (resolved && typeof host.state.cwd?.set === 'function') {
            host.state.cwd.set(resolved)
          }
          moved = true
        } catch {
          // Fall back to session.cwd.set
        }
      }

      if (!moved && runtimeId) {
        const res = await host.request('session.cwd.set', {
          session_id: runtimeId,
          cwd: moveCwd
        })
        const resolved = res?.cwd || moveCwd
        if (resolved && typeof host.state.cwd?.set === 'function') {
          host.state.cwd.set(resolved)
        }
        moved = true
      }

      if (moved) {
        notifySidebarSessionsChanged()
        void refetch()
        host.notify({
          durationMs: 2_000,
          kind: 'info',
          message: `Moved chat to ${isHome ? 'Home' : project.label}`
        })
      }
    } catch (err) {
      host.notifyError?.(err, 'Failed to move current chat')
    }
  }

  const handleOpenFolderInProfile = async targetProfileKey => {
    haptic('tap')
    const prof = normalizeProfile(targetProfileKey)
    const selectPaths = window.hermesDesktop?.selectPaths
    if (typeof selectPaths !== 'function') {
      setEditorState({ mode: 'create', profile: prof })
      return
    }

    try {
      const picked = await selectPaths({
        directories: true,
        multiple: false,
        profile: prof
      })
      const folder = Array.isArray(picked) && picked[0] ? String(picked[0]).trim() : ''
      if (!folder) return

      const name = pathLeaf(folder) || folder
      await host.request('projects.create', {
        name,
        folders: [folder],
        primary_path: folder,
        use: true,
        profile: prof
      })

      setProfileOpenMap(prev => {
        const next = { ...prev, [prof]: true }
        storage.set('profileOpenMap', next)
        return next
      })
      void refetch()
      host.notify({
        durationMs: 2_000,
        kind: 'success',
        message: `Added project "${name}" to ${prof}`
      })
    } catch (err) {
      host.notifyError?.(err, 'Failed to open folder as project')
    }
  }

  const handleTransferProject = async (sourceProfileKey, targetProfileKey, project) => {
    haptic('selection')
    const src = normalizeProfile(sourceProfileKey)
    const dst = normalizeProfile(targetProfileKey)
    if (src === dst || !project?.id) return

    try {
      const foldersToCopy =
        Array.isArray(project.folders) && project.folders.length > 0
          ? project.folders.map(f => f.path).filter(Boolean)
          : project.path
            ? [project.path]
            : []

      await host.request('projects.create', {
        name: project.label,
        folders: foldersToCopy,
        primary_path: project.primary_path || project.path || undefined,
        description: project.description || undefined,
        color: project.color || null,
        icon: project.icon || null,
        use: true,
        profile: dst
      })

      await host.request('projects.delete', {
        id: project.id,
        profile: src
      })

      setProfileOpenMap(prev => {
        const next = { ...prev, [dst]: true }
        storage.set('profileOpenMap', next)
        return next
      })

      void refetch()
      host.notify({
        durationMs: 2_500,
        kind: 'success',
        message: `Transferred "${project.label}" from ${src} to ${dst}`
      })
    } catch (err) {
      host.notifyError?.(err, `Failed to transfer "${project.label}"`)
    }
  }

  const handleConfirmDeleteProject = async () => {
    if (!deleteConfirm) return
    const { profileKey, project } = deleteConfirm
    setDeleteConfirm(null)
    try {
      await host.request('projects.delete', {
        id: project.id,
        profile: profileKey
      })
      void refetch()
      host.notify({
        durationMs: 2_000,
        kind: 'info',
        message: `Deleted project "${project.label}"`
      })
    } catch (err) {
      host.notifyError?.(err, `Failed to delete "${project.label}"`)
    }
  }

  return jsxs('div', {
    className: 'flex h-full min-h-0 min-w-0 flex-col overflow-hidden select-none',
    children: [
      // Top header bar
      jsxs('div', {
        className: 'flex shrink-0 items-center justify-between gap-2 px-2.5 pt-2.5 pb-1.5',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 items-center gap-1.5',
            children: [
              jsx('span', {
                className:
                  'text-[0.6875rem] font-semibold uppercase tracking-wider text-(--ui-text-quaternary)',
                children: 'Projects by Profile'
              })
            ]
          }),
          jsxs('div', {
            className: 'flex shrink-0 items-center gap-0.5',
            children: [
              jsx(Tip, {
                label: allProfilesCollapsed ? 'Expand all' : 'Collapse all',
                side: 'bottom',
                children: jsx(Button, {
                  'aria-label': allProfilesCollapsed ? 'Expand all' : 'Collapse all',
                  size: 'icon-xs',
                  variant: 'ghost',
                  className: 'rounded-md text-(--ui-text-tertiary) hover:text-foreground',
                  onClick: handleToggleCollapseAll,
                  children: jsx(Codicon, {
                    name: allProfilesCollapsed ? 'expand-all' : 'collapse-all',
                    size: '0.8rem'
                  })
                })
              }),
              // Filter & View Options menu
              jsx(DropdownMenu, {
                children: [
                  jsx(
                    Tip,
                    {
                      label: 'View & sort options',
                      side: 'bottom',
                      children: jsx(DropdownMenuTrigger, {
                        asChild: true,
                        children: jsx(Button, {
                          'aria-label': 'View and sort options',
                          size: 'icon-xs',
                          variant: 'ghost',
                          className: 'rounded-md text-(--ui-text-tertiary) hover:text-foreground',
                          children: jsx(Codicon, { name: 'list-filter', size: '0.8rem' })
                        })
                      })
                    },
                    'trigger'
                  ),
                  jsxs(
                    DropdownMenuContent,
                    {
                      align: 'end',
                      className: 'min-w-52',
                      children: [
                        jsx('div', {
                          className:
                            'px-2 py-1 text-[0.625rem] font-semibold uppercase tracking-wider text-(--ui-text-quaternary)',
                          children: 'Sort Projects By'
                        }),
                        ...[
                          ['recent', 'Recent activity', 'clock'],
                          ['name', 'Name (A–Z)', 'case-sensitive'],
                          ['sessions', 'Session count', 'symbol-numeric']
                        ].map(([id, label, icon]) =>
                          jsx(
                            DropdownMenuItem,
                            {
                              onSelect: e => {
                                e.preventDefault()
                                updatePrefs({ projectSort: id })
                              },
                              children: jsxs('span', {
                                className: 'flex w-full items-center justify-between gap-2',
                                children: [
                                  jsxs('span', {
                                    className: 'flex items-center gap-2',
                                    children: [
                                      jsx(Codicon, { name: icon, size: '0.8rem' }),
                                      jsx('span', { children: label })
                                    ]
                                  }),
                                  (prefs.projectSort || 'recent') === id &&
                                    jsx(Codicon, { name: 'check', size: '0.75rem' })
                                ]
                              })
                            },
                            `sort:${id}`
                          )
                        ),
                        jsx(DropdownMenuSeparator, {}),
                        jsx('div', {
                          className:
                            'px-2 py-1 text-[0.625rem] font-semibold uppercase tracking-wider text-(--ui-text-quaternary)',
                          children: 'Show'
                        }),
                        ...[
                          ['showAutoProjects', 'Auto-discovered repos'],
                          ['showHomeBucket', 'Home (no-project) bucket'],
                          ['showEmptyProjects', 'Empty projects'],
                          ['showEmptyProfiles', 'Profiles without projects'],
                          ['showPathsOnRows', 'Workspace folder paths'],
                          ['showEmptyChatsPlaceholder', '“No chats yet” placeholder']
                        ].map(([key, label]) => {
                          const checked = prefs[key] !== false
                          return jsx(
                            DropdownMenuItem,
                            {
                              onSelect: e => {
                                e.preventDefault()
                                updatePrefs({ [key]: !checked })
                              },
                              children: jsxs('span', {
                                className: 'flex w-full items-center justify-between gap-2',
                                children: [
                                  jsx('span', { children: label }),
                                  checked && jsx(Codicon, { name: 'check', size: '0.75rem' })
                                ]
                              })
                            },
                            `toggle:${key}`
                          )
                        })
                      ]
                    },
                    'content'
                  )
                ]
              }),
              // New Project dropdown
              jsx(DropdownMenu, {
                children: [
                  jsx(
                    Tip,
                    {
                      label: 'New project…',
                      side: 'bottom',
                      children: jsx(DropdownMenuTrigger, {
                        asChild: true,
                        children: jsx(Button, {
                          'aria-label': 'New project',
                          size: 'icon-xs',
                          variant: 'ghost',
                          className: 'rounded-md text-(--ui-text-tertiary) hover:text-foreground',
                          children: jsx(Codicon, { name: 'add', size: '0.8rem' })
                        })
                      })
                    },
                    'trigger'
                  ),
                  jsxs(
                    DropdownMenuContent,
                    {
                      align: 'end',
                      className: 'min-w-52',
                      children: [
                        jsx(DropdownMenuItem, {
                          onSelect: () =>
                            setEditorState({ mode: 'create', profile: activeProfileKey }),
                          children: jsxs('span', {
                            className: 'flex items-center gap-2',
                            children: [
                              jsx(Codicon, { name: 'new-folder', size: '0.8rem' }),
                              jsx('span', { children: 'New project…' })
                            ]
                          })
                        }),
                        jsx(DropdownMenuItem, {
                          onSelect: () => void handleOpenFolderInProfile(activeProfileKey),
                          children: jsxs('span', {
                            className: 'flex items-center gap-2',
                            children: [
                              jsx(Codicon, { name: 'folder-opened', size: '0.8rem' }),
                              jsx('span', { children: 'Open folder as project…' })
                            ]
                          })
                        }),
                        profileGroups.length > 1 &&
                          jsxs(Fragment, {
                            children: [
                              jsx(DropdownMenuSeparator, {}),
                              jsx('div', {
                                className:
                                  'px-2 py-1 text-[0.625rem] font-semibold uppercase tracking-wider text-(--ui-text-quaternary)',
                                children: 'Create Project In Profile'
                              }),
                              ...profileGroups.map(prof =>
                                jsx(
                                  DropdownMenuItem,
                                  {
                                    onSelect: () =>
                                      setEditorState({ mode: 'create', profile: prof.key }),
                                    children: jsxs('span', {
                                      className: 'flex items-center gap-2',
                                      children: [
                                        jsx(ProfileAvatarGraphic, {
                                          profileName: prof.key,
                                          profileRow: prof.profileRow,
                                          assetUrl: assetMap[prof.key] || null,
                                          size: 14,
                                          shapeStyle: prefs.shapeStyle || 'rounded'
                                        }),
                                        jsx('span', {
                                          className: 'truncate',
                                          children: prof.displayName
                                        })
                                      ]
                                    })
                                  },
                                  prof.key
                                )
                              )
                            ]
                          })
                      ]
                    },
                    'content'
                  )
                ]
              })
            ]
          })
        ]
      }),
      // Search field
      jsx('div', {
        className: 'shrink-0 px-2.5 pb-1.5',
        children: jsx(SearchField, {
          'aria-label': 'Filter profiles, projects, or chats',
          value: searchQuery,
          onChange: setSearchQuery,
          placeholder: 'Filter profiles, projects, chats…'
        })
      }),
      // Scrollable tree content
      jsx('div', {
        className:
          'min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-1.5 pb-2 scrollbar-fade [scrollbar-gutter:stable]',
        children:
          isLoading && profileGroups.length === 0
            ? jsx('div', {
                className: 'flex h-32 items-center justify-center',
                children: jsx(GlyphSpinner, { className: 'text-(--ui-text-tertiary)' })
              })
            : visibleProfileGroups.length === 0
              ? jsxs('div', {
                  className:
                    'grid min-h-28 place-items-center gap-2 rounded-lg px-3 py-4 text-center text-xs text-(--ui-text-tertiary)',
                  children: [
                    jsx('div', {
                      children: trimmedQuery
                        ? `No profiles, projects, or chats matching "${trimmedQuery}"`
                        : 'No projects found across your profiles.'
                    }),
                    !trimmedQuery &&
                      jsx(Button, {
                        size: 'sm',
                        variant: 'secondary',
                        onClick: () =>
                          setEditorState({ mode: 'create', profile: activeProfileKey }),
                        children: 'New Project'
                      })
                  ]
                })
              : jsxs('div', {
                  className: 'flex flex-col gap-1',
                  children: visibleProfileGroups.map(profGroup =>
                    jsx(
                      ProfileProjectsSection,
                      {
                        profGroup,
                        allProfiles: profileGroups,
                        isOpen: isProfileOpen(profGroup.key),
                        onToggleOpen: () => toggleProfileOpen(profGroup.key),
                        isProjectOpen,
                        onToggleProjectOpen: toggleProjectOpen,
                        isScheduledOpen,
                        onToggleScheduledOpen: toggleScheduledOpen,
                        onSetAllProjectsInProfile: setAllProjectsInProfile,
                        activeProfileKey,
                        rawCwd,
                        focusedStoredId,
                        prefs,
                        searchQuery: trimmedQuery,
                        assetUrl: assetMap[profGroup.key] || null,
                        onCreateProjectInProfile: profKey =>
                          setEditorState({ mode: 'create', profile: profKey }),
                        onSearchProjectInProfile: profKey =>
                          setProjectSearchProfileKey(profKey),
                        onOpenFolderInProfile: handleOpenFolderInProfile,
                        onEditProject: (profKey, project) =>
                          setEditorState({ mode: 'edit', profile: profKey, project }),
                        onDeleteProject: (profKey, project) =>
                          setDeleteConfirm({ profileKey: profKey, project }),
                        onStartChatInProject: handleStartChatInProject,
                        onOpenBotChat: handleOpenBotChat,
                        onMoveCurrentChatHere: handleMoveCurrentChatHere,
                        onTransferProject: handleTransferProject,
                        onRefresh: () => void refetch(),
                        os
                      },
                      profGroup.key
                    )
                  )
                })
      }),
      // Create / Edit Project Modal
      jsx(ProjectEditorDialog, {
        state: editorState,
        onClose: () => setEditorState(null),
        profiles: profileGroups,
        onSaved: savedProf => {
          setProfileOpenMap(prev => {
            const next = { ...prev, [savedProf]: true }
            storage.set('profileOpenMap', next)
            return next
          })
          void refetch()
        }
      }),
      // Search Projects to Start New Session Modal
      jsx(ProjectSearchDialog, {
        profileGroup: projectSearchProfile,
        onClose: () => setProjectSearchProfileKey(null),
        onStartChatInProject: handleStartChatInProject,
        prefs,
        assetUrl: projectSearchProfile ? assetMap[projectSearchProfile.key] || null : null
      }),
      // Delete Project Confirmation
      typeof ConfirmDialog === 'function' &&
        jsx(ConfirmDialog, {
          open: Boolean(deleteConfirm),
          onClose: () => setDeleteConfirm(null),
          title: deleteConfirm ? `Delete project "${deleteConfirm.project.label}"?` : 'Delete project?',
          description:
            'This removes the project definition from this profile. Existing chat sessions and files on disk are not deleted.',
          confirmLabel: 'Delete',
          destructive: true,
          dismissOnConfirm: true,
          onConfirm: () => handleConfirmDeleteProject()
        })
    ]
  })
}

export default {
  id: ID,
  name: 'Profile Projects Sidebar',
  description:
    'Adds a Projects view tab in the sidebar broken down first by Profile, then by Project, and then by Session.',
  register(ctx) {
    installBotChatActivityTracker(ctx)

    // Status dot palette: red = needs action (approval/clarify), yellow = agent
    // working. Upstream paints these amber/accent, so override by class match.
    const dotStyle = document.createElement('style')
    dotStyle.id = `hermes-plugin-${ID}-status-dots`
    dotStyle.textContent = `
      span[role="status"][class*="bg-amber-500"] { background-color: #ef4444 !important; }
      @keyframes hermes-projects-working-spin {
        to { transform: rotate(360deg); }
      }
      /* All live work gets a small yellow spinner, including quiet turns and
         subagents/background jobs. Keep host classes for row-state detection. */
      span[role="status"][class*="bg-(--ui-accent)"],
      span[role="status"][class*="border-(--ui-accent)"],
      span[role="status"][class*="border-(--ui-text-tertiary)"] {
        display: inline-block;
        flex-shrink: 0;
        width: 0.5rem !important;
        height: 0.5rem !important;
        border: 0 !important;
        background-color: transparent !important;
        background-image: conic-gradient(transparent 0deg 60deg, #eab308 300deg 360deg) !important;
        -webkit-mask: radial-gradient(circle closest-side, transparent 50%, #000 55%) !important;
        mask: radial-gradient(circle closest-side, transparent 50%, #000 55%) !important;
        animation: hermes-projects-working-spin 0.8s linear infinite !important;
      }
      :root[data-renderer-animations-paused] span[role="status"][class*="bg-(--ui-accent)"],
      :root[data-renderer-animations-paused] span[role="status"][class*="border-(--ui-accent)"],
      :root[data-renderer-animations-paused] span[role="status"][class*="border-(--ui-text-tertiary)"] {
        animation-play-state: paused !important;
      }
      @media (prefers-reduced-motion: reduce) {
        span[role="status"][class*="bg-(--ui-accent)"],
        span[role="status"][class*="border-(--ui-accent)"],
        span[role="status"][class*="border-(--ui-text-tertiary)"] {
          animation: none !important;
        }
      }
      /* Done sessions: hollow dot. Mask punches out the centre so the ring
         keeps whatever colour the dot already has (project, unread, ...). */
      [data-session-done] span.rounded-full {
        width: 0.375rem !important;
        height: 0.375rem !important;
        -webkit-mask: radial-gradient(circle closest-side, transparent 1.9px, #000 2.1px);
        mask: radial-gradient(circle closest-side, transparent 1.9px, #000 2.1px);
      }
    `
    document.getElementById(dotStyle.id)?.remove()
    document.head.appendChild(dotStyle)
    ctx.onDispose?.(() => dotStyle.remove())

    const prefs = atom({ ...DEFAULT_PREFS, ...ctx.storage.get('prefs', {}) })

    const updatePrefs = patch => {
      const next = { ...prefs.get(), ...patch }
      prefs.set(next)
      ctx.storage.set('prefs', next)
    }

    const invalidateAll = () => {
      void queryClient.invalidateQueries({ queryKey: [ID, 'directory'] })
    }

    const computeAppearanceDigest = () => {
      try {
        const c = window.localStorage.getItem('hermes.desktop.profileColors') || ''
        const v2 = window.localStorage.getItem('hermes.plugin.hermes-bots.bot-meta-v2') || ''
        const v1 = window.localStorage.getItem('hermes.plugin.hermes-bots.bot-meta') || ''
        return `${c.length}:${c}|${v2.length}:${v2.slice(0, 600)}:${v2.slice(-600)}|${v1.length}:${v1.slice(0, 400)}`
      } catch {
        return ''
      }
    }

    $appearanceDigest.set(computeAppearanceDigest())

    installComposerDraftKeeper(ctx)
    installAutoArchiveDone(ctx, prefs, invalidateAll)

    const syncAppearanceChanges = () => {
      const next = computeAppearanceDigest()
      if (next !== $appearanceDigest.get()) {
        $appearanceDigest.set(next)
        invalidateAll()
      }
    }

    const appearanceInterval = window.setInterval(syncAppearanceChanges, 400)
    window.addEventListener('storage', syncAppearanceChanges)
    window.addEventListener('focus', syncAppearanceChanges)
    ctx.onDispose?.(() => {
      window.clearInterval(appearanceInterval)
      window.removeEventListener('storage', syncAppearanceChanges)
      window.removeEventListener('focus', syncAppearanceChanges)
    })

    try {
      const cache = queryClient.getQueryCache?.()
      if (cache && typeof cache.subscribe === 'function') {
        const unsubCache = cache.subscribe(event => {
          const qk = event?.query?.queryKey
          if (Array.isArray(qk) && (qk[0] === 'hermes-bots' || qk[0] === 'profiles')) {
            syncAppearanceChanges()
            $appearanceDigest.set(`${computeAppearanceDigest()}@${Date.now()}`)
            invalidateAll()
          }
        })
        if (typeof unsubCache === 'function') {
          ctx.onDispose?.(unsubCache)
        }
      }
    } catch {
      // Ignore query cache subscription errors
    }

    ctx.onEvent('projects.changed', invalidateAll)
    ctx.onEvent('profiles.changed', () => {
      syncAppearanceChanges()
      invalidateAll()
    })
    ctx.onEvent('sessions.changed', invalidateAll)
    ctx.onEvent('cron.changed', invalidateAll)
    ctx.onEvent('session.created', ev => {
      invalidateAll()
      const pending = $pendingDraftTarget.get()
      if (!pending || Date.now() - pending.armedAt > 600_000) return
      $pendingDraftTarget.set(null)

      const runtimeId = ev?.session_id || host.state.activeSessionId?.get?.()
      const createdCwd = String(ev?.cwd || host.state.cwd?.get?.() || '').trim()
      const desiredCwd = String(pending.cwd || '').trim()

      if (runtimeId && desiredCwd && createdCwd !== desiredCwd) {
        void host
          .request('session.cwd.set', {
            session_id: runtimeId,
            cwd: desiredCwd
          })
          .then(res => {
            const resolved = res?.cwd || desiredCwd
            if (resolved && typeof host.state.cwd?.set === 'function') {
              host.state.cwd.set(resolved)
            }
            invalidateAll()
          })
          .catch(() => null)
      } else if (runtimeId && pending.isHome && createdCwd) {
        void host
          .request('session.cwd.set', {
            session_id: runtimeId,
            cwd: '~'
          })
          .then(() => {
            if (typeof host.state.cwd?.set === 'function') {
              host.state.cwd.set('')
            }
            invalidateAll()
          })
          .catch(() => null)
      }
    })
    ctx.onEvent('message.complete', invalidateAll)

    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const ch = new BroadcastChannel('hermes:sessions')
        ch.addEventListener('message', invalidateAll)
        ctx.onDispose?.(() => ch.close())
      } catch {
        // Ignore
      }
    }

    // Register the "Projects" tab in the left sidebar tab strip alongside SESSIONS | BOTS
    ctx.register({
      id: 'pane',
      area: PANES_AREA || 'panes',
      title: 'Projects',
      data: {
        placement: 'left',
        width: '260px',
        collapsible: true,
        hideOnly: true,
        dock: {
          pane: 'sessions',
          pos: 'center',
          enforce: true
        }
      },
      render: function ProjectsSidebarPaneSlot() {
        return jsx(ProfileProjectsPane, {
          prefsAtom: prefs,
          updatePrefs,
          storage: ctx.storage,
          os: ctx.os
        })
      }
    })

    // Register Command Palette (⌘K) actions
    ctx.registerMany([
      {
        id: 'focus-pane',
        area: PALETTE_AREA,
        data: {
          id: `${ID}.focus`,
          label: 'Projects Sidebar: Focus Projects by Profile View',
          keywords: ['projects', 'profile', 'sidebar', 'workspace', 'tree'],
          run: () => {
            host.revealPane?.(`${ID}:pane`)
          }
        }
      },
      {
        id: 'new-project-cmd',
        area: PALETTE_AREA,
        data: {
          id: `${ID}.new-project`,
          label: 'Projects Sidebar: New Project in Profile…',
          keywords: ['new', 'create', 'project', 'profile', 'workspace'],
          run: () => {
            host.revealPane?.(`${ID}:pane`)
            const prof = normalizeProfile(
              host.state.focusedSessionProfile?.get?.() || host.state.profile?.get?.()
            )
            $openDialogRequest.set({ mode: 'create', profile: prof })
          }
        }
      },
      {
        id: 'focus-keybind',
        area: KEYBINDS_AREA,
        data: {
          id: `${ID}.focus`,
          label: 'Focus Projects by Profile Sidebar',
          category: 'Projects',
          defaults: ['alt+shift+p'],
          run: () => {
            host.revealPane?.(`${ID}:pane`)
          }
        }
      }
    ])

    // Register Settings -> Plugins page
    ctx.registerSettingsPage?.({
      id: 'settings',
      title: 'Profile Projects Sidebar',
      icon: 'folder-library',
      render: function SettingsView() {
        const currentPrefs = useValue(prefs)

        return jsxs(Fragment, {
          children: [
            jsx(ListRow, {
              title: 'Sort projects by',
              description: 'Default ordering of projects inside each profile section.',
              action: jsx(SegmentedControl, {
                value: currentPrefs.projectSort || 'recent',
                onChange: val => updatePrefs({ projectSort: val }),
                options: [
                  { id: 'recent', label: 'Recent Activity' },
                  { id: 'name', label: 'Name' },
                  { id: 'sessions', label: 'Session Count' }
                ]
              })
            }),
            jsx(ListRow, {
              title: 'Preview chats per project',
              description:
                'How many recent chats to show initially when a project is expanded before offering "Show more".',
              action: jsx(SegmentedControl, {
                value: String(currentPrefs.previewLimit || '5'),
                onChange: val => updatePrefs({ previewLimit: val }),
                options: [
                  { id: '3', label: '3' },
                  { id: '5', label: '5' },
                  { id: '10', label: '10' },
                  { id: 'all', label: 'All' }
                ]
              })
            }),
            jsx(ListRow, {
              title: 'Profile avatar frame shape',
              description: 'Corner style for profile avatars on profile section headers.',
              action: jsx(SegmentedControl, {
                value: currentPrefs.shapeStyle || 'rounded',
                onChange: val => updatePrefs({ shapeStyle: val }),
                options: [
                  { id: 'rounded', label: 'Squircle' },
                  { id: 'circle', label: 'Circle' }
                ]
              })
            }),
            jsx(ListRow, {
              title: 'Profile background tint',
              description:
                'Tint each profile section with a translucent background in that profile’s signature color.',
              action: jsx(SegmentedControl, {
                value: currentPrefs.profileTint || 'medium',
                onChange: val => updatePrefs({ profileTint: val }),
                options: [
                  { id: 'off', label: 'Off' },
                  { id: 'subtle', label: 'Subtle' },
                  { id: 'medium', label: 'Medium' },
                  { id: 'strong', label: 'Strong' }
                ]
              })
            }),
            jsx(ToggleRow, {
              label: 'Auto-archive done chats',
              description:
                'Archive chats marked as done once they have been inactive for the chosen amount of time. Pinned, running, and currently open chats are never archived, and nothing is deleted — archived chats can be restored at any time.',
              checked: currentPrefs.autoArchiveDone === true,
              onChange: val => updatePrefs({ autoArchiveDone: val })
            }),
            ...(currentPrefs.autoArchiveDone === true
              ? [
                  jsx(ListRow, {
                    title: 'Archive done chats after',
                    description:
                      'Counted from the latest of the chat’s last activity and when it was marked done.',
                    action: jsx(SegmentedControl, {
                      value: autoArchiveDoneOptionId(autoArchiveDoneDays(currentPrefs)),
                      onChange: val => updatePrefs({ autoArchiveDoneDays: autoArchiveDoneOptionDays(val) }),
                      options: [
                        { id: '4h', label: '4 hours' },
                        { id: '8h', label: '8 hours' },
                        { id: '1', label: '1 day' },
                        { id: '3', label: '3 days' },
                        { id: '7', label: '7 days' },
                        { id: '14', label: '14 days' },
                        { id: '30', label: '30 days' }
                      ]
                    })
                  })
                ]
              : []),
            jsx(ToggleRow, {
              label: 'Collapse finished sessions',
              description:
                'Group projects with two or more finished chats behind a collapsible “Show x finished sessions” row.',
              checked: currentPrefs.collapseFinishedSessions !== false,
              onChange: val => updatePrefs({ collapseFinishedSessions: val })
            }),
            jsx(ToggleRow, {
              label: 'Show auto-discovered repositories',
              description:
                'Include Git repositories that have chat sessions in a profile even if not explicitly added to projects.db.',
              checked: currentPrefs.showAutoProjects !== false,
              onChange: val => updatePrefs({ showAutoProjects: val })
            }),
            jsx(ToggleRow, {
              label: 'Show Home (no-project) bucket',
              description:
                'Include each profile’s Home bucket for chats started outside a project workspace.',
              checked: currentPrefs.showHomeBucket !== false,
              onChange: val => updatePrefs({ showHomeBucket: val })
            }),
            jsx(ToggleRow, {
              label: 'Show Scheduled (cron) bucket',
              description:
                'Display scheduled cron jobs and recent execution runs under each profile.',
              checked: currentPrefs.showScheduledBucket !== false,
              onChange: val => updatePrefs({ showScheduledBucket: val })
            }),
            jsx(ToggleRow, {
              label: 'Hide Scheduled bucket when empty',
              description:
                'Do not display the Scheduled section in profiles that have zero scheduled (cron) tasks.',
              checked: currentPrefs.hideEmptyScheduled === true,
              onChange: val => updatePrefs({ hideEmptyScheduled: val })
            }),
            jsx(ToggleRow, {
              label: 'Show empty explicit projects',
              description:
                'Display explicitly created projects even when they have zero chat sessions.',
              checked: currentPrefs.showEmptyProjects !== false,
              onChange: val => updatePrefs({ showEmptyProjects: val })
            }),
            jsx(ToggleRow, {
              label: 'Show profiles without projects',
              description:
                'Keep profiles visible even when they have no projects yet so you can quickly add projects to them.',
              checked: currentPrefs.showEmptyProfiles !== false,
              onChange: val => updatePrefs({ showEmptyProfiles: val })
            }),
            jsx(ToggleRow, {
              label: 'Show workspace folder paths on project rows',
              description:
                'Display the compact filesystem path (~ /path) beneath each project title.',
              checked: currentPrefs.showPathsOnRows !== false,
              onChange: val => updatePrefs({ showPathsOnRows: val })
            }),
            jsx(ToggleRow, {
              label: 'Show “No chats yet” placeholder',
              description:
                'Display the “No chats yet — start a chat” button inside expanded projects that have no chats.',
              checked: currentPrefs.showEmptyChatsPlaceholder !== false,
              onChange: val => updatePrefs({ showEmptyChatsPlaceholder: val })
            })
          ]
        })
      }
    })
  }
}
