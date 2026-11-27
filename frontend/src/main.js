import './assets/main.css'

import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { START_LOCATION } from 'vue-router'
import App from './App.vue'
import router from './router'
import seoCatalog from 'virtual:jyutdict-seo'
import { resolveSeo, updateSeo } from './utils/seo'

router.afterEach((to, from, failure) => {
    if (failure) return
    const serverRobots = from === START_LOCATION && !to.redirectedFrom
        ? document.head.querySelector('meta[name="robots"][data-server-rendered]')?.content
        : undefined
    updateSeo(resolveSeo(to, seoCatalog, serverRobots))
})

const app = createApp(App)
const pinia = createPinia()

app.use(pinia)
app.use(router)

app.mount('#app')
