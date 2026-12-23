import { CreditCard, FileSpreadsheet } from 'lucide-react'
import type { WebExtension } from './types'

export const subscriptionsExtension: WebExtension = {
  id: 'subscriptions',
  views: [
    { id: 'subscriptions', route: '/subscriptions' },
    { id: 'usage-records', route: '/usage-records' },
  ],
  nav: [
    {
      group: '订阅管理',
      item: {
        title: '订阅方案',
        url: '/subscriptions',
        icon: CreditCard,
      },
    },
    {
      group: '订阅管理',
      item: {
        title: '用量明细',
        url: '/usage-records',
        icon: FileSpreadsheet,
      },
    },
  ],
}
