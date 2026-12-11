// The field types whose value is shown but has no editor yet. Plain data (no 'use client') so the
// server-side item-sheet plan can read it; registry.test.tsx proves it matches the registry, where
// these types simply register no `Editor`.
import type { FieldType } from '@restro/core'

export const EDITORLESS_FIELD_TYPES: ReadonlySet<FieldType> = new Set<FieldType>([
  'date',
  'datetime',
  'range',
  'image',
  'file',
  'availability',
  'reference',
])
