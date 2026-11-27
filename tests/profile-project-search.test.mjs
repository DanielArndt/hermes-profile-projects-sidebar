import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../plugin.js', import.meta.url), 'utf8')
const sortAndFilter = source.slice(
  source.indexOf('function sortProfileProjects('),
  source.indexOf('// ── Dialogs')
)
const dialogSlice = source.slice(
  source.indexOf('function ProjectSearchDialog('),
  source.indexOf('// ── Session Row inside a Project')
)
const sectionSlice = source.slice(
  source.indexOf('function ProfileProjectsSection('),
  source.indexOf('// ── Main Sidebar View Component')
)

function nodes(node, predicate) {
  if (!node || typeof node !== 'object') return []
  return [
    ...(predicate(node) ? [node] : []),
    ...[node.props?.children].flat(Infinity).flatMap(child => nodes(child, predicate))
  ]
}

function renderSection(projects, overrides = {}) {
  const states = []
  let cursor = 0
  const element = (type, props, key) => ({ type, props, key })
  const props = {
    profGroup: { key: 'personal', displayName: 'Personal', projects },
    allProfiles: [],
    isOpen: true,
    isProjectOpen: () => false,
    prefs: { profileTint: 'off', projectSort: 'name', showScheduledBucket: false },
    ...overrides
  }
  const context = {
    props,
    useMemo: fn => fn(),
    useValue: value => value,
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
  return vm.runInNewContext(
    `(() => { ${sortAndFilter}; ${sectionSlice}; return ProfileProjectsSection(props) })()`,
    context
  )
}

function dialogHarness(profileGroup, overrides = {}) {
  const states = []
  let cursor = 0
  const effects = []
  const started = []
  let closed = 0
  const element = (type, props, key) => ({ type, props, key })
  const props = {
    profileGroup,
    onClose: () => {
      closed += 1
    },
    onStartChatInProject: (profKey, project, draftOnly) => {
      started.push({ profKey, projectId: project.id, draftOnly })
    },
    prefs: { projectSort: 'name', showEmptyProjects: false },
    assetUrl: null,
    ...overrides
  }
  const context = {
    props,
    useMemo: fn => fn(),
    useRef: initial => ({ current: initial }),
    useEffect: fn => {
      effects.push(fn)
    },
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
    haptic: () => {},
    projectRootCwd: p => p.path || '',
    displayPath: value => String(value || '').replace('/home/dan', '~'),
    cn: (...classes) => classes.filter(Boolean).join(' '),
    jsx: element,
    jsxs: element,
    ...Object.fromEntries(
      [
        'Dialog',
        'DialogContent',
        'DialogHeader',
        'DialogTitle',
        'DialogDescription',
        'ProfileAvatarGraphic',
        'SearchField',
        'ProjectGlyph',
        'Codicon'
      ].map(name => [name, name])
    )
  }
  const render = () => {
    cursor = 0
    return vm.runInNewContext(
      `(() => { ${sortAndFilter}; ${dialogSlice}; return ProjectSearchDialog(props) })()`,
      context
    )
  }
  return { render, started, getClosed: () => closed, props }
}

const sampleProjects = [
  { id: 'home', label: 'Home', isNoProject: true, sessionCount: 1 },
  { id: 'p_alpha', label: 'Alpha API', path: '/home/dan/code/alpha', sessionCount: 3 },
  { id: 'p_beta', label: 'Beta Web', path: '/home/dan/work/beta', sessionCount: 0 }
]

test('profile header renders a search button that triggers onSearchProjectInProfile without toggling', () => {
  const searched = []
  let toggled = 0
  const tree = renderSection(sampleProjects, {
    onToggleOpen: () => {
      toggled += 1
    },
    onSearchProjectInProfile: key => {
      searched.push(key)
    }
  })

  const searchBtn = nodes(
    tree,
    n => n.type === 'Button' && n.props?.['aria-label'] === 'Search projects in Personal'
  )[0]
  assert.ok(searchBtn, 'expected search button in profile header')

  let stopped = 0
  searchBtn.props.onClick({
    stopPropagation: () => {
      stopped += 1
    }
  })
  assert.equal(stopped, 1)
  assert.equal(toggled, 0)
  assert.deepEqual(searched, ['personal'])
})

test('filterProfileProjectsForPicker includes empty projects and matches by name or path', () => {
  const fn = vm.runInNewContext(
    `(() => {
      const projectRootCwd = p => p.path || '';
      const displayPath = v => String(v || '').replace('/home/dan', '~');
      ${sortAndFilter};
      return filterProfileProjectsForPicker;
    })()`
  )

  const all = fn(sampleProjects, null, { projectSort: 'name', showEmptyProjects: false }, '')
  assert.deepEqual(
    JSON.parse(JSON.stringify(all.map(p => p.id))),
    ['home', 'p_alpha', 'p_beta']
  )

  const byPath = fn(sampleProjects, null, { projectSort: 'name', showEmptyProjects: false }, '~/work/beta')
  assert.deepEqual(
    JSON.parse(JSON.stringify(byPath.map(p => p.id))),
    ['p_beta']
  )

  const byName = fn(sampleProjects, null, { projectSort: 'name', showEmptyProjects: false }, 'alpha')
  assert.deepEqual(
    JSON.parse(JSON.stringify(byName.map(p => p.id))),
    ['p_alpha']
  )
})

test('ProjectSearchDialog filters, navigates with keyboard, and starts a new session in the chosen project', () => {
  const view = dialogHarness({
    key: 'personal',
    displayName: 'Personal',
    activeId: null,
    projects: sampleProjects
  })

  let tree = view.render()
  let options = nodes(tree, n => n.type === 'button' && n.props?.role === 'option')
  assert.equal(options.length, 3)
  assert.equal(options[0].props['aria-selected'], true)

  const searchInput = nodes(tree, n => n.type === 'SearchField')[0]
  assert.ok(searchInput)

  // ArrowDown moves selection to p_alpha, Enter starts a new session there and closes dialog
  searchInput.props.onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  tree = view.render()
  options = nodes(tree, n => n.type === 'button' && n.props?.role === 'option')
  assert.equal(options[1].props['aria-selected'], true)

  nodes(tree, n => n.type === 'SearchField')[0].props.onKeyDown({
    key: 'Enter',
    preventDefault() {}
  })
  assert.deepEqual(view.started, [{ profKey: 'personal', projectId: 'p_alpha', draftOnly: false }])
  assert.equal(view.getClosed(), 1)

  // Typing filters to Beta Web and clicking starts a session in p_beta
  nodes(tree, n => n.type === 'SearchField')[0].props.onChange('beta')
  tree = view.render()
  options = nodes(tree, n => n.type === 'button' && n.props?.role === 'option')
  assert.equal(options.length, 1)
  options[0].props.onClick()
  assert.deepEqual(view.started[1], { profKey: 'personal', projectId: 'p_beta', draftOnly: false })
  assert.equal(view.getClosed(), 2)

  // Unmatched query shows empty state
  nodes(tree, n => n.type === 'SearchField')[0].props.onChange('nonexistent')
  tree = view.render()
  options = nodes(tree, n => n.type === 'button' && n.props?.role === 'option')
  assert.equal(options.length, 0)
  const emptyMsg = nodes(tree, n => n.type === 'div' && typeof n.props?.children === 'string' && n.props.children.includes('No projects matching'))[0]
  assert.ok(emptyMsg)
})
