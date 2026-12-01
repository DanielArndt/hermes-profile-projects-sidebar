import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../plugin.js', import.meta.url), 'utf8')
const starKeyConst = "const STARRED_PROJECTS_STORAGE_KEY = 'hermes.plugin.projects-sidebar.starredProjects'"
const starHelpers = source.slice(
  source.indexOf('function projectStarKey('),
  source.indexOf('function readDoneSessions(')
)
const sortSlice = source.slice(
  source.indexOf('function sortProfileProjects('),
  source.indexOf('// ── Dialogs')
)
const rowSlice = source.slice(
  source.indexOf('function ProfileProjectRow('),
  source.indexOf('// ── Profile Section')
)
const sectionSlice = source.slice(
  source.indexOf('function ProfileProjectsSection('),
  source.indexOf('// ── Main Sidebar View Component')
)

function createStorage(initial = {}) {
  const store = new Map(Object.entries(initial))
  return {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    dump: () => Object.fromEntries(store)
  }
}

function makeStarContext(initialStorage = {}) {
  const localStorage = createStorage(initialStorage)
  let atomValue = new Set()
  const $starredProjects = {
    get: () => atomValue,
    set: next => {
      atomValue = next
    }
  }
  const context = {
    STARRED_PROJECTS_STORAGE_KEY: 'hermes.plugin.projects-sidebar.starredProjects',
    normalizeProfile: name => String(name ?? '').trim() || 'default',
    window: { localStorage },
    $starredProjects
  }
  vm.runInNewContext(`${starHelpers}`, context)
  atomValue = context.readStarredProjects()
  return { context, localStorage, $starredProjects }
}

function nodes(node, predicate) {
  if (!node || typeof node !== 'object') return []
  return [
    ...(predicate(node) ? [node] : []),
    ...[node.props?.children].flat(Infinity).flatMap(child => nodes(child, predicate))
  ]
}

const rowIds = tree => nodes(tree, n => n.type === 'ProfileProjectRow').map(n => n.props.project.id)
const toggleButton = tree => nodes(tree, n => n.type === 'button' && 'aria-expanded' in n.props)[0]
const textOf = node =>
  nodes(node, n => n.type === 'span' && typeof n.props.children === 'string')
    .map(n => n.props.children)
    .join('')

function sectionHarness(projects, options = {}) {
  const states = []
  let cursor = 0
  const element = (type, props, key) => ({ type, props, key })
  const props = {
    profGroup: { key: 'personal', displayName: 'Personal', projects },
    allProfiles: [],
    isOpen: true,
    isProjectOpen: () => false,
    prefs: { profileTint: 'off', projectSort: 'name', showScheduledBucket: false },
    ...options
  }
  const context = {
    props,
    STARRED_PROJECTS_STORAGE_KEY: 'hermes.plugin.projects-sidebar.starredProjects',
    normalizeProfile: name => String(name ?? '').trim() || 'default',
    window: { localStorage: createStorage() },
    $starredProjects: { get: () => props.starredProjects || new Set(), set() {} },
    useMemo: fn => fn(),
    useValue: value => (value && typeof value.get === 'function' ? value.get() : value),
    useState: initial => {
      const index = cursor++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      return [
        states[index],
        value => {
          states[index] = typeof value === 'function' ? value(states[index]) : value
        }
      ]
    },
    useSessionDotState: () => ({ dotState: 'idle' }),
    $appearanceDigest: '',
    resolveProfileTintColor: () => null,
    projectRootCwd: p => p.path || '',
    displayPath: value => value,
    cn: (...classes) => classes.filter(Boolean).join(' '),
    jsx: element,
    jsxs: element,
    ...Object.fromEntries(
      [
        'RowButton',
        'ProfileAvatarGraphic',
        'DisclosureCaret',
        'Tip',
        'Button',
        'Codicon',
        'SidebarRowLead',
        'ContextMenu',
        'ContextMenuTrigger',
        'ContextMenuContent',
        'ContextMenuItem',
        'ContextMenuSeparator',
        'ProfileProjectRow'
      ].map(name => [name, name])
    )
  }
  const render = () => {
    cursor = 0
    return vm.runInNewContext(
      `(() => { ${starHelpers}; ${sortSlice}; ${sectionSlice}; return ProfileProjectsSection(props) })()`,
      context
    )
  }
  return { render, props }
}

function projectRowHarness(overrides = {}) {
  const states = []
  let cursor = 0
  let haptics = 0
  const element = (type, props, key) => ({ type, props, key })
  const props = {
    project: { id: 'proj-1', label: 'Project One', sessionCount: 0, previewSessions: [] },
    profileKey: 'personal',
    profileDisplayName: 'Personal',
    allProfiles: [],
    siblingProjects: [],
    isOpen: false,
    onToggleOpen() {},
    isCurrentWorkspace: false,
    prefs: { showPathsOnRows: false, showEmptyChatsPlaceholder: false },
    isStarred: false,
    onToggleStar() {},
    ...overrides
  }
  const context = {
    props,
    $expandedProjectTrees: { get: () => ({}) },
    $composerDrafts: {},
    extractHydratedSessions: () => [],
    haptic: () => haptics++,
    useValue: value => (value && typeof value.get === 'function' ? value.get() : value),
    useState: initial => {
      const index = cursor++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      return [
        states[index],
        value => {
          states[index] = typeof value === 'function' ? value(states[index]) : value
        }
      ]
    },
    useMemo: fn => fn(),
    useEffect() {},
    readDoneSessions: () => new Set(),
    DONE_SESSIONS_EVENT: 'done-changed',
    window: { addEventListener() {}, removeEventListener() {} },
    draftId: () => 'draft',
    NO_PROJECT_ID: '__no_project__',
    projectRootCwd: p => p.path || '',
    displayPath: value => value,
    cn: (...classes) => classes.filter(Boolean).join(' '),
    jsx: element,
    jsxs: element,
    ...Object.fromEntries(
      [
        'Fragment',
        'RowButton',
        'ProjectGlyph',
        'DisclosureCaret',
        'DropdownMenu',
        'DropdownMenuTrigger',
        'DropdownMenuContent',
        'DropdownMenuItem',
        'ContextMenu',
        'ContextMenuTrigger',
        'ContextMenuContent',
        'ContextMenuItem',
        'ContextMenuSeparator',
        'ContextMenuSub',
        'ContextMenuSubTrigger',
        'ContextMenuSubContent',
        'Tip',
        'Button',
        'Codicon',
        'ProjectSessionRow',
        'ProjectDraftRow'
      ].map(name => [name, name])
    )
  }
  const render = () => {
    cursor = 0
    return vm.runInNewContext(
      `(() => { ${rowSlice}; return ProfileProjectRow(props) })()`,
      context
    )
  }
  return { render, props, getHaptics: () => haptics }
}

test('star helpers persist profile-scoped project stars and ignore Home or corrupt storage', () => {
  assert.ok(source.includes(starKeyConst))
  const { context, localStorage, $starredProjects } = makeStarContext({
    'hermes.plugin.projects-sidebar.starredProjects': '{bad-json'
  })
  assert.deepEqual([...context.readStarredProjects()], [])

  const home = { id: '__no_project__', isNoProject: true }
  assert.equal(context.toggleProjectStar('personal', home), false)
  assert.equal(context.isProjectStarred($starredProjects.get(), 'personal', home), false)

  const proj = { id: 'proj-a' }
  assert.equal(context.toggleProjectStar('personal', proj), true)
  assert.equal(context.isProjectStarred($starredProjects.get(), 'personal', proj), true)
  assert.equal(context.isProjectStarred($starredProjects.get(), 'work', proj), false)
  assert.deepEqual(
    JSON.parse(localStorage.dump()['hermes.plugin.projects-sidebar.starredProjects']),
    ['personal::proj-a']
  )

  assert.equal(context.toggleProjectStar('personal', proj), false)
  assert.equal(context.isProjectStarred($starredProjects.get(), 'personal', proj), false)
  assert.deepEqual(
    JSON.parse(localStorage.dump()['hermes.plugin.projects-sidebar.starredProjects']),
    []
  )
})

test('sortProfileProjects keeps starred empty projects even when showEmptyProjects is false', () => {
  const projects = [
    { id: 'home', label: 'Home', isNoProject: true, sessionCount: 0 },
    { id: 'active', label: 'Active', sessionCount: 2 },
    { id: 'empty-starred', label: 'Empty Starred', sessionCount: 0 },
    { id: 'empty-unstarred', label: 'Empty Unstarred', sessionCount: 0 },
    { id: 'auto-starred', label: 'Auto Starred', isAuto: true, sessionCount: 0 }
  ]
  const starred = new Set(['personal::empty-starred', 'personal::auto-starred'])
  const { context } = makeStarContext()
  const sorted = vm.runInNewContext(
    `(() => { ${sortSlice}; return sortProfileProjects(projects, null, prefs, starred, 'personal') })()`,
    {
      ...context,
      projects,
      starred,
      prefs: { showEmptyProjects: false, showAutoProjects: true, projectSort: 'name' }
    }
  )
  assert.deepEqual(
    JSON.parse(JSON.stringify(sorted.map(p => p.id))),
    ['home', 'active', 'empty-starred', 'auto-starred']
  )
})

test('ProfileProjectsSection keeps starred sessionless projects inline and updates on unstar', () => {
  const projects = [
    { id: 'home', label: 'Home', isNoProject: true, sessionCount: 0 },
    { id: 'active', label: 'Active', sessionCount: 1 },
    { id: 'empty-a', label: 'Empty A', sessionCount: 0 },
    { id: 'empty-b', label: 'Empty B', sessionCount: 0 }
  ]
  const view = sectionHarness(projects, {
    starredProjects: new Set(['personal::empty-a'])
  })

  let tree = view.render()
  assert.deepEqual(rowIds(tree), ['home', 'active', 'empty-a'])
  assert.equal(textOf(toggleButton(tree)), 'Show 1 project without sessions')

  const rowA = nodes(tree, n => n.type === 'ProfileProjectRow' && n.props.project.id === 'empty-a')[0]
  assert.equal(rowA.props.isStarred, true)

  // Starring the remaining empty project omits the sessionless disclosure completely
  view.props.starredProjects = new Set(['personal::empty-a', 'personal::empty-b'])
  tree = view.render()
  assert.deepEqual(rowIds(tree), ['home', 'active', 'empty-a', 'empty-b'])
  assert.equal(toggleButton(tree), undefined)

  // Unstarring returns them to the collapsed group
  view.props.starredProjects = new Set()
  tree = view.render()
  assert.deepEqual(rowIds(tree), ['home', 'active'])
  assert.equal(textOf(toggleButton(tree)), 'Show 2 projects without sessions')

  // Even with showEmptyProjects: false, a starred empty project still appears
  view.props.prefs = { ...view.props.prefs, showEmptyProjects: false }
  view.props.starredProjects = new Set(['personal::empty-b'])
  tree = view.render()
  assert.deepEqual(rowIds(tree), ['home', 'active', 'empty-b'])
  assert.equal(toggleButton(tree), undefined)
})

test('ProfileProjectRow renders star indicator and toggles star from menus (omitted for Home)', () => {
  const toggled = []
  const view = projectRowHarness({
    onToggleStar: (profKey, proj) => toggled.push([profKey, proj.id])
  })

  let tree = view.render()
  assert.equal(nodes(tree, n => n.type === 'Codicon' && n.props.name === 'star-full').length, 0)
  const starItems = nodes(tree, n => n.key === 'toggle-star')
  assert.equal(starItems.length, 2) // DropdownMenu + ContextMenu
  assert.equal(textOf(starItems[0]), 'Star project')

  starItems[0].props.onSelect()
  assert.deepEqual(toggled, [['personal', 'proj-1']])
  assert.equal(view.getHaptics(), 1)

  view.props.isStarred = true
  tree = view.render()
  // 1 in headerRow + 1 in DropdownMenu + 1 in ContextMenu
  assert.equal(nodes(tree, n => n.type === 'Codicon' && n.props.name === 'star-full').length, 3)
  assert.equal(textOf(nodes(tree, n => n.key === 'toggle-star')[0]), 'Unstar project')

  view.props.project = { id: '__no_project__', label: 'Home', isNoProject: true, sessionCount: 0 }
  view.props.isStarred = false
  tree = view.render()
  assert.equal(nodes(tree, n => n.key === 'toggle-star').length, 0)
})
