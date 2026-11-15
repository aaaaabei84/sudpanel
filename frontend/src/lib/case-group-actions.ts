import { req } from '@/lib/api'
import type { ApiCaseGroup } from '@/types'

const json = (method: string, body: unknown): RequestInit => ({
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})

export const caseGroupActions = {
  ungroupedEnvironment: () => req<{ envId: number | null }>('/api/apitest/case-groups/ungrouped-environment'),
  bindUngroupedEnvironment: (envId: number | null) => req<{ envId: number | null }>(
    '/api/apitest/case-groups/ungrouped-environment', json('PUT', { envId })),
  bindEnvironment: (id: number, envId: number | null) => req<ApiCaseGroup>(
    `/api/apitest/case-groups/${id}/environment`, json('PUT', { envId })),
  deleteGroups: (ids: number[]) => req<{ ok: boolean; deleted: number }>(
    '/api/apitest/case-groups/batch-delete', json('POST', { ids })),
}
