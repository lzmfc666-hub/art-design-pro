import { defineStore } from 'pinia'
import { ref } from 'vue'
import { ElMessage } from 'element-plus'
import { studioRequest, uploadStudioImage } from '@/api/studio'
import type { Staff, StudioData } from '@/types/studio'
import { clearStudioImageSession } from '@/utils/studio-image'
import { ADMIN_HOME, adminBootstrapEntry } from '@/utils/auth/admin-entry'

/** 与原框架共用 Pinia；人员和业务数据不持久化到浏览器。 */
export const useStudioStore = defineStore('studio', () => {
  const data = ref<StudioData | null>(null)
  const user = ref<Staff | null>(null)
  const loading = ref(false)
  const error = ref('')
  const lastUpdatedAt = ref<string | null>(null)
  const selectedMonth = ref(
    new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit'
    }).format(new Date())
  )
  let refreshVersion = 0
  let consoleEntry: { actorId: string; month: string; snapshot: StudioData } | null = null

  function clearSession() {
    clearStudioImageSession()
    refreshVersion++
    consoleEntry = null
    loading.value = false
    user.value = null
    data.value = null
    lastUpdatedAt.value = null
  }

  async function request<T>(path: string, body?: unknown, method = 'GET'): Promise<T> {
    try {
      return await studioRequest<T>(path, body, method)
    } catch (cause) {
      if ((cause as { status?: number }).status === 401) {
        clearSession()
      }
      throw cause
    }
  }
  async function refresh(month?: string, entryPath?: string) {
    if (month) selectedMonth.value = month
    const version = ++refreshVersion
    const snapshotMonth = selectedMonth.value
    consoleEntry = null
    loading.value = true
    error.value = ''
    try {
      const path =
        entryPath ??
        (typeof window === 'undefined' ? '' : window.location.hash.replace(/^#/, '').split('?')[0])
      const lightOrders =
        path.startsWith('/orders/') ||
        path.startsWith('/merchant/') ||
        path.startsWith('/merchants/')
      let needsReports = [
        '/finance/salary',
        ADMIN_HOME,
        '/dashboard/analysis',
        '/system/user-center',
        '/reports/export'
      ].includes(path)
      const load = (includeReports: boolean) =>
        request<StudioData>(
          `bootstrap?month=${snapshotMonth}&includeOrders=${!lightOrders}&includeReports=${includeReports}`
        )
      let result: StudioData
      try {
        result = await load(needsReports)
      } catch (cause) {
        const status = (cause as { status?: number }).status
        // 报表暂时失败时，沿用原先的无报表登录快照。
        if (
          entryPath !== ADMIN_HOME ||
          version !== refreshVersion ||
          typeof status !== 'number' ||
          status < 500
        ) {
          throw cause
        }
        needsReports = false
        result = await load(needsReports)
      }
      if (version === refreshVersion) {
        data.value = result
        user.value = result.user
        lastUpdatedAt.value = new Date().toISOString()
        if (
          entryPath === ADMIN_HOME &&
          needsReports &&
          result.user.role !== 'merchant' &&
          result.user.role !== 'player'
        ) {
          consoleEntry = { actorId: result.user.id, month: snapshotMonth, snapshot: data.value }
        }
      }
    } catch (cause) {
      if (version !== refreshVersion) return
      error.value = cause instanceof Error ? cause.message : '加载失败'
      throw cause
    } finally {
      if (version === refreshVersion) loading.value = false
    }
  }
  function consumeConsoleEntry() {
    const entry = consoleEntry
    consoleEntry = null
    return (
      entry !== null &&
      entry.actorId === user.value?.id &&
      entry.month === selectedMonth.value &&
      entry.snapshot === data.value
    )
  }
  async function mutate<T = unknown>(path: string, body: unknown, method = 'POST'): Promise<T> {
    const result = await request<T>(path, body, method)
    try {
      await refresh()
    } catch {
      ElMessage.warning(user.value ? '修改已保存，请刷新数据重试' : '修改已保存，请重新登录')
    }
    return result
  }
  async function login(username: string, password: string, destination?: string) {
    clearStudioImageSession()
    const result = await request<{ user: Staff; maintenanceNotice?: string }>(
      'login',
      { username, password },
      'POST'
    )
    user.value = result.user
    const entry = destination && adminBootstrapEntry(destination)
    const useEntry =
      !result.maintenanceNotice &&
      result.user.role !== 'merchant' &&
      result.user.role !== 'player' &&
      (entry === ADMIN_HOME || entry === '/orders/list')
    await refresh(undefined, useEntry ? entry : undefined)
    return result
  }
  async function logout() {
    try {
      await request('logout', {}, 'POST')
    } finally {
      clearSession()
    }
  }
  async function upload(file: File) {
    try {
      return await uploadStudioImage(file)
    } catch (cause) {
      if ((cause as { status?: number }).status === 401) clearSession()
      throw cause
    }
  }
  async function init() {
    const session = await request<{ user: Staff | null }>('session')
    user.value = session.user
    if (session.user) await refresh()
  }
  function can(permission: string) {
    return data.value?.permissions.includes(permission) ?? false
  }
  return {
    data,
    user,
    loading,
    error,
    lastUpdatedAt,
    selectedMonth,
    can,
    refresh,
    consumeConsoleEntry,
    mutate,
    login,
    logout,
    init,
    upload,
    clearSession
  }
})
