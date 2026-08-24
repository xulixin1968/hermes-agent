import { atom } from 'nanostores'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HermesConnection } from '@/global'
import type { ProfileInfo } from '@/types/hermes'

// Keep profile.ts's side-effecting imports inert: the gateway socket layer and
// the REST query client must not run for real in a unit test.
const ensureGatewayForProfile = vi.fn(async () => undefined)
const ensureGatewayForAgent = vi.fn(async () => undefined)
const openGatewayForProfile = vi.fn(async (_profile: string) => undefined)
const $gateway = atom<unknown>({ id: 'live-socket' })
const resetStarmapGraph = vi.fn()

vi.mock('@/store/gateway', () => ({ $gateway, ensureGatewayForAgent, ensureGatewayForProfile, openGatewayForProfile }))
vi.mock('@/hermes', () => ({
  getProfiles: vi.fn(async () => ({ profiles: [] })),
  setApiRequestProfile: vi.fn()
}))
vi.mock('@/lib/query-client', () => ({ invalidateProfileScopedQueries: vi.fn() }))
vi.mock('@/store/starmap', () => ({ resetStarmapGraph }))

const {
  $activeGatewayProfile,
  $profileGroupColors,
  $profileGroups,
  $profileGroupOrder,
  $profiles,
  ensureGatewayProfile,
  groupProfiles,
  invalidateProfileListFetches,
  prewarmProfileBackend,
  refreshProfiles,
  renameProfileGroup,
  setProfileGroup,
  setProfileGroupColor,
  setProfileGroupOrder,
  UNGROUPED_GROUP
} = await import('./profile')

const { $connection } = await import('./session')
const { invalidateProfileScopedQueries } = await import('@/lib/query-client')
const { getProfiles } = await import('@/hermes')

const profile = (name: string, isDefault = false): ProfileInfo => ({
  has_env: false,
  is_default: isDefault,
  model: null,
  name,
  path: `/tmp/hermes/${name}`,
  provider: null,
  skill_count: 0
})

const remoteConn = (over: Partial<HermesConnection> = {}): HermesConnection =>
  ({ baseUrl: 'https://hermes-roy.tail.ts.net', mode: 'remote', profile: 'vps-remote', ...over }) as HermesConnection

const localConn = (over: Partial<HermesConnection> = {}): HermesConnection =>
  ({ baseUrl: '', mode: 'local', profile: 'default', ...over }) as HermesConnection

const getConnection = vi.fn<(profile?: string | null) => Promise<HermesConnection>>()

beforeEach(() => {
  getConnection.mockReset()
  ensureGatewayForProfile.mockClear()
  openGatewayForProfile.mockClear()
  $gateway.set({ id: 'live-socket' })
  $activeGatewayProfile.set('default')
  $connection.set(localConn())
  $profiles.set([])
  vi.stubGlobal('window', { hermesDesktop: { getConnection } })
  vi.mocked(invalidateProfileScopedQueries).mockClear()
  resetStarmapGraph.mockClear()
})

afterEach(() => {
  vi.unstubAllGlobals()
  $connection.set(null)
})

describe('ensureGatewayProfile → $connection sync (#46651)', () => {
  it('refreshes $connection to the remote descriptor when activating a remote pool profile', async () => {
    // Regression: the primary window backend is local, so $connection.mode is
    // "local". Activating the remote profile must flip it to "remote" — without
    // this, image attach uses path-based image.attach against the remote
    // gateway ("image not found: C:\\…") instead of image.attach_bytes.
    getConnection.mockResolvedValue(remoteConn())

    await ensureGatewayProfile('vps-remote')

    expect(ensureGatewayForProfile).toHaveBeenCalledWith('vps-remote')
    expect(getConnection).toHaveBeenCalledWith('vps-remote')
    expect($connection.get()?.mode).toBe('remote')
    expect($connection.get()?.profile).toBe('vps-remote')
  })

  it('resyncs $connection back to local when returning to the default profile', async () => {
    $activeGatewayProfile.set('vps-remote')
    $connection.set(remoteConn())
    getConnection.mockResolvedValue(localConn())

    await ensureGatewayProfile('default')

    expect(getConnection).toHaveBeenCalledWith('default')
    expect($connection.get()?.mode).toBe('local')
  })

  it('leaves the prior connection intact when the descriptor fetch fails', async () => {
    getConnection.mockRejectedValue(new Error('backend unreachable'))

    await ensureGatewayProfile('vps-remote')

    // Best-effort: boot/reconnect resyncs later; we must not null it out here.
    expect($connection.get()?.mode).toBe('local')
  })

  it('does not churn $connection when the target is already the active profile', async () => {
    $activeGatewayProfile.set('vps-remote')
    $connection.set(remoteConn())

    await ensureGatewayProfile('vps-remote')

    expect(getConnection).not.toHaveBeenCalled()
    expect(ensureGatewayForProfile).not.toHaveBeenCalled()
    expect($connection.get()?.mode).toBe('remote')
  })
})

describe('profile-scoped cache invalidation', () => {
  it('drops the memory graph cache when the active gateway profile changes', () => {
    $activeGatewayProfile.set('coder')

    expect(invalidateProfileScopedQueries).toHaveBeenCalled()
    expect(resetStarmapGraph).toHaveBeenCalledTimes(1)
  })
})

describe('prewarmProfileBackend (hover-intent pool spawn)', () => {
  it('opens the gateway (spawn + connect, no activation) for a non-active profile', () => {
    prewarmProfileBackend('warm-basic')

    expect(openGatewayForProfile).toHaveBeenCalledWith('warm-basic')
    // Pre-warm must never activate — that's the click's job.
    expect(ensureGatewayForProfile).not.toHaveBeenCalled()
  })

  it('skips the profile the gateway is already on', () => {
    $activeGatewayProfile.set('warm-active')

    prewarmProfileBackend('warm-active')

    expect(openGatewayForProfile).not.toHaveBeenCalled()
  })

  it('throttles repeat pre-warms for the same profile within the interval', () => {
    prewarmProfileBackend('warm-throttle-a')
    prewarmProfileBackend('warm-throttle-a')
    prewarmProfileBackend('warm-throttle-b')

    const calls = openGatewayForProfile.mock.calls.map(([name]) => name)
    expect(calls.filter(name => name === 'warm-throttle-a')).toHaveLength(1)
    expect(calls.filter(name => name === 'warm-throttle-b')).toHaveLength(1)
  })

  it('swallows spawn failures — error UX belongs to the real switch', () => {
    openGatewayForProfile.mockRejectedValueOnce(new Error('spawn failed'))

    expect(() => prewarmProfileBackend('warm-failing')).not.toThrow()
  })
})

describe('refreshProfiles shared rail list (#49289)', () => {
  it('removes a deleted profile from the shared $profiles cache after Manage Profiles refreshes', async () => {
    $profiles.set([profile('default', true), profile('test1')])
    vi.mocked(getProfiles).mockResolvedValueOnce({ profiles: [profile('default', true)] })

    await refreshProfiles()

    expect($profiles.get().map(profile => profile.name)).toEqual(['default'])
  })

  it('leaves the shared $profiles cache intact when the refresh fails', async () => {
    $profiles.set([profile('default', true), profile('test1')])
    vi.mocked(getProfiles).mockRejectedValueOnce(new Error('backend unavailable'))

    await expect(refreshProfiles()).rejects.toThrow('backend unavailable')

    expect($profiles.get().map(profile => profile.name)).toEqual(['default', 'test1'])
  })
})

describe('stale profile-list fetches across a backend switch (#85731)', () => {
  it('a late response from the previous backend cannot clobber the new backend list', async () => {
    // The disappearing-rail mechanism: /api/profiles is in flight against
    // backend A when the user applies a different remote/Cloud connection.
    // The soft re-home fetches backend B's list, then A's late (often empty /
    // default-only) response lands LAST and collapses the rail.
    let resolveOld: (value: { profiles: ProfileInfo[] }) => void = () => undefined
    vi.mocked(getProfiles).mockImplementationOnce(() => new Promise(resolve => (resolveOld = resolve)))

    const oldFetch = refreshProfiles() // in flight against backend A

    // Connection apply → soft re-home strands in-flight fetches...
    invalidateProfileListFetches()

    // ...and the new backend's list arrives.
    vi.mocked(getProfiles).mockResolvedValueOnce({
      profiles: [profile('default', true), profile('eric'), profile('coder')]
    })
    await refreshProfiles()
    expect($profiles.get().map(profile => profile.name)).toEqual(['default', 'eric', 'coder'])

    // Backend A's stale response finally lands: it must NOT overwrite $profiles.
    resolveOld({ profiles: [profile('default', true)] })
    await oldFetch

    expect($profiles.get().map(profile => profile.name)).toEqual(['default', 'eric', 'coder'])
  })

  it('a normal refresh still writes the cache after prior invalidations', async () => {
    invalidateProfileListFetches()
    vi.mocked(getProfiles).mockResolvedValueOnce({ profiles: [profile('default', true), profile('solo')] })

    await refreshProfiles()

    expect($profiles.get().map(profile => profile.name)).toEqual(['default', 'solo'])
  })

  it('strands in-flight fetches when the active gateway profile swaps backends', async () => {
    // Sibling site of the same class: a live profile swap moves /api/profiles
    // routing to another backend mid-fetch. The $activeGatewayProfile
    // subscriber must bump the epoch exactly like the connection-apply wipe.
    let resolveOld: (value: { profiles: ProfileInfo[] }) => void = () => undefined
    vi.mocked(getProfiles).mockImplementationOnce(() => new Promise(resolve => (resolveOld = resolve)))

    const oldFetch = refreshProfiles() // in flight against the old profile's backend

    $activeGatewayProfile.set('coder') // swap → subscriber invalidates

    vi.mocked(getProfiles).mockResolvedValueOnce({
      profiles: [profile('default', true), profile('coder')]
    })
    await refreshProfiles()

    resolveOld({ profiles: [] })
    await oldFetch

    expect($profiles.get().map(profile => profile.name)).toEqual(['default', 'coder'])
  })
})

describe('groupProfiles (rail grouping)', () => {
  beforeEach(() => {
    $profileGroups.set({})
    $profileGroupOrder.set([])
  })

  const items = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'].map(name => profile(name))

  it('partitions profiles by their group assignment', () => {
    $profileGroups.set({ alpha: 'Team A', 'beta': 'Team A', 'gamma': 'Team B', 'delta': 'Team B' })

    const grouped = groupProfiles(items, $profileGroups.get(), [])

    expect(grouped).toEqual([
      { name: 'Team A', profiles: [profile('alpha'), profile('beta')] },
      { name: 'Team B', profiles: [profile('gamma'), profile('delta')] },
      { name: UNGROUPED_GROUP, profiles: [profile('epsilon')] }
    ])
  })

  it('orders groups by $profileGroupOrder, then first appearance, with ungrouped last', () => {
    $profileGroups.set({ alpha: 'A', 'beta': 'B', 'gamma': 'C' })
    setProfileGroupOrder(['C', 'A'])

    const grouped = groupProfiles(items, $profileGroups.get(), $profileGroupOrder.get())

    expect(grouped.map(group => group.name)).toEqual(['C', 'A', 'B', UNGROUPED_GROUP])
  })

  it('keeps per-group profile order stable for unknown groups (first-seen)', () => {
    $profileGroups.set({ 'gamma': 'Team B', 'delta': 'Team B', alpha: 'X' })

    const grouped = groupProfiles(items, $profileGroups.get(), [])

    expect(grouped.find(group => group.name === 'Team B')?.profiles.map(item => item.name)).toEqual(['gamma', 'delta'])
  })

  it('renders the ungrouped tail only when ungrouped profiles exist', () => {
    $profileGroups.set({ alpha: 'X' })

    const grouped = groupProfiles([profile('alpha'), profile('beta')], $profileGroups.get(), [])

    expect(grouped).toEqual([
      { name: 'X', profiles: [profile('alpha')] },
      { name: UNGROUPED_GROUP, profiles: [profile('beta')] }
    ])

    const allGrouped = groupProfiles([profile('alpha')], $profileGroups.get(), [])
    expect(allGrouped).toEqual([{ name: 'X', profiles: [profile('alpha')] }])
  })

  it('setProfileGroup assigns and clears a profile group', () => {
    setProfileGroup('alpha', 'Work')

    expect($profileGroups.get()).toEqual({ alpha: 'Work' })

    setProfileGroup('alpha', null)

    expect($profileGroups.get()).toEqual({})
  })

  it('setProfileGroup trims whitespace-only assignments into a clear', () => {
    setProfileGroup('alpha', '  ')

    expect($profileGroups.get()).toEqual({})
  })

  it('renameProfileGroup renames across every member and keeps rail position', () => {
    $profileGroups.set({ alpha: 'A', 'beta': 'A', 'gamma': 'B' })
    setProfileGroupOrder(['A', 'B'])

    renameProfileGroup('A', 'Team A')

    expect($profileGroups.get()).toEqual({ alpha: 'Team A', 'beta': 'Team A', 'gamma': 'B' })
    expect($profileGroupOrder.get()).toEqual(['Team A', 'B'])
  })

  it('renameProfileGroup merges into an existing target group', () => {
    $profileGroups.set({ alpha: 'A', 'beta': 'B', 'gamma': 'B' })
    setProfileGroupOrder(['A', 'B'])

    renameProfileGroup('A', 'B')

    expect($profileGroups.get()).toEqual({ alpha: 'B', 'beta': 'B', 'gamma': 'B' })
    // The target's position wins; the renamed-away slot is dropped.
    expect($profileGroupOrder.get()).toEqual(['B'])
  })

  it('setProfileGroupColor assigns and clears a group color', () => {
    setProfileGroupColor('Team A', '#ff8800')

    expect($profileGroupColors.get()).toEqual({ 'Team A': '#ff8800' })

    setProfileGroupColor('Team A', null)

    expect($profileGroupColors.get()).toEqual({})
  })
})
