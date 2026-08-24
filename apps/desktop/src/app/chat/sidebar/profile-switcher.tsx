import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  KeyboardSensor,
  type Modifier,
  PointerSensor,
  useSensor,
  useSensors
} from '@dnd-kit/core'
import {
  arrayMove,
  horizontalListSortingStrategy,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { useStore } from '@nanostores/react'
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'

import { CodeEditor } from '@/components/chat/code-editor'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { ColorSwatches } from '@/components/ui/color-swatches'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { ProfileGlyph } from '@/components/ui/profile-glyph'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tip, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { getProfileSoul, updateProfileSoul } from '@/hermes'
import { useI18n } from '@/i18n'
import { triggerHaptic } from '@/lib/haptics'
import { PROFILE_SWATCHES, profileColorSoft, resolveProfileColor } from '@/lib/profile-color'
import {
  REORDER_DRAG_TRANSITION_CSS,
  REORDER_RAIL_TRANSITION,
  reorderCommitHaptic,
  reorderStepHaptic
} from '@/lib/reorder'
import { cn } from '@/lib/utils'
import { $hasMultipleConnections } from '@/store/connections'
import { notify, notifyError } from '@/store/notifications'
import {
  $activeGatewayProfile,
  $profileColors,
  $profileCreateRequest,
  $profileGroupColors,
  $profileGroupOrder,
  $profileGroups,
  $profileOrder,
  $profiles,
  $profileScope,
  ALL_PROFILES,
  groupProfiles,
  normalizeProfileKey,
  profileLabel,
  refreshActiveProfile,
  renameProfileGroup,
  selectProfile,
  setProfileColor,
  setProfileGroup,
  setProfileGroupColor,
  setProfileOrder,
  setShowAllProfiles,
  sortByProfileOrder,
  UNGROUPED_GROUP
} from '@/store/profile'
import {
  $profileRemoteOverrides,
  openRemoteOverrideDialog,
  refreshProfileRemoteOverrides
} from '@/store/profile-remote-override'
import { runExportProfileFlow, runImportProfileFlow } from '@/store/profile-share'
import type { ProfileInfo } from '@/types/hermes'

import { CreateProfileDialog } from '../../profiles/create-profile-dialog'
import { DeleteProfileDialog } from '../../profiles/delete-profile-dialog'
import { RenameProfileDialog } from '../../profiles/rename-profile-dialog'
import { PROFILES_ROUTE, SETTINGS_ROUTE } from '../../routes'

import { ProfileRemoteOverrideDialog } from './profile-remote-override-dialog'
import { useProfilePrewarm } from './use-profile-prewarm'
import { useProfileRailRefreshOnActive } from './use-profile-rail-refresh-on-active'

const RAIL_GAP = 4 // px — matches gap-1 between squares.

// Past this many profiles the strip of colored squares stops scaling (tiny
// drag targets, endless horizontal scroll), so the rail collapses to a compact
// menu. Drag-reorder and long-press-recolor live only on the squares path.
const PROFILE_DROPDOWN_THRESHOLD = 13

// Neighbors reflow on RAIL_TRANSITION; the dragged square glides between
// snapped cells on the snappier DRAG_TRANSITION. Both come from the SHARED
// reorder primitive (lib/reorder.ts) so every reorder strip feels identical.
const RAIL_TRANSITION = REORDER_RAIL_TRANSITION
const DRAG_TRANSITION = REORDER_DRAG_TRANSITION_CSS

// The rail is a single horizontal strip of fixed cells. Pin drags to the x-axis
// (no cross-axis scrollbar), snap to whole cells so a square steps slot-to-slot
// instead of gliding, and clamp to the occupied strip so it can't float past the
// last profile onto the "+".
const stepThroughCells: Modifier = ({ containerNodeRect, draggingNodeRect, transform }) => {
  if (!draggingNodeRect || !containerNodeRect) {
    return { ...transform, y: 0 }
  }

  const pitch = draggingNodeRect.width + RAIL_GAP
  const minX = containerNodeRect.left - draggingNodeRect.left
  const maxX = containerNodeRect.right - draggingNodeRect.right
  const snapped = Math.round(transform.x / pitch) * pitch

  return { ...transform, x: Math.min(maxX, Math.max(minX, snapped)), y: 0 }
}

// Arc-Spaces-style profile rail at the sidebar foot: a default↔all toggle pinned
// left, the colored named profiles scrolling between, and Manage pinned right.
// The active profile pops in its own color — the "where am I" cue. Gateway
// identity lives in the statusbar, so this strip remains entirely available to
// profiles regardless of how many backends are registered.
export function ProfileRail() {
  const { t } = useI18n()
  const p = t.profiles
  const profiles = useStore($profiles)
  const scope = useStore($profileScope)
  const gatewayProfile = useStore($activeGatewayProfile)
  const order = useStore($profileOrder)
  const colors = useStore($profileColors)
  const remoteOverrides = useStore($profileRemoteOverrides)
  const multipleConnections = useStore($hasMultipleConnections)
  const groups = useStore($profileGroups)
  const groupOrder = useStore($profileGroupOrder)
  const groupColors = useStore($profileGroupColors)
  const navigate = useNavigate()

  const [createOpen, setCreateOpen] = useState(false)
  const [pendingRename, setPendingRename] = useState<null | ProfileInfo>(null)
  const [pendingDelete, setPendingDelete] = useState<null | ProfileInfo>(null)
  const [pendingGroup, setPendingGroup] = useState<null | ProfileInfo>(null)
  const [pendingGroupRename, setPendingGroupRename] = useState<null | string>(null)
  const [pendingSoul, setPendingSoul] = useState<null | string>(null)
  // Accordion: which group's squares are visible right now (null = all
  // collapsed to pills). Pure window presentation — deliberately not persisted.
  const [expandedGroup, setExpandedGroup] = useState<null | string>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  // Too many profiles for the square strip → collapse to the select. Declared
  // ahead of the wheel effect, which re-binds when the strip mounts/unmounts.
  const condensed = profiles.length > PROFILE_DROPDOWN_THRESHOLD

  // A plain mouse wheel only emits deltaY; map it to horizontal scroll so the
  // rail is navigable without a trackpad. Trackpad x-scroll (deltaX) passes
  // through. Native + non-passive so we can preventDefault and not bleed the
  // gesture into the sessions list above.
  useEffect(() => {
    const el = scrollRef.current

    if (!el) {
      return
    }

    const onWheel = (event: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {
        return
      }

      el.scrollLeft += event.deltaY
      event.preventDefault()
    }

    el.addEventListener('wheel', onWheel, { passive: false })

    return () => el.removeEventListener('wheel', onWheel)
    // `condensed` swaps the strip out for the dropdown (ref goes null/back).
  }, [condensed])

  const isAll = scope === ALL_PROFILES
  const activeKey = normalizeProfileKey(gatewayProfile)
  const defaultProfile = profiles.find(profile => profile.is_default)
  const onDefault = !isAll && activeKey === 'default'

  const named = sortByProfileOrder(
    profiles.filter(profile => !profile.is_default),
    order
  )

  const grouped = groupProfiles(named, groups, groupOrder)

  // Grouping is opt-in: with no group assignments, keep the classic flat square
  // strip (drag-sort, long-press recolor, per-square menu). Once any profile is
  // grouped, collapse to labelled pills that expand vertically.
  const hasAnyGroups = grouped.some(group => group.name !== UNGROUPED_GROUP)

  const multiProfile = profiles.length > 1

  // distance constraint: a small drag reorders, a tap still selects the profile.
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  )

  // Tick a haptic each time the drag crosses into a new cell, and a satisfying
  // confirm on a committed reorder.
  const lastOverRef = useRef<string | null>(null)

  const handleDragStart = ({ active }: DragStartEvent) => {
    lastOverRef.current = String(active.id)
  }

  const handleDragOver = ({ over }: DragOverEvent) => {
    const id = over ? String(over.id) : null

    if (id && id !== lastOverRef.current) {
      lastOverRef.current = id
      reorderStepHaptic()
    }
  }

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    lastOverRef.current = null

    if (!over || active.id === over.id) {
      return
    }

    // Accordion mode: only the expanded group's squares are droppable, so a
    // drag is always within one group. Cross-group moves go through the
    // right-click "Group…" dialog instead.
    const ids = named.map(profile => profile.name)
    const from = ids.indexOf(String(active.id))
    const to = ids.indexOf(String(over.id))

    if (from >= 0 && to >= 0) {
      setProfileOrder(arrayMove(ids, from, to))
      reorderCommitHaptic()
    }
  }

  // Re-pull the running profile + list on mount, and again whenever the window
  // regains focus/visibility -- a profile created, deleted, or renamed by
  // another surface (Manage Profiles, another window, the CLI) leaves this
  // rail's cached $profiles stale until something re-fetches it. See
  // use-profile-rail-refresh-on-active.ts for the extracted (and tested)
  // wiring.
  useProfileRailRefreshOnActive()

  // Which profiles carry a per-profile remote override (connection.json
  // profiles.<name>) — refreshed whenever the profile list changes so the
  // rail's "remote" badge tracks create/rename/override edits.
  const profileNames = profiles.map(profile => profile.name)
  const profileNamesKey = profileNames.join('\u0000')

  useEffect(() => {
    void refreshProfileRemoteOverrides(profileNamesKey ? profileNamesKey.split('\u0000') : [])
  }, [profileNamesKey])

  // Open the create dialog when the `profile.create` hotkey fires (the dialog
  // state lives here, so the global keybind bumps a request atom we watch).
  const createRequest = useStore($profileCreateRequest)
  const lastCreateRef = useRef(createRequest)

  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    if (createRequest === lastCreateRef.current) {
      return
    }

    lastCreateRef.current = createRequest
    setCreateOpen(true)
  }, [createRequest])

  return (
    <div aria-label={p.title} className="flex min-w-0 items-center gap-0.5" data-slot="profile-rail" role="group">
      {/* One button toggles default ↔ all: home face when scoped to a profile,
          layers face when showing everything. Pinned left like Manage is right.
          Hidden until a second profile exists. */}
      {multiProfile &&
        (defaultProfile ? (
          // On default → toggle to all. Anywhere else (all view or a named
          // profile) → return to default. So leaving a profile never lands on all.
          <ProfilePill
            active={isAll || onDefault}
            glyph={isAll ? 'layers' : 'home'}
            label={onDefault ? p.showAllProfiles : p.switchToProfile(profileLabel(defaultProfile))}
            onSelect={() => (onDefault ? setShowAllProfiles(true) : selectProfile(defaultProfile.name))}
          />
        ) : (
          <ProfilePill active={isAll} glyph="layers" label={p.allProfiles} onSelect={() => setShowAllProfiles(true)} />
        ))}

      {/* Single-profile: the active default's home icon next to the create +. */}
      {!multiProfile && defaultProfile && (
        <ProfilePill
          active
          glyph="home"
          label={profileLabel(defaultProfile)}
          onSelect={() => selectProfile(defaultProfile.name)}
        />
      )}

      {condensed ? (
        // Condensed path: one compact dropdown instead of N squares. No drag
        // reorder, no long-press recolor, no per-square context menu — Manage
        // covers rename/delete at this scale.
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <ProfileDropdown
            activeKey={isAll ? null : activeKey}
            colors={colors}
            groupOrder={groupOrder}
            groups={groups}
            onCreate={() => setCreateOpen(true)}
            onImport={() => void runImportProfileFlow()}
            onSelect={selectProfile}
            profiles={named}
          />
        </div>
      ) : (
        <div
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          ref={scrollRef}
        >
          {multiProfile && (
            <DndContext
              collisionDetection={closestCenter}
              modifiers={[stepThroughCells]}
              onDragEnd={handleDragEnd}
              onDragOver={handleDragOver}
              onDragStart={handleDragStart}
              sensors={sensors}
            >
              {hasAnyGroups ? (
                grouped.map(group => {
                  const displayName = group.name === UNGROUPED_GROUP ? p.groupUngrouped : group.name
                  const groupActive = !isAll && group.profiles.some(profile => normalizeProfileKey(profile.name) === activeKey)

                  return (
                    <GroupPill
                      active={groupActive}
                      activeKey={activeKey}
                      color={resolveProfileColor(group.name, groupColors)}
                      colors={colors}
                      count={group.profiles.length}
                      key={group.name}
                      label={displayName}
                      onOpenChange={next => setExpandedGroup(next ? group.name : null)}
                      onProfileConnectRemote={openRemoteOverrideDialog}
                      onProfileDelete={setPendingDelete}
                      onProfileEditSoul={profile => setPendingSoul(profile.name)}
                      onProfileGroup={setPendingGroup}
                      onProfileRecolor={(name, color) => setProfileColor(name, color)}
                      onProfileRename={setPendingRename}
                      onRecolor={color => setProfileGroupColor(group.name, color)}
                      onRename={() => setPendingGroupRename(group.name)}
                      onSelectProfile={selectProfile}
                      open={expandedGroup === group.name}
                      profileRemoteHost={name => remoteOverrides[normalizeProfileKey(name)]?.host ?? null}
                      profiles={group.profiles}
                    />
                  )
                })
              ) : (
                <SortableContext items={named.map(profile => profile.name)} strategy={horizontalListSortingStrategy}>
                  {/* relative → the strip is the dragged square's offsetParent, so the
                      clamp modifier bounds drags to the occupied cells (not the +). */}
                  <div className="relative flex items-center gap-1">
                    {named.map(profile => (
                      <ProfileSquare
                        active={!isAll && normalizeProfileKey(profile.name) === activeKey}
                        color={resolveProfileColor(profile.name, colors)}
                        key={profile.name}
                        label={profileLabel(profile)}
                        onConnectRemote={() => openRemoteOverrideDialog(profile.name)}
                        onDelete={() => setPendingDelete(profile)}
                        onEditSoul={() => setPendingSoul(profile.name)}
                        onGroup={() => setPendingGroup(profile)}
                        onRecolor={color => setProfileColor(profile.name, color)}
                        onRename={() => setPendingRename(profile)}
                        onSelect={() => selectProfile(profile.name)}
                        remoteHost={remoteOverrides[normalizeProfileKey(profile.name)]?.host ?? null}
                      />
                    ))}
                  </div>
                </SortableContext>
              )}
            </DndContext>
          )}

          <AddProfileButton label={p.newProfile} onClick={() => setCreateOpen(true)} />
          <ImportProfileButton label={p.importProfile} />
        </div>
      )}

      {/* Always reachable, even with only the default profile: the manage
          overlay is the only place to edit a profile's SOUL.md, and a
          single-profile user must be able to edit the default's persona
          without first creating a throwaway second profile. */}
      <ProfilePill active={false} glyph="ellipsis" label={p.manageProfiles} onSelect={() => navigate(PROFILES_ROUTE)} />

      {/* Multi-gateway discoverability: before a second source exists, a plug
          pinned beside Manage deep-links to the unified Gateways page. Once
          there are several sources, the same action lives in their selector. */}
      {!multipleConnections && (
        <ProfilePill
          active={false}
          glyph="plug"
          label={p.connectGateway}
          onSelect={() => navigate(`${SETTINGS_ROUTE}?tab=gateway`)}
        />
      )}

      {/* Land in the new profile on a fresh chat (selectProfile triggers the
          new-session reset), not stuck on the session you were just in. */}
      <CreateProfileDialog
        onClose={() => setCreateOpen(false)}
        onCreated={async name => {
          await refreshActiveProfile()
          selectProfile(name)
        }}
        open={createOpen}
        profiles={profiles}
      />

      <RenameProfileDialog
        currentName={pendingRename?.name ?? ''}
        isDefault={pendingRename?.is_default ?? false}
        onClose={() => setPendingRename(null)}
        onRenamed={refreshActiveProfile}
        open={pendingRename !== null}
      />

      <DeleteProfileDialog
        onClose={() => setPendingDelete(null)}
        onDeleted={refreshActiveProfile}
        open={pendingDelete !== null}
        profile={pendingDelete}
      />

      <GroupProfileDialog
        onClose={() => setPendingGroup(null)}
        open={pendingGroup !== null}
        profile={pendingGroup}
      />

      <RenameGroupDialog
        from={pendingGroupRename}
        onClose={() => setPendingGroupRename(null)}
      />

      <EditSoulDialog onClose={() => setPendingSoul(null)} profileName={pendingSoul} />

      <ProfileRemoteOverrideDialog profileNames={profileNames} />
    </div>
  )
}

// Right-click → Edit SOUL.md for a sidebar profile — the same in-app markdown
// editor as the memory-graph node edit, so a profile's persona is editable
// without opening the Manage overlay.
function EditSoulDialog({ onClose, profileName }: { onClose: () => void; profileName: null | string }) {
  const { t } = useI18n()
  const p = t.profiles
  const [content, setContent] = useState('')
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!profileName) {
      return
    }

    let cancelled = false
    setLoading(true)
    setContent('')

    getProfileSoul(profileName)
      .then(soul => !cancelled && setContent(soul.content))
      .catch(err => !cancelled && notifyError(err, p.failedLoadSoul))
      .finally(() => !cancelled && setLoading(false))

    return () => void (cancelled = true)
  }, [p, profileName])

  const save = async () => {
    if (!profileName) {
      return
    }

    setSaving(true)

    try {
      await updateProfileSoul(profileName, content)
      notify({ kind: 'success', title: p.soulSaved, message: profileName })
      onClose()
    } catch (err) {
      notifyError(err, p.failedSaveSoul)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog onOpenChange={open => !open && !saving && onClose()} open={profileName !== null}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{profileName} · SOUL.md</DialogTitle>
        </DialogHeader>
        <div className="h-80">
          {!loading && profileName && (
            <CodeEditor
              filePath="SOUL.md"
              framed
              initialValue={content}
              key={profileName}
              onCancel={() => !saving && onClose()}
              onChange={setContent}
              onSave={() => void save()}
            />
          )}
        </div>
        <DialogFooter>
          <Button disabled={saving} onClick={onClose} type="button" variant="ghost">
            {t.common.cancel}
          </Button>
          <Button disabled={saving || loading} onClick={() => void save()}>
            {saving ? p.saving : p.saveSoul}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// The "+" create button, shared by both rail render paths.
function AddProfileButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Tip label={label}>
      <button
        aria-label={label}
        className="grid size-5 shrink-0 place-items-center rounded-[3px] text-(--ui-text-tertiary) opacity-55 transition hover:bg-(--ui-control-hover-background) hover:text-foreground hover:opacity-100"
        onClick={onClick}
        type="button"
      >
        <Codicon name="add" size="0.75rem" />
      </button>
    </Tip>
  )
}

// Import-archive door beside the "+": adopt a shared profile bundle (theme,
// skills, layout) as a new profile. Same chrome as AddProfileButton; the whole
// flow (picker → import → apply overlay → switch) lives in the store.
function ImportProfileButton({ label }: { label: string }) {
  return (
    <Tip label={label}>
      <button
        aria-label={label}
        className="grid size-5 shrink-0 place-items-center rounded-[3px] text-(--ui-text-tertiary) opacity-55 transition hover:bg-(--ui-control-hover-background) hover:text-foreground hover:opacity-100"
        onClick={() => void runImportProfileFlow()}
        type="button"
      >
        <Codicon name="cloud-download" size="0.75rem" />
      </button>
    </Tip>
  )
}

// The condensed rail: every named profile in one compact menu. The trigger
// shows the active profile (tinted initial + name); on default/all scope it
// falls back to the placeholder since the left toggle pill carries that state.
function ProfileDropdown({
  activeKey,
  colors,
  onCreate,
  onImport,
  groups,
  groupOrder,
  onSelect,
  profiles
}: {
  activeKey: null | string
  colors: Record<string, string>
  onCreate: () => void
  onImport: () => void
  groups: Record<string, string>
  groupOrder: string[]
  onSelect: (name: string) => void
  profiles: ProfileInfo[]
}) {
  const { t } = useI18n()
  const p = t.profiles

  const value = activeKey ? (profiles.find(profile => normalizeProfileKey(profile.name) === activeKey)?.name ?? '') : ''
  const activeProfile = profiles.find(profile => profile.name === value)

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          aria-label={p.title}
          className="min-w-0 flex-1 justify-between overflow-hidden px-1 text-(--ui-text-secondary) data-[state=open]:bg-(--ui-control-active-background) data-[state=open]:text-foreground"
          data-slot="profile-dropdown"
          size="xs"
          type="button"
          variant="ghost"
        >
          <span className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
            {activeProfile ? (
              <>
                <ProfileGlyph
                  aria-hidden="true"
                  color={resolveProfileColor(activeProfile.name, colors)}
                  isDefault={false}
                  name={activeProfile.name}
                />
                <span className="truncate">{profileLabel(activeProfile)}</span>
              </>
            ) : (
              <span className="truncate">{p.title}</span>
            )}
          </span>
          <Codicon aria-hidden="true" className="shrink-0 opacity-60" name="chevron-down" size="0.875rem" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-48 max-w-72" collisionPadding={8} side="top">
        <DropdownMenuItem onSelect={onCreate}>
          <Codicon aria-hidden="true" name="add" size="0.875rem" />
          <span className="truncate">{p.newProfile}</span>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onImport}>
          <Codicon aria-hidden="true" name="cloud-download" size="0.875rem" />
          <span className="truncate">{p.importProfile}</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup onValueChange={name => name && onSelect(name)} value={value}>
          {groupProfiles(profiles, groups, groupOrder).map(group => (
            <Fragment key={group.name}>
              {group.name !== UNGROUPED_GROUP && <DropdownMenuLabel>{group.name}</DropdownMenuLabel>}
              {group.profiles.map(profile => (
                <ProfileDropdownItem
                  color={resolveProfileColor(profile.name, colors)}
                  key={profile.name}
                  label={profileLabel(profile)}
                  name={profile.name}
                />
              ))}
            </Fragment>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// One dropdown row per profile — its own component so each row can own a
// hover-intent prewarm timer (see useProfilePrewarm).
function ProfileDropdownItem({ color, label, name }: { color: null | string; label: string; name: string }) {
  const { cancelPrewarm, startPrewarm } = useProfilePrewarm(name)

  return (
    <DropdownMenuRadioItem
      className="min-w-0"
      onPointerEnter={startPrewarm}
      onPointerLeave={cancelPrewarm}
      value={name}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <ProfileGlyph aria-hidden="true" color={color} isDefault={false} name={name} />
        <span className="truncate">{label}</span>
      </span>
    </DropdownMenuRadioItem>
  )
}

interface ProfilePillProps {
  active: boolean
  // home / All / Manage are glyph action buttons (navigation, not identity).
  glyph: string
  label: string
  onSelect: () => void
}

function ProfilePill({ active, glyph, label, onSelect }: ProfilePillProps) {
  return (
    <Tip label={label}>
      <Button
        aria-label={label}
        aria-pressed={active}
        className={cn(
          'bg-transparent text-(--ui-text-tertiary) hover:bg-(--ui-control-hover-background) hover:text-foreground',
          active && 'bg-(--ui-control-active-background) text-foreground'
        )}
        onClick={onSelect}
        size="icon-xs"
        type="button"
        variant="ghost"
      >
        <Codicon name={glyph} size="0.875rem" />
      </Button>
    </Tip>
  )
}

interface ProfileSquareProps {
  active: boolean
  color: null | string
  label: string
  onSelect: () => void
  onRecolor: (color: null | string) => void
  onRename: () => void
  onEditSoul: () => void
  onConnectRemote: () => void
  onGroup: () => void
  onDelete: () => void
  // hostname[:port] of this profile's remote override, or null when the
  // profile runs locally. Drives the "remote" badge on the square.
  remoteHost: null | string
}

// Hold this long without moving (a drag would have started first) to open the
// color picker — the "hard press" gesture, distinct from tap-to-select.
const LONG_PRESS_MS = 450

// A profile *is* its colored square — no icon-button chrome. Soft profile-tint
// fill + the initial in the full color; the active one pops to full opacity with
// a color ring. These pack tightly so the rail reads as a strip of profiles,
// drag-sort to reorder (a tap below the drag threshold still selects), and
// right-click to rename/delete. The button carries both the tooltip and
// context-menu triggers via nested asChild Slots, so a single element keeps the
// dnd listeners, hover tip, and right-click menu.
function ProfileSquare({
  active,
  color,
  label,
  onConnectRemote,
  onDelete,
  onEditSoul,
  onGroup,
  onRecolor,
  onRename,
  onSelect,
  remoteHost
}: ProfileSquareProps) {
  const { t } = useI18n()
  const p = t.profiles
  const hue = color ?? 'var(--ui-text-quaternary)'
  const [pickerOpen, setPickerOpen] = useState(false)
  const pressTimer = useRef<null | number>(null)
  const suppressClick = useRef(false)
  // Hovering a square telegraphs the switch — start that profile's backend
  // spawn now so a cold click doesn't pay the full boot.
  const { cancelPrewarm, startPrewarm } = useProfilePrewarm(label)

  const { attributes, isDragging, listeners, setNodeRef, transform, transition } = useSortable({
    id: label,
    transition: RAIL_TRANSITION
  })

  const clearPress = () => {
    if (pressTimer.current != null) {
      clearTimeout(pressTimer.current)
      pressTimer.current = null
    }
  }

  // A real drag (movement past the dnd threshold) cancels the pending hold, so a
  // reorder never doubles as a color pick. Also tidy up on unmount.
  useEffect(() => {
    if (isDragging) {
      clearPress()
    }
  }, [isDragging])
  useEffect(() => clearPress, [])

  const base = CSS.Transform.toString(transform)
  const ring = active ? `inset 0 0 0 1.5px ${hue}` : ''
  const lift = isDragging ? '0 6px 16px -4px rgb(0 0 0 / 0.4)' : ''

  const pickColor = (next: null | string) => {
    onRecolor(next)
    setPickerOpen(false)
    triggerHaptic('selection')
  }

  return (
    <Popover onOpenChange={setPickerOpen} open={pickerOpen}>
      <ContextMenu>
        <TooltipProvider delayDuration={0}>
          <Tooltip>
            <PopoverAnchor asChild>
              <ContextMenuTrigger asChild>
                <TooltipTrigger asChild>
                  <button
                    className={cn(
                      'relative grid size-5 shrink-0 cursor-grab touch-none select-none place-items-center rounded-[3px] text-[0.5625rem] font-semibold uppercase leading-none transition-opacity hover:opacity-100',
                      active ? 'opacity-100' : 'opacity-55',
                      isDragging && 'z-10 cursor-grabbing opacity-100'
                    )}
                    ref={setNodeRef}
                    style={{
                      backgroundColor: profileColorSoft(hue, active ? 30 : 22),
                      boxShadow: [ring, lift].filter(Boolean).join(', ') || undefined,
                      color: color ?? undefined,
                      // Glide the dragged square between snapped cells with a little
                      // overshoot (no scale — the overflow-x strip would clip it).
                      transform: base,
                      transition: isDragging ? DRAG_TRANSITION : transition
                    }}
                    type="button"
                    {...attributes}
                    {...listeners}
                    aria-label={remoteHost ? `${label} — ${p.remoteOverride.badge(remoteHost)}` : label}
                    aria-pressed={active}
                    // Hold-to-recolor rides alongside the dnd pointer listener (call
                    // it first so drag tracking still arms), then a timer opens the
                    // picker and flags the trailing click so it doesn't also select.
                    onClick={() => {
                      if (suppressClick.current) {
                        suppressClick.current = false

                        return
                      }

                      onSelect()
                    }}
                    onPointerCancel={clearPress}
                    onPointerDown={event => {
                      listeners?.onPointerDown?.(event)

                      if (event.button !== 0) {
                        return
                      }

                      suppressClick.current = false
                      clearPress()
                      pressTimer.current = window.setTimeout(() => {
                        suppressClick.current = true
                        triggerHaptic('success')
                        setPickerOpen(true)
                      }, LONG_PRESS_MS)
                    }}
                    onPointerEnter={startPrewarm}
                    onPointerLeave={() => {
                      clearPress()
                      cancelPrewarm()
                    }}
                    onPointerUp={clearPress}
                  >
                    {label.replace(/[^a-z0-9]/gi, '').charAt(0) || '?'}
                    {/* The "remote" badge: a tiny globe pinned to the corner of an
                        overridden profile's square, so which profiles leave this
                        machine is visible at a glance (#91349). */}
                    {remoteHost && (
                      <span
                        aria-hidden="true"
                        className="absolute -right-0.5 -top-0.5 grid size-2 place-items-center rounded-full bg-(--ui-panel-background)"
                        data-slot="profile-remote-badge"
                      >
                        <Codicon name="globe" size="0.5rem" />
                      </span>
                    )}
                  </button>
                </TooltipTrigger>
              </ContextMenuTrigger>
            </PopoverAnchor>
            <TooltipContent>{remoteHost ? `${label} · ${p.remoteOverride.badge(remoteHost)}` : label}</TooltipContent>
          </Tooltip>
        </TooltipProvider>

        {/* The rail sits at the very bottom, so pad off the chrome (esp. the
            statusbar) — Radix then flips the menu up instead of squishing it. */}
        <ContextMenuContent
          aria-label={p.actions}
          className="w-40"
          collisionPadding={{ bottom: 44, left: 8, right: 8, top: 8 }}
          // Menu close refocuses the trigger — which doubles as the popover
          // anchor — so the picker reads it as focus-outside and dies on open.
          // Suppress the refocus and the picker survives.
          onCloseAutoFocus={event => event.preventDefault()}
        >
          <ContextMenuItem onSelect={() => setPickerOpen(true)}>
            <Codicon name="symbol-color" size="0.875rem" />
            <span>{p.color}</span>
          </ContextMenuItem>
          <ContextMenuItem onSelect={onGroup}>
            <Codicon name="list-unordered" size="0.875rem" />
            <span>{p.groupMenu}</span>
          </ContextMenuItem>
          <ContextMenuItem onSelect={onRename}>
            <Codicon name="text-size" size="0.875rem" />
            <span>{p.renameMenu}</span>
          </ContextMenuItem>
          <ContextMenuItem onSelect={onEditSoul}>
            <Codicon name="edit" size="0.875rem" />
            <span>{p.editSoul}</span>
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => void runExportProfileFlow(label)}>
            <Codicon name="package" size="0.875rem" />
            <span>{p.exportProfile}</span>
          </ContextMenuItem>
          <ContextMenuItem onSelect={onConnectRemote}>
            <Codicon name="globe" size="0.875rem" />
            <span>{remoteHost ? p.remoteOverride.badge(remoteHost) : p.remoteOverride.menuItem}</span>
          </ContextMenuItem>
          <ContextMenuItem
            className="text-destructive focus:text-destructive"
            onSelect={onDelete}
            variant="destructive"
          >
            <Codicon name="trash" size="0.875rem" />
            <span>{t.common.delete}</span>
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>

      <PopoverContent
        aria-label={p.colorFor}
        className="w-auto p-2"
        collisionPadding={{ bottom: 44, left: 8, right: 8, top: 8 }}
        side="top"
      >
        <ColorSwatches
          clearIcon="sync"
          clearLabel={p.autoColor}
          onChange={pickColor}
          swatches={PROFILE_SWATCHES}
          swatchLabel={p.setColor}
          value={color}
        />
      </PopoverContent>
    </Popover>
  )
}

interface GroupPillProps {
  active: boolean
  activeKey: string
  color: null | string
  colors: Record<string, string>
  count: number
  label: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onProfileConnectRemote: (name: string) => void
  onProfileDelete: (profile: ProfileInfo) => void
  onProfileEditSoul: (profile: ProfileInfo) => void
  onProfileGroup: (profile: ProfileInfo) => void
  onProfileRecolor: (name: string, color: null | string) => void
  onProfileRename: (profile: ProfileInfo) => void
  onRecolor: (color: null | string) => void
  onRename: () => void
  onSelectProfile: (name: string) => void
  profileRemoteHost: (name: string) => null | string
  profiles: ProfileInfo[]
}

// A group's collapsed state is a compact pill: name + member count. Clicking
// opens a vertical popover (rail sits at the bottom, so it pops upward) listing
// the group's profiles as draggable rows — one group open at a time, so a
// dozen profiles read as a few pills plus at most one open panel. Right-click
// renames the group or recolors the pill. The active profile's group stays
// highlighted so "where am I" survives the collapse.
function GroupPill({
  active,
  activeKey,
  color,
  colors,
  count,
  label,
  onOpenChange,
  onProfileConnectRemote,
  onProfileDelete,
  onProfileEditSoul,
  onProfileGroup,
  onProfileRecolor,
  onProfileRename,
  onRecolor,
  onRename,
  onSelectProfile,
  open,
  profileRemoteHost,
  profiles
}: GroupPillProps) {
  const { t } = useI18n()
  const p = t.profiles
  const hue = color ?? 'var(--ui-text-quaternary)'
  const [pickerOpen, setPickerOpen] = useState(false)

  const pickColor = (next: null | string) => {
    onRecolor(next)
    setPickerOpen(false)
    triggerHaptic('selection')
  }

  return (
    <Popover
      onOpenChange={next => {
        if (!next) {
          setPickerOpen(false)
        }

        onOpenChange(next)
      }}
      open={open}
    >
      <ContextMenu>
        <TooltipProvider delayDuration={0}>
          <Tooltip>
            <PopoverAnchor asChild>
              <ContextMenuTrigger asChild>
                <TooltipTrigger asChild>
                  <button
                    aria-expanded={open}
                    className={cn(
                      'flex h-5 shrink-0 items-center gap-1 rounded-[3px] px-1.5 text-[0.5625rem] font-semibold tracking-wide transition',
                      active || open
                        ? 'bg-(--ui-control-active-background) text-foreground'
                        : 'text-(--ui-text-tertiary) hover:bg-(--ui-control-hover-background) hover:text-foreground'
                    )}
                    onClick={() => onOpenChange(!open)}
                    style={{ color: color ?? undefined }}
                    type="button"
                  >
                    <span
                      className="size-2 rounded-[2px]"
                      style={{ backgroundColor: profileColorSoft(hue, 70), boxShadow: color ? `0 0 0 1px ${color}` : undefined }}
                    />
                    <span className="max-w-14 truncate">{label}</span>
                    {!open && <span className="opacity-60">{count}</span>}
                    <Codicon name={open ? 'chevron-down' : 'chevron-right'} size="0.625rem" />
                  </button>
                </TooltipTrigger>
              </ContextMenuTrigger>
            </PopoverAnchor>
            <TooltipContent>{label}</TooltipContent>
          </Tooltip>
        </TooltipProvider>

        <ContextMenuContent
          aria-label={p.actions}
          className="w-44"
          collisionPadding={{ bottom: 44, left: 8, right: 8, top: 8 }}
          onCloseAutoFocus={event => event.preventDefault()}
        >
          <ContextMenuItem
            onSelect={() => {
              setPickerOpen(true)
              onOpenChange(true)
            }}
          >
            <Codicon name="symbol-color" size="0.875rem" />
            <span>{p.groupColor}</span>
          </ContextMenuItem>
          <ContextMenuItem onSelect={onRename}>
            <Codicon name="edit" size="0.875rem" />
            <span>{p.groupRename}</span>
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>

      <PopoverContent
        aria-label={label}
        className="w-56 p-1"
        collisionPadding={{ bottom: 44, left: 8, right: 8, top: 8 }}
        side="top"
      >
        {pickerOpen ? (
          <div className="p-2">
            <ColorSwatches
              clearIcon="sync"
              clearLabel={p.autoColor}
              onChange={pickColor}
              swatches={PROFILE_SWATCHES}
              swatchLabel={p.setColor}
              value={color}
            />
          </div>
        ) : (
          <SortableContext items={profiles.map(profile => profile.name)} strategy={verticalListSortingStrategy}>
            {profiles.map(profile => (
              <ProfileRow
                active={normalizeProfileKey(profile.name) === activeKey}
                color={resolveProfileColor(profile.name, colors)}
                key={profile.name}
                label={profile.name}
                onConnectRemote={() => onProfileConnectRemote(profile.name)}
                onDelete={() => onProfileDelete(profile)}
                onEditSoul={() => onProfileEditSoul(profile)}
                onGroup={() => onProfileGroup(profile)}
                onRecolor={color => onProfileRecolor(profile.name, color)}
                onRename={() => onProfileRename(profile)}
                onSelect={() => onSelectProfile(profile.name)}
                remoteHost={profileRemoteHost(profile.name)}
              />
            ))}
          </SortableContext>
        )}
      </PopoverContent>
    </Popover>
  )
}

// One row inside a group's open panel: color chip + name + active check. The
// whole row is draggable (reorder within the group), click selects, right-click
// opens the same profile menu as the rail squares. Hover pre-warms that
// profile's backend so a click doesn't pay the full boot.
function ProfileRow({
  active,
  color,
  label,
  onConnectRemote,
  onDelete,
  onEditSoul,
  onGroup,
  onRecolor,
  onRename,
  onSelect,
  remoteHost
}: ProfileSquareProps) {
  const { t } = useI18n()
  const p = t.profiles
  const hue = color ?? 'var(--ui-text-quaternary)'
  const [pickerOpen, setPickerOpen] = useState(false)
  const { cancelPrewarm, startPrewarm } = useProfilePrewarm(label)

  const { attributes, isDragging, listeners, setNodeRef, transform, transition } = useSortable({
    id: label,
    transition: RAIL_TRANSITION
  })

  const pickColor = (next: null | string) => {
    onRecolor(next)
    setPickerOpen(false)
    triggerHaptic('selection')
  }

  return (
    <Popover onOpenChange={setPickerOpen} open={pickerOpen}>
      <ContextMenu>
        <TooltipProvider delayDuration={0}>
          <Tooltip>
            <PopoverAnchor asChild>
              <ContextMenuTrigger asChild>
                <TooltipTrigger asChild>
                  <button
                    className={cn(
                      'flex w-full cursor-grab touch-none items-center gap-1.5 rounded-sm px-2 py-1.5 text-xs select-none transition',
                      isDragging && 'opacity-70',
                      active
                        ? 'bg-(--ui-control-active-background) text-foreground'
                        : 'hover:bg-(--ui-control-hover-background)'
                    )}
                    ref={setNodeRef}
                    style={{
                      backgroundColor: active ? undefined : undefined,
                      transform: CSS.Transform.toString(transform),
                      transition
                    }}
                    type="button"
                    {...attributes}
                    {...listeners}
                    onClick={onSelect}
                    onPointerEnter={startPrewarm}
                    onPointerLeave={cancelPrewarm}
                  >
                    <span
                      className="grid size-4 shrink-0 place-items-center rounded-[3px] text-[0.5rem] font-semibold uppercase leading-none"
                      style={{ backgroundColor: profileColorSoft(hue, 22), color: color ?? undefined }}
                    >
                      {label.replace(/[^a-z0-9]/gi, '').charAt(0) || '?'}
                    </span>
                    <span className="truncate">{label}</span>
                    {active && <Codicon className="ml-auto shrink-0 opacity-70" name="check" size="0.75rem" />}
                  </button>
                </TooltipTrigger>
              </ContextMenuTrigger>
            </PopoverAnchor>
            <TooltipContent>{label}</TooltipContent>
          </Tooltip>
        </TooltipProvider>

        <ContextMenuContent
          aria-label={p.actions}
          className="w-40"
          collisionPadding={{ bottom: 44, left: 8, right: 8, top: 8 }}
          onCloseAutoFocus={event => event.preventDefault()}
        >
          <ContextMenuItem onSelect={() => setPickerOpen(true)}>
            <Codicon name="symbol-color" size="0.875rem" />
            <span>{p.color}</span>
          </ContextMenuItem>
          <ContextMenuItem onSelect={onGroup}>
            <Codicon name="list-unordered" size="0.875rem" />
            <span>{p.groupMenu}</span>
          </ContextMenuItem>
          <ContextMenuItem onSelect={onRename}>
            <Codicon name="text-size" size="0.875rem" />
            <span>{p.renameMenu}</span>
          </ContextMenuItem>
          <ContextMenuItem onSelect={onEditSoul}>
            <Codicon name="edit" size="0.875rem" />
            <span>{p.editSoul}</span>
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => void runExportProfileFlow(label)}>
            <Codicon name="package" size="0.875rem" />
            <span>{p.exportProfile}</span>
          </ContextMenuItem>
          <ContextMenuItem onSelect={onConnectRemote}>
            <Codicon name="globe" size="0.875rem" />
            <span>{remoteHost ? p.remoteOverride.badge(remoteHost) : p.remoteOverride.menuItem}</span>
          </ContextMenuItem>
          <ContextMenuItem
            className="text-destructive focus:text-destructive"
            onSelect={onDelete}
            variant="destructive"
          >
            <Codicon name="trash" size="0.875rem" />
            <span>{t.common.delete}</span>
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>

      <PopoverContent
        aria-label={p.colorFor}
        className="w-auto p-2"
        collisionPadding={{ bottom: 44, left: 8, right: 8, top: 8 }}
        side="top"
      >
        <ColorSwatches
          clearIcon="sync"
          clearLabel={p.autoColor}
          onChange={pickColor}
          swatches={PROFILE_SWATCHES}
          swatchLabel={p.setColor}
          value={color}
        />
      </PopoverContent>
    </Popover>
  )
}

// Rename a group across all its members (right-click a group pill → rename).
function RenameGroupDialog({ from, onClose }: { from: null | string; onClose: () => void }) {
  const { t } = useI18n()
  const p = t.profiles
  const [name, setName] = useState('')
  const open = from !== null

  useEffect(() => {
    if (open) {
      setName(from)
    }
  }, [from, open])

  const trimmed = name.trim()
  const canSave = trimmed !== '' && trimmed !== from

  const save = () => {
    if (!from || !canSave) {
      return
    }

    renameProfileGroup(from, trimmed)
    notify({ kind: 'success', title: p.groupRenamed, message: trimmed })
    onClose()
  }

  return (
    <Dialog onOpenChange={next => !next && onClose()} open={open}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{p.groupRenameTitle}</DialogTitle>
        </DialogHeader>
        <Field label={p.groupNewLabel}>
          <Input
            autoFocus
            onChange={event => setName(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && canSave) {
                save()
              }
            }}
            value={name}
          />
        </Field>
        <DialogFooter>
          <Button disabled={!canSave} onClick={onClose} type="button" variant="ghost">
            {t.common.cancel}
          </Button>
          <Button disabled={!canSave} onClick={() => void save()}>
            {t.common.save}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const NEW_GROUP_VALUE = '__new_group__'

// Assign a profile to a group (or pull it out). Existing groups come from the
// live mapping; picking "New group…" reveals a name field. Group assignment is
// local-only — the same store family as colors/order, never the backend.
function GroupProfileDialog({
  onClose,
  open,
  profile
}: {
  onClose: () => void
  open: boolean
  profile: null | ProfileInfo
}) {
  const { t } = useI18n()
  const p = t.profiles
  const groups = useStore($profileGroups)
  const groupOrder = useStore($profileGroupOrder)
  const [selected, setSelected] = useState('')
  const [newName, setNewName] = useState('')

  const current = profile ? groups[normalizeProfileKey(profile.name)] ?? '' : ''

  // Existing group names, ordered by $profileGroupOrder then alphabetically.
  const existingGroups = useMemo(() => {
    const unique = [...new Set(Object.values(groups).filter((group): group is string => Boolean(group)))]
    const rank = new Map(groupOrder.map((name, index) => [name, index]))
    const max = Number.MAX_SAFE_INTEGER

    return unique.sort(
      (a, b) => (rank.get(a) ?? max) - (rank.get(b) ?? max) || a.localeCompare(b)
    )
  }, [groupOrder, groups])

  useEffect(() => {
    if (!open) {
      return
    }

    setSelected(current)
    setNewName('')
  }, [current, open])

  const creating = selected === NEW_GROUP_VALUE
  const trimmedNew = newName.trim()
  const canSave = !creating || trimmedNew !== ''

  const save = () => {
    if (!profile || !canSave) {
      return
    }

    setProfileGroup(profile.name, creating ? trimmedNew : selected || null)
    notify({ kind: 'success', title: p.groupSaved, message: profile.name })
    onClose()
  }

  return (
    <Dialog onOpenChange={openChange => !openChange && onClose()} open={open}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{profile ? `${profile.name} · ${p.groupTitle}` : p.groupTitle}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-4">
          <Field label={p.groupLabel}>
            <Select onValueChange={setSelected} value={selected}>
              <SelectTrigger aria-label={p.groupLabel} size="sm">
                <SelectValue placeholder={p.groupSelect} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="">{p.groupRemove}</SelectItem>
                {existingGroups.map(group => (
                  <SelectItem key={group} value={group}>
                    {group}
                  </SelectItem>
                ))}
                <SelectItem value={NEW_GROUP_VALUE}>{p.groupNew}</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          {creating && (
            <Field label={p.groupNewLabel}>
              <Input
                autoFocus
                onChange={event => setNewName(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter' && canSave) {
                    save()
                  }
                }}
                placeholder={p.groupNewPlaceholder}
                value={newName}
              />
            </Field>
          )}
        </div>
        <DialogFooter>
          <Button disabled={!canSave} onClick={onClose} type="button" variant="ghost">
            {t.common.cancel}
          </Button>
          <Button disabled={!canSave} onClick={() => void save()}>
            {t.common.save}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
