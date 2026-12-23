import { createRoot } from 'react-dom/client'
import {
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import App from './App'
import './base.css'
import './shell.css'

const root = createRootRoute({ component: App })
const pages = createRoute({ getParentRoute: () => root, path: '$' })
const router = createRouter({
  routeTree: root.addChildren([pages]),
  history: createHashHistory(),
  scrollRestoration: false,
})
const queries = new QueryClient({
  defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: Infinity, refetchOnWindowFocus: false } },
})
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={queries}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
)
