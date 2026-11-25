import { defineAsyncComponent, defineComponent, h } from 'vue'

const LoadingOrderDetail = defineComponent({
  setup: () => () => h('p', { role: 'status' }, '正在加载订单详情…')
})

const OrderDetailLoadError = defineComponent({
  setup: () => () =>
    h('div', { role: 'alert' }, [
      h('p', '订单详情加载失败。'),
      h('button', {
        type: 'button',
        class: 'el-button el-button--primary',
        // Reload the current route to retry a failed module evaluated by the browser.
        onClick: () => window.location.reload()
      }, '重新加载页面')
    ])
})

export default defineAsyncComponent({
  loader: () => import('./order-detail.vue'),
  loadingComponent: LoadingOrderDetail,
  errorComponent: OrderDetailLoadError
})
