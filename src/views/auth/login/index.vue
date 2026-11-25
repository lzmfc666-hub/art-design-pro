<!-- 登录页面 -->
<template>
  <div
    class="auth-page flex w-full min-h-screen"
    :class="{ 'auth-custom-background': config.login.background.mode !== 'default' }"
    :style="loginBackground"
  >
    <LoginLeftView />

    <div class="relative flex-1">
      <AuthTopBar />

      <div class="auth-right-wrap">
        <div class="form">
          <h3 class="title">{{ isMerchant ? '商家登录' : config.login.title }}</h3>
          <p v-if="isMerchant || config.login.subtitle" class="sub-title whitespace-pre-line">{{
            isMerchant ? '查看本商家订单与经营数据' : config.login.subtitle
          }}</p>
          <ElAlert
            v-if="studioError"
            :title="studioError"
            type="error"
            :closable="false"
            show-icon
          />
          <ElForm
            ref="formRef"
            :model="formData"
            :rules="rules"
            :key="formKey"
            @keyup.enter="handleSubmit"
            style="margin-top: 25px"
          >
            <ElFormItem prop="username">
              <ElInput
                class="custom-height"
                :placeholder="$t('login.placeholder.username')"
                v-model.trim="formData.username"
                autocomplete="username"
              />
            </ElFormItem>
            <ElFormItem prop="password">
              <ElInput
                class="custom-height"
                :placeholder="$t('login.placeholder.password')"
                v-model="formData.password"
                type="password"
                autocomplete="current-password"
                show-password
              />
            </ElFormItem>

            <!-- 推拽验证 -->
            <div class="relative pb-5 mt-6">
              <div
                class="relative z-[2] overflow-hidden select-none rounded-lg border border-transparent tad-300"
                :class="{ '!border-[#FF4E4F]': !isPassing && isClickPass }"
              >
                <ArtDragVerify
                  ref="dragVerify"
                  v-model:value="isPassing"
                  :text="$t('login.sliderText')"
                  textColor="var(--art-gray-700)"
                  :successText="$t('login.sliderSuccessText')"
                  progressBarBg="var(--main-color)"
                  :background="isDark ? '#26272F' : '#F1F1F4'"
                  handlerBg="var(--default-box-color)"
                />
              </div>
              <p
                class="absolute top-0 z-[1] px-px mt-2 text-xs text-[#f56c6c] tad-300"
                :class="{ 'translate-y-10': !isPassing && isClickPass }"
              >
                {{ $t('login.placeholder.slider') }}
              </p>
            </div>

            <p
              v-if="config.login.description"
              class="login-description mt-2 text-sm text-g-600 whitespace-pre-line"
              >{{ config.login.description }}</p
            >

            <div style="margin-top: 30px">
              <ElButton
                class="w-full custom-height"
                type="primary"
                @click="handleSubmit"
                :loading="loading"
                v-ripple
              >
                {{ $t('login.btnText') }}
              </ElButton>
            </div>
          </ElForm>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
  import { useAppearance, appearanceBackgroundStyle } from '@/hooks/business/useAppearance'
  import { useUserStore } from '@/store/modules/user'
  import { useI18n } from 'vue-i18n'
  import { fetchLogin } from '@/api/auth'
  import { ElMessage, ElNotification, type FormInstance, type FormRules } from 'element-plus'
  import { useSettingStore } from '@/store/modules/setting'
  import { useStudio } from '@/hooks/business/useStudio'
  import { adminLoginRedirect, merchantLoginRedirect } from '@/utils/auth/admin-entry'
  import { studioClient } from '@/api/studio'

  defineOptions({ name: 'Login' })
  const { config } = useAppearance()
  const isMerchant = studioClient === 'merchant'
  const loginBackground = computed(() => appearanceBackgroundStyle(config.value.login.background))

  const settingStore = useSettingStore()
  const { isDark } = storeToRefs(settingStore)
  const { t, locale } = useI18n()
  const formKey = ref(0)

  // 监听语言切换，重置表单
  watch(locale, () => {
    formKey.value++
  })

  const dragVerify = ref()

  const userStore = useUserStore()
  const studio = useStudio()
  const { error: studioError } = studio
  const router = useRouter()
  const route = useRoute()
  const isPassing = ref(false)
  const isClickPass = ref(false)

  const systemName = computed(() => config.value.studioName)
  const formRef = ref<FormInstance>()

  const formData = reactive({
    username: '',
    password: ''
  })

  const rules = computed<FormRules>(() => ({
    username: [{ required: true, message: t('login.placeholder.username'), trigger: 'blur' }],
    password: [{ required: true, message: t('login.placeholder.password'), trigger: 'blur' }]
  }))

  const loading = ref(false)

  // 登录
  const handleSubmit = async () => {
    if (!formRef.value || loading.value) return
    loading.value = true

    try {
      // 表单验证
      const valid = await formRef.value.validate()
      if (!valid) return

      // 拖拽验证
      if (!isPassing.value) {
        isClickPass.value = true
        return
      }

      // 登录请求
      const { username, password } = formData

      const destination = isMerchant
        ? merchantLoginRedirect(route.query.redirect)
        : adminLoginRedirect(route.query.redirect)
      const { maintenanceNotice, ...userInfo } = await fetchLogin(
        { userName: username, password },
        destination
      )

      if (studio.user.value?.role === 'player' || (studio.user.value?.role === 'merchant') !== isMerchant) {
        userStore.clearSession()
        studio.clearSession()
        throw new Error(isMerchant ? '请使用已绑定商家的账号登录' : '请使用管理后台账号登录；商家和打手请使用各自入口')
      }

      userStore.setUserInfo(userInfo)
      userStore.setLoginStatus(true)

      if (maintenanceNotice) {
        ElMessage.warning({ message: maintenanceNotice, duration: 8000 })
        await router.push('/system/logs')
        return
      }

      // 登录成功处理
      showLoginSuccessNotice()

      // 获取 redirect 参数，如果存在则跳转到指定页面，否则跳转到首页
      await router.push(destination)
    } catch (error) {
      if (error instanceof Error) ElMessage.error(error.message)
    } finally {
      loading.value = false
      resetDragVerify()
    }
  }

  // 重置拖拽验证
  const resetDragVerify = () => {
    dragVerify.value?.reset()
  }

  // 登录成功提示
  const showLoginSuccessNotice = () => {
    setTimeout(() => {
      ElNotification({
        title: t('login.success.title'),
        type: 'success',
        duration: 2500,
        zIndex: 10000,
        message: `${t('login.success.message')}, ${systemName.value}!`
      })
    }, 1000)
  }
</script>

<style scoped>
  @import './style.css';
</style>

<style lang="scss" scoped>
  :deep(.el-select__wrapper) {
    height: 40px !important;
  }
</style>
