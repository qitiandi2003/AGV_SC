import { createApp } from 'vue'
import App from './App.vue'
import './style.css'
import { initializeAccess } from './store'
initializeAccess().then(() => createApp(App).mount('#app'))
