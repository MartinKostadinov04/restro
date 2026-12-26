// The Tags view's data from the hand-made view of ./test-view.ts, for its tests. Not part of the app.
import { buildTagsData, type TagsData } from './tags-data'
import { makeTestView, type TestView } from './test-view'

export function makeTagsData(menus: readonly string[] = ['Main']): {
  data: TagsData
  view: TestView['view']
  ids: TestView['ids']
} {
  const { view, ids } = makeTestView()
  const rows = view.tagIds.flatMap((id) => {
    const tag = view.tags[id]
    return tag ? [{ id, label: tag.label, color: tag.color, archived: tag.archived }] : []
  })
  const data = buildTagsData(
    menus.map((name, index) => ({
      name,
      view: index === 0 ? view : { ...view, menuId: `${view.menuId}x` as typeof view.menuId },
    })),
    rows,
    { unnamedItem: 'Unnamed', untitledSection: 'Untitled', unsorted: 'Unsorted' },
  )
  return { data, view, ids }
}
