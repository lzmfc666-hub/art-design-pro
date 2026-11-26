<template>
  <ElDialog
    v-if="record"
    v-model="visible"
    :title="record.title"
    width="min(460px, calc(100vw - 24px))"
    align-center
    append-to-body
    :before-close="close"
    :close-on-click-modal="false"
    :close-on-press-escape="!saving"
    :show-close="!saving"
  >
    <p class="break-words font-medium">{{ record.name }}</p>
    <p v-if="record.context" class="mt-1 break-words text-sm text-g-500">{{ record.context }}</p>
    <p class="my-4 text-sm text-g-600">{{ record.description }}</p>
    <ElForm label-position="top" @submit.prevent>
      <ElFormItem label="操作原因" required>
        <ElInput
          v-model="reason"
          type="textarea"
          :rows="3"
          maxlength="2000"
          show-word-limit
          :disabled="saving || uncertain"
        />
      </ElFormItem>
    </ElForm>
    <ElAlert v-if="error" :title="error" type="error" :closable="false" />
    <template #footer>
      <ElButton :disabled="saving" @click="close()">{{
        uncertain ? '关闭并刷新' : '取消'
      }}</ElButton>
      <ElButton
        :type="record.action === 'delete' ? 'danger' : 'primary'"
        :loading="saving"
        :disabled="!reason.trim()"
        @click="submit"
        >{{ uncertain ? '重试原操作' : labels[record.action] }}</ElButton
      >
    </template>
  </ElDialog>
</template>

<script setup lang="ts">
  import { ref, shallowRef, watch } from 'vue'
  import { ElMessage } from 'element-plus'
  import { studioRequest } from '@/api/studio'
  import { createStudioMutationIntent } from '@/api/studio-mutation'
  import { useStudio } from '@/hooks/business/useStudio'

  type RecordAction = {
    action: 'delete' | 'archive' | 'restore'
    title: string
    name: string
    context?: string
    description: string
    permission: string
    path: string
    // Account deletion has a dedicated URL. Other actions are selected in the request body.
    body?: Record<string, unknown>
    complete: () => void
  }

  const labels = { delete: '确认删除', archive: '确认归档', restore: '确认恢复' }
  const { user, can, clearSession } = useStudio()
  const record = shallowRef<RecordAction>()
  const visible = ref(false)
  const reason = ref('')
  const error = ref('')
  const saving = ref(false)
  const uncertain = ref(false)
  const intent = createStudioMutationIntent()

  function reset() {
    visible.value = false
    record.value = undefined
    reason.value = ''
    error.value = ''
    saving.value = false
    uncertain.value = false
    intent.complete()
  }

  function open(action: RecordAction) {
    if (visible.value || !user.value || !can(action.permission)) return
    record.value = action
    visible.value = true
  }

  function close(done?: () => void) {
    if (saving.value) return
    const activeAction = record.value
    const refreshNeeded = uncertain.value
    done?.()
    reset()
    if (refreshNeeded) activeAction?.complete()
  }

  async function submit() {
    const action = record.value
    if (!action || saving.value || !reason.value.trim() || !can(action.permission)) return
    error.value = ''
    saving.value = true
    try {
      const body = intent.prepare(action.path, { ...action.body, reason: reason.value.trim() })
      await studioRequest(action.path, body, 'POST')
      if (record.value !== action) return
      reset()
      action.complete()
      ElMessage.success(
        { delete: '删除已完成', archive: '归档已完成', restore: '已恢复到日常列表' }[action.action]
      )
    } catch (cause) {
      if (record.value !== action) return
      if ((cause as { status?: number })?.status === 401) {
        clearSession()
        return
      }
      intent.fail(cause)
      uncertain.value = intent.uncertain
      error.value = uncertain.value
        ? '操作结果尚未确认，请按原原因重试。'
        : cause instanceof Error
          ? cause.message
          : '操作失败，请核对后重试'
    } finally {
      if (record.value === action) saving.value = false
    }
  }

  watch(() => user.value?.id, reset, { flush: 'sync' })
  defineExpose({ open })
</script>
